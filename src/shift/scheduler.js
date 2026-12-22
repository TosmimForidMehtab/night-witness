import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanSuite, gitExecutable, prepareSnapshot, scanSnapshot } from "../mutation/proof.js";
import { readSonar } from "../sonar.js";
import { resumeOnce, runOnce } from "../once.js";
import { acquireRunLock } from "../omega/run-lock.js";
import {
  assertSafeShiftId,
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
  MAX_PROVED_PER_SHIFT,
  MAX_TIRION_ATTEMPTS_PER_SHIFT,
  persistShiftState,
  shiftStatePath,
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

function resolveServices(overrides = {}) {
  return {
    readSonar: overrides.readSonar ?? readSonar,
    prepareSnapshot: overrides.prepareSnapshot ?? prepareSnapshot,
    scanSnapshot: overrides.scanSnapshot ?? scanSnapshot,
    cleanSuite: overrides.cleanSuite ?? cleanSuite,
    runChild: overrides.runChild ?? runOnce,
    resumeChild: overrides.resumeChild ?? resumeOnce,
    now: overrides.now ?? (() => new Date().toISOString()),
    sleep: overrides.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    log: overrides.log ?? console.log,
    // Pass-through child services for runOnce/resumeOnce.
    model: overrides.model,
    providerRegistry: overrides.providerRegistry,
    worker: overrides.worker,
  };
}

function childServices(ctx) {
  const s = ctx.services;
  const child = {
    readSonar: s.readSonar,
    prepareSnapshot: s.prepareSnapshot,
    scanSnapshot: s.scanSnapshot,
  };
  if (s.model !== undefined) child.model = s.model;
  if (s.providerRegistry !== undefined) child.providerRegistry = s.providerRegistry;
  if (s.worker !== undefined) child.worker = s.worker;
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

function emit(ctx, fields) {
  const entry = appendShiftEvent(ctx.stateDir, ctx.state, fields, ctx.services.now());
  ctx.services.log(`[${ctx.state.shiftId}] ${entry.action} cycle=${entry.cycle}`
    + `${entry.result !== undefined ? ` result=${entry.result}` : ""}`
    + `${entry.nextCycleAt ? ` next=${entry.nextCycleAt}` : ""}`);
  return entry;
}

function recordFailure(ctx, error) {
  ctx.state.counters.consecutiveFailures += 1;
  ctx.state.lastError = { code: reasonCodeFor(String(error?.message ?? error)), at: ctx.services.now() };
}

function failShift(ctx, code) {
  ctx.state.status = "failed";
  ctx.state.completedAt = ctx.services.now();
  ctx.state.activeChildRunId = null;
  ctx.state.lastError = { code, at: ctx.services.now() };
  persist(ctx);
  emit(ctx, { action: "shift-failed", result: code });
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

function countChildAuthoringStarts(childDir) {
  const file = join(childDir, "events.jsonl");
  if (!existsSync(file)) return 0;
  let count = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      if (JSON.parse(line)?.action === "authoring-started") count += 1;
    } catch { /* tolerate torn trailing line */ }
  }
  return count;
}

function countAuthoringStarts(ctx, item) {
  if (ctx.state.countedChildRunIds.includes(item.childRunId)) return;
  ctx.state.counters.tirionAttempts += countChildAuthoringStarts(join(ctx.stateDir, item.childRunId));
  ctx.state.countedChildRunIds.push(item.childRunId);
}

function finalizeChild(ctx, item) {
  const childDir = join(ctx.stateDir, item.childRunId);
  const decision = readChildDecision(childDir);
  const outcome = decision?.status === "PROVED" ? "proved" : "held";
  const reason = decision?.reason ?? "No terminal decision recorded by child.";
  countAuthoringStarts(ctx, item);
  completeWork({
    ...queueArgs(ctx),
    workId: item.workId,
    childRunId: item.childRunId,
    outcome,
    reason,
  });
  emit(ctx, { action: "child-completed", childRunId: item.childRunId, result: decision?.status ?? "no-decision" });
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
  await ctx.services.runChild(item.childRunId, ctx.root, {
    ...childServices(ctx),
    targetWork: {
      fingerprint: item.fingerprint,
      sourceSha: ctx.state.sourceSha,
      runnerRevision: ctx.state.runnerRevision,
    },
  });
  finalizeChild(ctx, item);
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
    await ctx.services.resumeChild(item.childRunId, ctx.root, childServices(ctx));
    finalizeChild(ctx, item);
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

function readWitnessContent(stateDir, item) {
  const childDir = join(stateDir, item.childRunId);
  if (!existsSync(childDir)) return null;
  const attempts = readdirSync(childDir)
    .map((name) => /^witness-attempt-(\d+)\.test\.js$/.exec(name)?.[1])
    .filter((n) => n !== undefined)
    .map(Number)
    .sort((a, b) => b - a);
  for (const attempt of attempts) {
    try {
      const receipt = JSON.parse(readFileSync(join(childDir, `witness-attempt-${attempt}.json`), "utf8"));
      if (receipt?.status === "completed") {
        return readFileSync(join(childDir, `witness-attempt-${attempt}.test.js`), "utf8");
      }
    } catch { /* try the next attempt */ }
  }
  return null;
}

async function monitoringCycle(ctx, prevSonar, reason) {
  if (reason === "queue-exhausted") {
    emit(ctx, { action: "queue-exhausted", result: "exhausted" });
  }
  const queue = loadShiftQueue(queueArgs(ctx));
  const provedItems = queue.items.filter((i) => i.status === "proved");
  if (provedItems.length > 0) {
    emit(ctx, { action: "verification-started", detail: { provedCount: provedItems.length } });
    const snapshot = join(ctx.scratch, `monitoring-${ctx.state.currentCycle}`);
    try {
      ctx.services.prepareSnapshot(ctx.root, snapshot, ctx.state.sourceSha);
      for (const item of provedItems) {
        const content = readWitnessContent(ctx.stateDir, item);
        if (content === null) throw new Error(`proved witness content missing for child ${item.childRunId}`);
        const filename = `test/witness-${item.line}-${item.column}.test.js`;
        mkdirSync(join(snapshot, "test"), { recursive: true });
        writeFileSync(join(snapshot, filename), content);
      }
      const passes = ctx.services.cleanSuite(snapshot);
      const expected = (ctx.state.baselinePasses ?? 0) + provedItems.length;
      const ok = passes === expected;
      emit(ctx, { action: "verification-completed", result: ok ? "passed" : "failed", detail: { passes, expected } });
      if (!ok) recordFailure(ctx, new Error("combined witness suite verification failed"));
    } finally {
      rmSync(snapshot, { recursive: true, force: true });
    }
  }
  const changed = !prevSonar
    || prevSonar.gate !== ctx.state.lastSonar?.gate
    || prevSonar.coverage !== ctx.state.lastSonar?.coverage;
  emit(ctx, {
    action: "monitoring-completed",
    result: changed ? "changed" : "no-change",
    detail: { reason, gate: ctx.state.lastSonar?.gate ?? "Unavailable" },
  });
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
        state.lastSonar = { gate: sonar.gate, coverage: sonar.coverage ?? null, at: ctx.services.now() };
        emit(ctx, { action: "sonar-checked", result: sonar.gate, detail: { coverage: sonar.coverage ?? null } });
        if (sonar.gate !== "OK") {
          recordFailure(ctx, new Error("SonarQube quality gate is not OK"));
          result = FAILED;
        } else {
          emit(ctx, { action: "source-verified", result: "passed" });
          syncCounters(ctx);
          const limitsReached = state.counters.tirionAttempts >= MAX_TIRION_ATTEMPTS_PER_SHIFT
            || state.counters.proved >= MAX_PROVED_PER_SHIFT;
          if (limitsReached) {
            await monitoringCycle(ctx, prevSonar, "limits-reached");
          } else {
            const claim = claimNextWork(queueArgs(ctx));
            if (claim.outcome === "claimed") {
              emit(ctx, { action: "work-claimed", childRunId: claim.childRunId });
              await executeClaimed(ctx, claim.item);
            } else if (claim.outcome === "recovery-required") {
              await reconcileClaimed(ctx, claim);
            } else {
              await monitoringCycle(ctx, prevSonar, "queue-exhausted");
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
    state.counters.consecutiveFailures = 0;
    state.lastSuccessfulActivityAt = ctx.services.now();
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
  const needsInit = !state.initialization.sonarVerified
    || !state.initialization.baselineScanned
    || !existsSync(queueFile);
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
    state.lastSonar = { gate: sonar.gate, coverage: sonar.coverage ?? null, at: ctx.services.now() };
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
  createShiftQueue({
    ...queueArgs(ctx),
    survivors: parsed.survivors,
  });
  persist(ctx);
  emit(ctx, { action: "initialization-completed", result: "completed" });
  return true;
}

async function runLoop(ctx) {
  const { state } = ctx;
  if (!(await ensureInitialized(ctx))) return state;
  const endMs = Date.parse(state.plannedEndAt);
  const onSignal = () => { ctx.abort = true; };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    while (state.status === "running" && !ctx.abort) {
      const nowValue = nowMs(ctx);
      if (nowValue >= endMs) break;
      if (state.nextCycleAt) {
        const due = Date.parse(state.nextCycleAt);
        if (nowValue < due) {
          await ctx.services.sleep(due - nowValue);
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
    // Final health check at the planned end (after any in-flight cycle).
    let health = "passed";
    try {
      const sonar = await ctx.services.readSonar(state.sourceSha);
      const pins = pinRevisions(ctx.root);
      if (sonar.gate !== "OK" || pins.main !== state.sourceSha || pins.head !== state.runnerRevision) health = "failed";
    } catch {
      health = "failed";
    }
    state.status = "completed";
    state.completedAt = ctx.services.now();
    state.nextCycleAt = null;
    persist(ctx);
    emit(ctx, { action: "shift-completed", result: health === "passed" ? "completed" : "completed-with-health-failure" });
  }
  return state;
}

function acquireSchedulerLock(stateDir, shiftId) {
  mkdirSync(stateDir, { recursive: true });
  return acquireRunLock(stateDir, `shift-${shiftId}-scheduler`);
}

function makeContext({ stateDir, root, state, services }) {
  return {
    stateDir,
    root,
    state,
    services: resolveServices(services),
    scratch: mkdtempSync(join(tmpdir(), "nw-shift-")),
    abort: false,
  };
}

function cleanupScratch(ctx) {
  rmSync(ctx.scratch, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Create a new shift (duplicate creation is refused) and run its
 * scheduler loop to completion, failure, or graceful interruption.
 */
export async function createAndRunShift({ stateDir, root, shiftId, durationMs, intervalMs, services } = {}) {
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
    const startedAt = resolved.now();
    const state = createShiftState({
      shiftId,
      sourceSha: pins.main,
      runnerRevision: pins.head,
      startedAt,
      plannedEndAt: new Date(Date.parse(startedAt) + durationMs).toISOString(),
      durationMs,
      intervalMs,
    });
    const ctx = makeContext({ stateDir, root, state, services });
    try {
      persist(ctx);
      emit(ctx, { action: "shift-started", result: "started" });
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
        emit(ctx, { action: "shift-resumed", result: `already-${state.status}` });
        return { outcome: `already-${state.status}`, state };
      }
      const downtimeMs = Math.max(0, nowMs(ctx) - Date.parse(state.lastActivityAt));
      state.counters.interruptions += 1;
      state.counters.recoveries += 1;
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
