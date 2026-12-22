import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanSuite, gitExecutable, prepareSnapshot, scanSnapshot } from "../mutation/proof.js";
import { readSonar } from "../sonar.js";
import { resumeOnce, runOnce } from "../once.js";
import { requireModel } from "../config.js";
import { buildProviderRegistry } from "../omega/provider.js";
import { ProviderBudgetError, providerRetryDelayMs, wrapProviderRegistry } from "./provider.js";
import { computeReportData, loadRunArtifacts } from "../report/morning.js";
import { loadAuthoringState } from "../omega/receipts.js";
import { acquireRunLock } from "../omega/run-lock.js";
import {
  assertSafeShiftId,
  childProgress,
  claimNextWork,
  completeWork,
  createShiftQueue,
  loadShiftQueue,
  reasonCodeFor,
  shiftDir,
} from "./queue.js";
import {
  appendShiftEvent,
  createShiftState,
  formatShiftStatus,
  loadShiftState,
  MAX_OMEGA_REQUESTS_PER_SHIFT,
  MAX_PROVED_PER_SHIFT,
  MAX_TIRION_ATTEMPTS_PER_SHIFT,
  persistShiftState,
  readShiftEvents,
  shiftStatePath,
  validateShiftEventLog,
} from "./state.js";

/**
 * Persistent overnight scheduler (Milestone E2).
 *
 * One scheduler process drives one shift at a time (ownership lock
 * `shift-<shiftId>-scheduler`, distinct from the queue's short-lived
 * operation lock and from child run locks). Cycles run on the original
 * wall-clock timeline (start + k*interval); overruns skip missed slots
 * instead of bursting catch-up jobs, and an active child always
 * finishes before the schedule advances. After the E1 queue is
 * exhausted (or execution limits are reached) cycles perform genuine
 * monitoring: Sonar/source refresh and combined re-verification of
 * previously proved witnesses in fresh snapshots. Nothing is applied,
 * committed, or pushed automatically.
 */

const COMPLETED = "completed";
const FAILED = "failed";

function gitOut(root, args) {
  return execFileSync(gitExecutable(), args, { cwd: root, encoding: "utf8" }).trim();
}

function pinRevisions(root) {
  return {
    main: gitOut(root, ["rev-parse", "--verify", "refs/heads/main^{commit}"]),
    head: gitOut(root, ["rev-parse", "HEAD"]),
    clean: gitOut(root, ["status", "--porcelain"]) === "",
  };
}

function resolveServices(overrides = {}, abortPromise = null) {
  return {
    readSonar: overrides.readSonar ?? readSonar,
    prepareSnapshot: overrides.prepareSnapshot ?? prepareSnapshot,
    scanSnapshot: overrides.scanSnapshot ?? scanSnapshot,
    cleanSuite: overrides.cleanSuite ?? cleanSuite,
    runChild: overrides.runChild ?? runOnce,
    resumeChild: overrides.resumeChild ?? resumeOnce,
    now: overrides.now ?? (() => new Date().toISOString()),
    // Default sleep is interruptible by graceful-stop signals; injected
    // test sleeps replace it wholesale.
    sleep: overrides.sleep ?? ((ms) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      abortPromise?.then(() => { clearTimeout(timer); resolve(); });
    })),
    log: overrides.log ?? console.log,
    // Pass-through child services for runOnce/resumeOnce.
    model: overrides.model,
    providerRegistry: overrides.providerRegistry,
    worker: overrides.worker,
    env: overrides.env,
    maxCostUsd: overrides.maxCostUsd,
    costOfRequest: overrides.costOfRequest,
    providerRetryBaseDelayMs: overrides.providerRetryBaseDelayMs,
  };
}

/**
 * Hard authoring budget: durably reserve one Tirion invocation before
 * it happens. Called synchronously from inside the child (via the
 * reserveAuthoringAttempt service hook) immediately before every
 * actual worker invocation — revisions included. Receipt reuse never
 * reaches the hook, so reuse consumes no attempt. Returns false when
 * the shift budget is exhausted; the child then refuses to invoke.
 */
function reserveAuthoringAttempt(ctx) {
  if (ctx.state.counters.tirionAttempts >= MAX_TIRION_ATTEMPTS_PER_SHIFT) return false;
  ctx.state.counters.tirionAttempts += 1;
  persist(ctx);
  return true;
}

function monetaryEstimate(ctx, request) {
  try {
    const estimate = ctx.services.costOfRequest?.(request);
    return Number.isFinite(estimate) && estimate >= 0 ? estimate : null;
  } catch {
    return null;
  }
}

function omegaBudgetBlockedCode(ctx, request) {
  const { state } = ctx;
  if (state.executionMode !== "paid") return "local_budget_exhausted";
  if (state.counters.omegaRequests >= state.limits.maxOmegaRequests) return "local_budget_exhausted";
  const maxCostUsd = state.limits.maxCostUsd;
  if (maxCostUsd !== null && maxCostUsd !== undefined) {
    const estimate = request ? monetaryEstimate(ctx, request) : null;
    const reported = state.usage.costUsd ?? 0;
    if (estimate !== null && reported + estimate > maxCostUsd) return "monetary_budget_exhausted";
    if (estimate === null && state.usage.costUsd !== null && state.usage.costUsd !== undefined
      && state.usage.costUsd >= maxCostUsd) return "monetary_budget_exhausted";
  }
  return null;
}

function recordProviderUsage(ctx, usage) {
  if (!usage) return;
  const { state } = ctx;
  let changed = false;
  for (const field of ["promptTokens", "completionTokens", "reasoningTokens", "totalTokens", "costUsd"]) {
    if (Number.isFinite(usage[field])) {
      state.usage[field] = (state.usage[field] ?? 0) + usage[field];
      changed = true;
    }
  }
  if (!changed) return;
  state.usage.reportedRequests += 1;
  state.provider = { status: "available", reasonCode: null, updatedAt: ctx.services.now() };
  persist(ctx);
}

function recordProviderSuccess(ctx) {
  const { state } = ctx;
  if (state.provider.status === "available" && state.provider.reasonCode === null) return;
  state.provider = { status: "available", reasonCode: null, updatedAt: ctx.services.now() };
  persist(ctx);
}

function enterMonitoringOnly(ctx, reasonCode, providerStatus = "unavailable") {
  const { state } = ctx;
  const changed = state.executionMode !== "monitoring-only";
  state.executionMode = "monitoring-only";
  state.provider = { status: providerStatus, reasonCode, updatedAt: ctx.services.now() };
  state.lastError = { code: reasonCode, at: ctx.services.now() };
  persist(ctx);
  if (changed) {
    emit(ctx, {
      action: "execution-mode-changed",
      result: reasonCode,
      detail: { executionMode: "monitoring-only", providerStatus },
    });
  }
}

function recordProviderFailure(ctx, classified, { exhausted = false } = {}) {
  // A blocked reserve after monitoring-only was entered for an actual
  // provider failure must not overwrite that originating reason with
  // the secondary local-budget refusal.
  if (ctx.state.executionMode === "monitoring-only" && ctx.state.provider.status === "unavailable"
    && (classified.code === "local_budget_exhausted" || classified.code === "monetary_budget_exhausted")) {
    return;
  }
  const unavailable = exhausted || !classified.retryable;
  if (unavailable) {
    enterMonitoringOnly(ctx, classified.code, "unavailable");
    return;
  }
  ctx.state.provider = { status: "degraded", reasonCode: classified.code, updatedAt: ctx.services.now() };
  ctx.state.lastError = { code: classified.code, at: ctx.services.now() };
  persist(ctx);
}

function recordProviderRetry(ctx, classified) {
  ctx.state.counters.providerRetries += 1;
  ctx.state.provider = { status: "degraded", reasonCode: classified.code, updatedAt: ctx.services.now() };
  ctx.state.lastError = { code: classified.code, at: ctx.services.now() };
  persist(ctx);
}

/**
 * Durably reserve one Omega model request before it fires. The count
 * is persisted synchronously, so retries, later child runs, and
 * scheduler restarts all draw from the same shift budget. A blocked
 * reservation transitions the shift to monitoring-only mode and
 * throws a sanitized local-budget error without invoking the provider.
 */
function reserveOmegaRequest(ctx, request) {
  const blocked = omegaBudgetBlockedCode(ctx, request);
  if (blocked) {
    recordProviderFailure(ctx, { code: blocked, retryable: false }, { exhausted: true });
    throw new ProviderBudgetError(blocked);
  }
  ctx.state.counters.omegaRequests += 1;
  persist(ctx);
}

function providerHooks(ctx) {
  return {
    reserve: (request) => reserveOmegaRequest(ctx, request),
    hasBudget: (request) => omegaBudgetBlockedCode(ctx, request) === null,
    blockedCode: (request) => omegaBudgetBlockedCode(ctx, request) ?? "local_budget_exhausted",
    recordUsage: (usage) => recordProviderUsage(ctx, usage),
    recordSuccess: () => recordProviderSuccess(ctx),
    recordFailure: (classified, options) => recordProviderFailure(ctx, classified, options),
    recordRetry: (classified) => recordProviderRetry(ctx, classified),
    retryDelayMs: (retryIndex) => providerRetryDelayMs(retryIndex, ctx.services.providerRetryBaseDelayMs),
    sleep: (ms) => ctx.services.sleep(ms),
    nowMs: () => nowMs(ctx),
    deadlineMs: Date.parse(ctx.state.plannedEndAt),
  };
}

function budgetedRegistry(ctx) {
  if (ctx.budgetedRegistry !== undefined) return ctx.budgetedRegistry;
  const s = ctx.services;
  let registry = s.providerRegistry;
  if (registry === undefined || registry === null) {
    const model = s.model ?? requireModel();
    // The scheduler wrapper is the sole retryer for paid work: disable
    // SDK-internal transport retries so every physical attempt is
    // reserved and counted here.
    registry = buildProviderRegistry(model, s.env ?? process.env, { retry: false }).registry;
  }
  ctx.budgetedRegistry = wrapProviderRegistry(registry, providerHooks(ctx));
  return ctx.budgetedRegistry;
}

function childServices(ctx) {
  const s = ctx.services;
  const child = {
    readSonar: s.readSonar,
    prepareSnapshot: s.prepareSnapshot,
    scanSnapshot: s.scanSnapshot,
  };
  if (s.model !== undefined) child.model = s.model;
  child.providerRegistry = budgetedRegistry(ctx);
  if (s.worker !== undefined) child.worker = s.worker;
  child.reserveAuthoringAttempt = () => reserveAuthoringAttempt(ctx);
  return child;
}

function queueArgs(ctx) {
  return {
    stateDir: ctx.stateDir,
    shiftId: ctx.state.shiftId,
    sourceSha: ctx.state.sourceSha,
    runnerRevision: ctx.state.runnerRevision,
  };
}

function nowMs(ctx) {
  return Date.parse(ctx.services.now());
}

function persist(ctx) {
  ctx.state.lastActivityAt = ctx.services.now();
  persistShiftState(ctx.stateDir, ctx.state);
}

function emit(ctx, fields, ts = ctx.services.now()) {
  const entry = appendShiftEvent(ctx.stateDir, ctx.state, fields, ts);
  ctx.services.log(`[${ctx.state.shiftId}] ${entry.action} cycle=${entry.cycle}`
    + `${entry.result !== undefined ? ` result=${entry.result}` : ""}`
    + `${entry.nextCycleAt ? ` next=${entry.nextCycleAt}` : ""}`);
  return entry;
}

function recordFailure(ctx, error) {
  ctx.state.counters.consecutiveFailures += 1;
  const code = error?.providerCode ?? error?.classification
    ?? reasonCodeFor(String(error?.message ?? error));
  ctx.state.lastError = { code, at: ctx.services.now() };
}

function failShift(ctx, code) {
  ctx.state.status = "failed";
  ctx.state.completedAt = ctx.services.now();
  ctx.state.activeChildRunId = null;
  ctx.state.lastError = { code, at: ctx.services.now() };
  persist(ctx);
  emitTerminalEvent(ctx);
}

/**
 * The one terminal-event construction shared by normal completion,
 * failure, and recovery. Failed shifts — including a shift whose
 * successful-cycle count is zero — always use shift-failed with the
 * persisted failure code; successful/degraded shifts use
 * shift-completed with the persisted status.
 */
function terminalEventFields(state) {
  if (state.status === "failed") {
    return { action: "shift-failed", result: state.lastError?.code ?? "failed" };
  }
  return { action: "shift-completed", result: state.status };
}

function emitTerminalEvent(ctx) {
  return emit(ctx, terminalEventFields(ctx.state), ctx.state.completedAt);
}

function isRecordedTerminalEvent(entry, state, fields) {
  if (entry.action === fields.action && entry.result === fields.result) return true;
  // Compatibility with pre-E2.3 evidence: a zero-success shift was
  // persisted as failed but emitted shift-completed/result=failed.
  // That is already terminal evidence, so recovery must not add a
  // second terminal event alongside it.
  return state.status === "failed" && entry.action === "shift-completed" && entry.result === "failed";
}

/**
 * Recover a terminal event lost to a crash between persisting terminal
 * state and appending its event. Persisted state is authoritative:
 * the missing event is appended exactly once, timestamped with the
 * original completedAt, and the state file is not rewritten. When the
 * expected terminal event is already present the full history is
 * validated first (earlier malformed records are reported, never
 * rewritten), so repeated terminal resume stays byte-for-byte
 * idempotent for valid evidence.
 */
function reconcileTerminalEvent(ctx) {
  const { state } = ctx;
  if (state.status === "running") return false;
  const fields = terminalEventFields(state);
  const alreadyRecorded = readShiftEvents(ctx.stateDir, state.shiftId)
    .some((entry) => isRecordedTerminalEvent(entry, state, fields));
  if (alreadyRecorded) {
    validateShiftEventLog(ctx.stateDir, state.shiftId);
    return false;
  }
  appendShiftEvent(ctx.stateDir, state, fields, state.completedAt);
  return true;
}

function syncCounters(ctx) {
  const queue = loadShiftQueue(queueArgs(ctx));
  ctx.state.counters.proved = queue.items.filter((i) => i.status === "proved").length;
  ctx.state.counters.held = queue.items.filter((i) => i.status === "held").length;
  return queue;
}

function readChildDecision(childDir) {
  const file = join(childDir, "events.jsonl");
  if (!existsSync(file)) return null;
  let decision = null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.action === "decision" && typeof entry.status === "string") decision = entry;
    } catch { /* tolerate torn trailing line */ }
  }
  return decision;
}

/**
 * Independently validate a child's outcome before it can be finalized
 * as proved: successful execution, correct run identity, pinned
 * revisions, matching fingerprint, and the morning-report verifier's
 * own PROVED ruling (completed receipt, patch, replay, clean runs,
 * killed mutation). A failed exit, a foreign/misleading decision
 * event, or any evidence mismatch can never produce `proved`.
 */
function validateChildOutcome(ctx, item, exitCode, { evidenceOnly = false } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!evidenceOnly && exitCode !== 0) return fail("Child execution did not succeed.");
  const decision = readChildDecision(join(ctx.stateDir, item.childRunId));
  if (!decision) return fail("No terminal decision recorded by child.");
  if (decision.runId !== undefined && decision.runId !== item.childRunId) {
    return fail("Child decision belongs to a different run.");
  }
  let data;
  try {
    data = computeReportData(loadRunArtifacts({ stateDir: ctx.stateDir, runId: item.childRunId }));
  } catch (error) {
    return fail(`Child evidence could not be verified: ${error.message}`);
  }
  if (data.runId !== item.childRunId) return fail("Child evidence run ID mismatch.");
  if (data.sourceSha !== ctx.state.sourceSha || data.runnerRevision !== ctx.state.runnerRevision) {
    return fail("Child evidence revision mismatch.");
  }
  if (data.survivor?.fingerprint !== item.fingerprint) return fail("Child evidence fingerprint mismatch.");
  if (data.overall !== "PROVED") {
    return fail(data.criticalIssues?.[0] ?? decision.reason ?? "Child evidence did not verify as PROVED.");
  }
  return { ok: true, decision, reason: decision.reason ?? "Child verified PROVED." };
}

function finalizeChild(ctx, item, exitCode, options = {}) {
  const verdict = validateChildOutcome(ctx, item, exitCode, options);
  const outcome = verdict.ok ? "proved" : "held";
  const reason = verdict.reason;
  completeWork({
    ...queueArgs(ctx),
    workId: item.workId,
    childRunId: item.childRunId,
    outcome,
    reason,
  });
  emit(ctx, { action: "child-completed", childRunId: item.childRunId, result: verdict.decision?.status ?? outcome });
  emit(ctx, {
    action: outcome === "proved" ? "work-proved" : "work-held",
    childRunId: item.childRunId,
    detail: { reasonCode: reasonCodeFor(reason) },
  });
  ctx.state.activeChildRunId = null;
  syncCounters(ctx);
  persist(ctx);
}

async function executeClaimed(ctx, item) {
  ctx.state.activeChildRunId = item.childRunId;
  persist(ctx);
  emit(ctx, { action: "child-started", childRunId: item.childRunId });
  const exitCode = await ctx.services.runChild(item.childRunId, ctx.root, {
    ...childServices(ctx),
    targetWork: {
      fingerprint: item.fingerprint,
      sourceSha: ctx.state.sourceSha,
      runnerRevision: ctx.state.runnerRevision,
    },
  });
  finalizeChild(ctx, item, exitCode);
}

async function reconcileClaimed(ctx, claim) {
  const item = claim.item;
  if (claim.phase === "no-child") {
    await executeClaimed(ctx, item);
    return;
  }
  if (claim.phase === "resumable" || claim.phase === "finished") {
    ctx.state.activeChildRunId = item.childRunId;
    persist(ctx);
    emit(ctx, { action: "child-resumed", childRunId: item.childRunId, detail: { phase: claim.phase } });
    const exitCode = await ctx.services.resumeChild(item.childRunId, ctx.root, childServices(ctx));
    finalizeChild(ctx, item, exitCode);
    return;
  }
  // incomplete/corrupt: explicit held outcome, never a blind fresh child.
  ctx.state.activeChildRunId = item.childRunId;
  persist(ctx);
  completeWork({
    ...queueArgs(ctx),
    workId: item.workId,
    childRunId: item.childRunId,
    outcome: "held",
    reason: "Recovery evidence is incomplete or corrupt; held for human review.",
  });
  emit(ctx, { action: "work-held", childRunId: item.childRunId, result: "recovery-required", detail: { phase: claim.phase } });
  ctx.state.activeChildRunId = null;
  syncCounters(ctx);
  persist(ctx);
}

/**
 * Resolve a proved item's independently verified witness. The morning
 * report verifier's successfulAttempt is authoritative: only that
 * attempt's receipt is eligible, and there is never a fallback to a
 * rejected earlier attempt. loadAuthoringState additionally verifies
 * receipt identity, digest, filename, and mutation binding. Returns
 * null when the verified witness cannot be established.
 */
function readWitnessContent(ctx, item) {
  let data;
  try {
    data = computeReportData(loadRunArtifacts({ stateDir: ctx.stateDir, runId: item.childRunId }));
  } catch {
    return null;
  }
  if (!data || data.runId !== item.childRunId || data.overall !== "PROVED"
    || !Number.isInteger(data.successfulAttempt) || data.successfulAttempt < 1) {
    return null;
  }
  if (data.sourceSha !== ctx.state.sourceSha || data.runnerRevision !== ctx.state.runnerRevision
    || data.survivor?.fingerprint !== item.fingerprint
    || data.survivor?.file !== item.file || data.survivor?.line !== item.line || data.survivor?.column !== item.column) {
    return null;
  }
  const filename = `test/witness-${item.line}-${item.column}.test.js`;
  try {
    const state = loadAuthoringState(ctx.stateDir, {
      runId: item.childRunId,
      sha: ctx.state.sourceSha,
      fingerprint: item.fingerprint,
      attempt: data.successfulAttempt,
      filename,
    });
    return state.kind === "completed" ? state.test : null;
  } catch {
    return null;
  }
}

/** Deterministic summary of Sonar findings for change detection. */
function sonarSummary(sonar, at) {
  const issues = Array.isArray(sonar?.issues) ? sonar.issues : [];
  const joined = issues
    .map((i) => `${i.rule ?? ""}|${i.component ?? ""}|${i.line ?? ""}`)
    .sort()
    .join("\n");
  return {
    gate: sonar.gate,
    coverage: sonar.coverage ?? null,
    complexity: sonar.complexity ?? null,
    uncoveredConditions: sonar.uncoveredConditions ?? null,
    analysisId: sonar.analysisId ?? null,
    findingsHash: createHash("sha256").update(joined).digest("hex").slice(0, 16),
    findingsCount: issues.length,
    at,
  };
}

function sonarChanged(prev, next) {
  if (!prev || !next) return true;
  return prev.gate !== next.gate
    || prev.coverage !== next.coverage
    || prev.complexity !== next.complexity
    || prev.uncoveredConditions !== next.uncoveredConditions
    || prev.analysisId !== next.analysisId
    || prev.findingsHash !== next.findingsHash;
}

async function monitoringCycle(ctx, prevSonar, reason) {
  if (reason === "queue-exhausted") {
    emit(ctx, { action: "queue-exhausted", result: "exhausted" });
  }
  const queue = loadShiftQueue(queueArgs(ctx));
  const provedItems = queue.items.filter((i) => i.status === "proved");
  let verificationOk = true;
  if (provedItems.length > 0) {
    emit(ctx, { action: "verification-started", detail: { provedCount: provedItems.length } });
    const snapshot = join(ctx.scratch, `monitoring-${ctx.state.currentCycle}`);
    try {
      ctx.services.prepareSnapshot(ctx.root, snapshot, ctx.state.sourceSha);
      const written = new Set();
      for (const item of provedItems) {
        const content = readWitnessContent(ctx, item);
        if (content === null) throw new Error(`proved witness missing or invalid for child ${item.childRunId}`);
        const filename = `test/witness-${item.line}-${item.column}.test.js`;
        if (written.has(filename) || existsSync(join(snapshot, filename))) {
          throw new Error(`witness filename collision at ${filename}`);
        }
        written.add(filename);
        mkdirSync(join(snapshot, "test"), { recursive: true });
        writeFileSync(join(snapshot, filename), content);
      }
      const passes = ctx.services.cleanSuite(snapshot);
      const expected = (ctx.state.baselinePasses ?? 0) + provedItems.length;
      const ok = passes === expected;
      emit(ctx, { action: "verification-completed", result: ok ? "passed" : "failed", detail: { passes, expected } });
      if (!ok) {
        verificationOk = false;
        recordFailure(ctx, new Error("combined witness suite verification failed"));
      }
    } catch (error) {
      verificationOk = false;
      recordFailure(ctx, error);
      emit(ctx, { action: "verification-completed", result: "failed" });
    } finally {
      rmSync(snapshot, { recursive: true, force: true });
    }
  }
  const changed = sonarChanged(prevSonar, ctx.state.lastSonar);
  emit(ctx, {
    action: "monitoring-completed",
    result: verificationOk ? (changed ? "changed" : "no-change") : "verification-failed",
    detail: {
      reason,
      gate: ctx.state.lastSonar?.gate ?? "Unavailable",
      findingsHash: ctx.state.lastSonar?.findingsHash ?? "Unavailable",
    },
  });
  return verificationOk;
}

function paidWorkBlockReason(ctx) {
  const { state } = ctx;
  if (state.executionMode === "monitoring-only") {
    return state.provider.reasonCode ?? "local_budget_exhausted";
  }
  if (state.counters.omegaRequests >= state.limits.maxOmegaRequests) return "local_budget_exhausted";
  if (state.counters.tirionAttempts >= MAX_TIRION_ATTEMPTS_PER_SHIFT) return "local_budget_exhausted";
  if (state.counters.proved >= MAX_PROVED_PER_SHIFT) return "proved_limit_reached";
  if (state.limits.maxCostUsd !== null && state.usage.costUsd !== null && state.usage.costUsd !== undefined
    && state.usage.costUsd >= state.limits.maxCostUsd) return "monetary_budget_exhausted";
  return null;
}

function refreshExecutionMode(ctx) {
  const reason = paidWorkBlockReason(ctx);
  if (reason && ctx.state.executionMode !== "monitoring-only") {
    const providerStatus = reason === "proved_limit_reached"
      || reason === "local_budget_exhausted"
      || reason === "monetary_budget_exhausted" ? "available" : ctx.state.provider.status;
    enterMonitoringOnly(ctx, reason, providerStatus);
  }
  return reason;
}

async function runCycle(ctx) {
  const { state } = ctx;
  state.currentCycle += 1;
  persist(ctx);
  emit(ctx, { action: "cycle-started" });
  let result = COMPLETED;
  try {
    const pins = pinRevisions(ctx.root);
    if (pins.main !== state.sourceSha) {
      failShift(ctx, "source-drift");
      result = FAILED;
    } else if (pins.head !== state.runnerRevision) {
      failShift(ctx, "runner-drift");
      result = FAILED;
    } else {
      const prevSonar = state.lastSonar;
      let sonar = null;
      try {
        sonar = await ctx.services.readSonar(state.sourceSha);
      } catch (error) {
        recordFailure(ctx, error);
        emit(ctx, { action: "sonar-checked", result: "failed" });
        result = FAILED;
      }
      if (sonar !== null) {
        state.lastSonar = sonarSummary(sonar, ctx.services.now());
        emit(ctx, { action: "sonar-checked", result: sonar.gate, detail: { coverage: sonar.coverage ?? null } });
        if (sonar.gate !== "OK") {
          recordFailure(ctx, new Error("SonarQube quality gate is not OK"));
          result = FAILED;
        } else {
          emit(ctx, { action: "source-verified", result: "passed" });
          syncCounters(ctx);
          const blockReason = refreshExecutionMode(ctx);
          if (blockReason) {
            const monitoringReason = state.provider.status !== "available" ? "monitoring-only" : "limits-reached";
            if (!(await monitoringCycle(ctx, prevSonar, monitoringReason))) result = FAILED;
          } else {
            const claim = claimNextWork(queueArgs(ctx));
            if (claim.outcome === "claimed") {
              emit(ctx, { action: "work-claimed", childRunId: claim.childRunId });
              await executeClaimed(ctx, claim.item);
            } else if (claim.outcome === "recovery-required") {
              await reconcileClaimed(ctx, claim);
            } else {
              if (!(await monitoringCycle(ctx, prevSonar, "queue-exhausted"))) result = FAILED;
            }
          }
        }
      }
    }
  } catch (error) {
    recordFailure(ctx, error);
    result = FAILED;
  }
  if (result === COMPLETED) {
    state.counters.successfulCycles += 1;
    state.counters.consecutiveFailures = 0;
    state.lastSuccessfulActivityAt = ctx.services.now();
  } else {
    state.counters.failedCycles += 1;
  }
  state.counters.cyclesCompleted = state.currentCycle;
  emit(ctx, { action: "cycle-completed", result });
  persist(ctx);
}

function advanceSchedule(ctx) {
  const { state } = ctx;
  const startMs = Date.parse(state.startedAt);
  const nowValue = nowMs(ctx);
  let due = startMs + state.currentCycle * state.intervalMs;
  while (due <= nowValue) due += state.intervalMs;
  state.nextCycleAt = new Date(due).toISOString();
}

async function ensureInitialized(ctx) {
  const { state } = ctx;
  const pins = pinRevisions(ctx.root);
  if (pins.main !== state.sourceSha) { failShift(ctx, "source-drift"); return false; }
  if (pins.head !== state.runnerRevision) { failShift(ctx, "runner-drift"); return false; }
  const queueFile = join(shiftDir(ctx.stateDir, state.shiftId), "queue.json");
  if (state.initialization.queueInitialized) {
    // The queue was durably created by a previous initialization: a
    // missing or corrupt queue now is an explicit recovery-required
    // failure — never a silent recreation that resets processed work.
    let queueOk = existsSync(queueFile);
    if (queueOk) {
      try { loadShiftQueue(queueArgs(ctx)); } catch { queueOk = false; }
    }
    if (!queueOk) { failShift(ctx, "recovery_required"); return false; }
  }
  const needsInit = !state.initialization.sonarVerified
    || !state.initialization.baselineScanned
    || !state.initialization.queueInitialized;
  if (!needsInit) return true;
  emit(ctx, { action: "initialization-started", result: "started" });
  if (!pins.clean) {
    failShift(ctx, "gate-failed");
    return false;
  }
  if (!state.initialization.sonarVerified) {
    let sonar;
    try {
      sonar = await ctx.services.readSonar(state.sourceSha);
    } catch (error) {
      recordFailure(ctx, error);
      failShift(ctx, "gate-failed");
      return false;
    }
    if (sonar.gate !== "OK") {
      failShift(ctx, "gate-failed");
      return false;
    }
    state.lastSonar = sonarSummary(sonar, ctx.services.now());
    state.initialization.sonarVerified = true;
    persist(ctx);
    emit(ctx, { action: "sonar-checked", result: sonar.gate });
  }
  const snapshot = join(ctx.scratch, "init-snapshot");
  ctx.services.prepareSnapshot(ctx.root, snapshot, state.sourceSha);
  state.initialization.snapshotPrepared = true;
  persist(ctx);
  if (!state.initialization.baselineScanned) {
    state.baselinePasses = ctx.services.cleanSuite(snapshot);
    state.initialization.baselineScanned = true;
    persist(ctx);
  }
  const parsed = ctx.services.scanSnapshot(snapshot, join(ctx.scratch, "before.json"));
  if (!state.initialization.queueInitialized) {
    createShiftQueue({
      ...queueArgs(ctx),
      survivors: parsed.survivors,
    });
    state.initialization.queueInitialized = true;
  }
  persist(ctx);
  emit(ctx, { action: "initialization-completed", result: "completed" });
  return true;
}

/**
 * Clear a stale activeChildRunId: durable queue evidence showing the
 * child already finalized (crash between queue finalization and shift
 * persistence) is authoritative over the lagging shift field.
 */
function clearStaleActiveChild(ctx) {
  if (!ctx.state.activeChildRunId) return;
  const queue = loadShiftQueue(queueArgs(ctx));
  const stillActive = queue.items.some(
    (i) => i.childRunId === ctx.state.activeChildRunId && i.status === "in_progress",
  );
  if (!stillActive) {
    ctx.state.activeChildRunId = null;
    persist(ctx);
  }
}

/**
 * At the deadline, reconcile an unresolved claimed item from durable
 * evidence only — never by resuming execution, so no new model calls
 * or Tirion invocations can occur here. Independently verifiable
 * completed evidence is finalized (proved only when the full child
 * outcome validates); every unresolved item is held explicitly.
 */
async function reconcileAtDeadline(ctx) {
  clearStaleActiveChild(ctx);
  const queue = loadShiftQueue(queueArgs(ctx));
  const item = queue.items.find((i) => i.status === "in_progress");
  if (!item) return;
  const progress = childProgress(ctx.stateDir, item, queue);
  let verdict = null;
  if (progress.phase === "resumable" || progress.phase === "finished") {
    verdict = validateChildOutcome(ctx, item, 0, { evidenceOnly: true });
    if (verdict.ok) {
      finalizeChild(ctx, item, 0, { evidenceOnly: true });
      return;
    }
  }
  const reason = progress.phase === "finished"
    ? verdict.reason
    : progress.phase === "no-child"
      ? "Shift deadline reached before the claimed child started; held for human review."
      : progress.phase === "resumable"
        ? "Shift deadline reached before the child completed; held for human review."
        : "Recovery evidence is incomplete or corrupt; held for human review.";
  completeWork({
    ...queueArgs(ctx),
    workId: item.workId,
    childRunId: item.childRunId,
    outcome: "held",
    reason,
  });
  emit(ctx, { action: "work-held", childRunId: item.childRunId, result: "deadline-reconciled", detail: { phase: progress.phase } });
  ctx.state.activeChildRunId = null;
  syncCounters(ctx);
  persist(ctx);
}

async function runLoop(ctx) {
  const { state } = ctx;
  if (!(await ensureInitialized(ctx))) return state;
  clearStaleActiveChild(ctx);
  const endMs = Date.parse(state.plannedEndAt);
  const onSignal = () => { ctx.abort = true; ctx._resolveAbort?.(); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    while (state.status === "running" && !ctx.abort) {
      const nowValue = nowMs(ctx);
      if (nowValue >= endMs) break;
      if (state.nextCycleAt) {
        const due = Date.parse(state.nextCycleAt);
        const wake = Math.min(due, endMs);
        if (nowValue < wake) {
          await ctx.services.sleep(wake - nowValue);
          continue;
        }
      }
      await runCycle(ctx);
      if (state.status !== "running") break;
      advanceSchedule(ctx);
      persist(ctx);
      if (Date.parse(state.nextCycleAt) < endMs) {
        emit(ctx, { action: "next-cycle-scheduled", nextCycleAt: state.nextCycleAt });
      }
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  if (ctx.abort && state.status === "running") {
    emit(ctx, { action: "shift-interrupted", result: "graceful-stop" });
    persist(ctx);
    return state;
  }
  if (state.status === "running") {
    // Reconcile any unresolved claimed work before terminal completion:
    // a shift never reports success with work still in flight.
    try {
      await reconcileAtDeadline(ctx);
    } catch (error) {
      recordFailure(ctx, error);
      failShift(ctx, "recovery_required");
      return state;
    }
  }
  if (state.status === "running") {
    // Final health check at the planned end (after any in-flight cycle).
    let health = "passed";
    try {
      const sonar = await ctx.services.readSonar(state.sourceSha);
      const pins = pinRevisions(ctx.root);
      if (sonar.gate !== "OK" || pins.main !== state.sourceSha || pins.head !== state.runnerRevision) health = "failed";
    } catch {
      health = "failed";
    }
    state.finalHealth = { result: health, at: ctx.services.now() };
    if (health === "failed") {
      state.lastError = { code: "gate_failed", at: ctx.services.now() };
    }
    if (state.counters.successfulCycles === 0) {
      state.status = "failed";
      state.lastError ??= { code: "no-successful-cycles", at: ctx.services.now() };
    } else if (health === "passed" && state.counters.consecutiveFailures === 0 && state.executionMode === "paid") {
      state.status = "completed";
    } else {
      state.status = "completed-degraded";
    }
    state.completedAt = ctx.services.now();
    state.nextCycleAt = null;
    persist(ctx);
    emitTerminalEvent(ctx);
  }
  return state;
}

function acquireSchedulerLock(stateDir, shiftId) {
  mkdirSync(stateDir, { recursive: true });
  return acquireRunLock(stateDir, `shift-${shiftId}-scheduler`);
}

function makeContext({ stateDir, root, state, services }) {
  let resolveAbort;
  const abortPromise = new Promise((resolve) => { resolveAbort = resolve; });
  return {
    stateDir,
    root,
    state,
    services: resolveServices(services, abortPromise),
    scratch: mkdtempSync(join(tmpdir(), "nw-shift-")),
    abort: false,
    _resolveAbort: resolveAbort,
  };
}

function cleanupScratch(ctx) {
  rmSync(ctx.scratch, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Create a new shift (duplicate creation is refused) and run its
 * scheduler loop to completion, failure, or graceful interruption.
 */
export async function createAndRunShift({ stateDir, root, shiftId, durationMs, intervalMs, maxOmegaRequests, maxCostUsd, services } = {}) {
  assertSafeShiftId(shiftId);
  if (!Number.isInteger(durationMs) || durationMs <= 0) throw new Error("shift duration must be a positive finite number of milliseconds.");
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new Error("shift interval must be a positive finite number of milliseconds.");
  const lock = acquireSchedulerLock(stateDir, shiftId);
  try {
    if (existsSync(shiftStatePath(stateDir, shiftId))) {
      throw new Error(`Shift "${shiftId}" already exists at ${shiftStatePath(stateDir, shiftId)}; refusing duplicate creation. Use shift-resume to continue it.`);
    }
    const pins = pinRevisions(root);
    if (!pins.clean) throw new Error("Commit or set aside local changes before starting a shift.");
    const resolved = resolveServices(services);
    const effectiveMaxOmegaRequests = maxOmegaRequests ?? services?.maxOmegaRequests ?? MAX_OMEGA_REQUESTS_PER_SHIFT;
    if (!Number.isInteger(effectiveMaxOmegaRequests) || effectiveMaxOmegaRequests <= 0) {
      throw new Error("maxOmegaRequests must be a positive integer.");
    }
    const effectiveMaxCostUsd = maxCostUsd ?? services?.maxCostUsd ?? null;
    if (effectiveMaxCostUsd !== null && (!Number.isFinite(effectiveMaxCostUsd) || effectiveMaxCostUsd <= 0)) {
      throw new Error("maxCostUsd must be null or a positive finite number.");
    }
    const startedAt = resolved.now();
    const state = createShiftState({
      shiftId,
      sourceSha: pins.main,
      runnerRevision: pins.head,
      startedAt,
      plannedEndAt: new Date(Date.parse(startedAt) + durationMs).toISOString(),
      durationMs,
      intervalMs,
      maxOmegaRequests: effectiveMaxOmegaRequests,
      maxCostUsd: effectiveMaxCostUsd,
    });
    const ctx = makeContext({ stateDir, root, state, services });
    try {
      persist(ctx);
      emit(ctx, { action: "shift-started", result: "started" }, state.startedAt);
      return await runLoop(ctx);
    } finally {
      cleanupScratch(ctx);
    }
  } finally {
    lock.release();
  }
}

/**
 * Resume a persisted shift: reconcile interrupted queue work through
 * the normal cycle path, never restarting the original countdown.
 * Resuming a terminal (completed/failed) shift is idempotent.
 */
export async function resumeShift({ stateDir, root, shiftId, services } = {}) {
  assertSafeShiftId(shiftId);
  const lock = acquireSchedulerLock(stateDir, shiftId);
  try {
    const state = loadShiftState({ stateDir, shiftId });
    const ctx = makeContext({ stateDir, root, state, services });
    try {
      if (state.status !== "running") {
        // Terminal shifts are immutable except for recovering a terminal
        // event lost between state persistence and event append; the
        // reconciliation itself is exactly-once and preserves
        // completedAt. Return the existing result thereafter.
        reconcileTerminalEvent(ctx);
        return { outcome: `already-${state.status}`, state };
      }
      const downtimeMs = Math.max(0, nowMs(ctx) - Date.parse(state.lastActivityAt));
      state.counters.interruptions += 1;
      state.counters.recoveries += 1;
      state.runnerPid = process.pid;
      emit(ctx, { action: "shift-resumed", result: "resumed", detail: { downtimeMs } });
      persist(ctx);
      await runLoop(ctx);
      return { outcome: state.status, state };
    } finally {
      cleanupScratch(ctx);
    }
  } finally {
    lock.release();
  }
}

/**
 * Read-only status snapshot for `shift-status`: loads persisted state
 * and queue counts without taking any lock or starting any work.
 */
export function getShiftStatus({ stateDir, shiftId, now } = {}) {
  assertSafeShiftId(shiftId);
  const state = loadShiftState({ stateDir, shiftId });
  let queueCounts = null;
  const queueFile = join(shiftDir(stateDir, shiftId), "queue.json");
  if (existsSync(queueFile)) {
    try {
      const queue = JSON.parse(readFileSync(queueFile, "utf8"));
      const counts = { pending: 0, inProgress: 0, proved: 0, held: 0 };
      for (const item of queue.items ?? []) {
        if (item.status === "pending") counts.pending += 1;
        else if (item.status === "in_progress") counts.inProgress += 1;
        else if (item.status === "proved") counts.proved += 1;
        else if (item.status === "held") counts.held += 1;
      }
      queueCounts = counts;
    } catch {
      queueCounts = null;
    }
  }
  const nowValue = now ? Date.parse(now()) : Date.now();
  return { state, queueCounts, lines: formatShiftStatus(state, queueCounts, nowValue) };
}
