import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireModel } from "./config.js";
import { maskKnownSecrets } from "./doctor.js";
import { cleanSuite, confirmKill, gitExecutable, isSupportedGateMutation, prepareSnapshot, replayWitness, scanSnapshot } from "./mutation/proof.js";
import { parseMutationReport } from "./mutation/parse.js";
import { rankSurvivors, selectSurvivor } from "./mutation/rank.js";
import { resumeCase, runCase } from "./omega/case.js";
import { assertSafeRunId, loadSavedCheckpoint } from "./omega/checkpoints.js";
import { obtainPersistedWitness } from "./omega/receipts.js";
import { acquireRunLock } from "./omega/run-lock.js";
import { readSonar } from "./sonar.js";
import { authorWitness } from "./tirion/witness.js";

function newFilePatch(filename, text) {
  const lines = text.trimEnd().split("\n");
  return [
    `diff --git a/${filename} b/${filename}`, "new file mode 100644", "--- /dev/null",
    `+++ b/${filename}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => "+" + line), "",
  ].join("\n");
}

async function prove({ scratch, snapshot, dir, evidence, baselinePasses, record, services, stateDir, runId }, handoff) {
  const { line, column } = evidence.survivor;
  const filename = `test/witness-${line}-${column}.test.js`;
  const candidate = join(snapshot, filename);
  if (existsSync(candidate)) return { status: "HOLD", reason: "Witness file already exists." };

  let feedback;
  for (let attempt = 1; attempt <= 2; attempt++) {
    // Durable authoring receipts (src/omega/receipts.js): intent before the
    // worker runs, validated content + completion receipt immediately after
    // authoring and BEFORE replay/clean/Stryker verification. A completed
    // attempt is reused without invoking Tirion again; an intent without a
    // confirmed result HOLDs for reconciliation instead of repeating work.
    const resolved = await obtainPersistedWitness({
      stateDir,
      runId,
      sha: evidence.sha,
      fingerprint: evidence.survivor.fingerprint,
      attempt,
      filename,
      author: async () => {
        // E2.1 hard budget hook: when the caller (shift scheduler)
        // supplies reserveAuthoringAttempt, it is invoked — and durably
        // persisted by the caller — immediately before every actual
        // Tirion invocation, including revisions. Receipt reuse never
        // reaches this callback, so reuse consumes no attempt.
        if (typeof services.reserveAuthoringAttempt === "function" && !services.reserveAuthoringAttempt()) {
          throw new Error("Shift authoring budget exhausted.");
        }
        const workspace = join(scratch, "author-" + attempt);
        mkdirSync(workspace);
        return authorWitness({ dir: workspace, filename, evidence, ...handoff, feedback, worker: services.worker });
      },
      onAuthoringStarted: () => record("authoring-started", { attempt, filename }),
      onAuthoringCompleted: ({ witnessBytes }) => record("authoring-completed", { attempt, filename, witnessBytes }),
      onAuthoringReused: () => record("authoring-reused", { attempt, filename }),
    });
    if (resolved.status === "hold") {
      record("authoring-uncertain", { attempt, filename, reason: maskKnownSecrets(resolved.reason) });
      return { status: "HOLD", reason: resolved.reason };
    }
    if (resolved.status === "failed") {
      // Confirmed failed attempt (fresh or recovered): revise on the next
      // attempt with this feedback, exactly as before receipt persistence.
      feedback = maskKnownSecrets(resolved.reason);
      record("attempt-held", { attempt, reason: feedback });
      rmSync(candidate, { force: true });
      continue;
    }
    const test = resolved.test;
    try {
      const replay = replayWitness(join(scratch, "replay-" + attempt), evidence, filename, test);
      writeFileSync(join(dir, "assertion.tap"), replay);
      record("replay", { original: "pass", altered: "ERR_ASSERTION" });
      writeFileSync(candidate, test, { flag: "wx" });
      const passes = [cleanSuite(snapshot), cleanSuite(snapshot)];
      if (passes.some(count => count !== baselinePasses + 1)) throw new Error("Expected exactly one additional passing test.");
      record("clean", { passes });
      const after = services.scanSnapshot(snapshot, join(dir, "after-" + attempt + ".json"));
      confirmKill(after, evidence.survivor);
      record("after", { counts: after.counts, fingerprint: evidence.survivor.fingerprint, status: "Killed" });
      writeFileSync(join(dir, "witness.patch"), newFilePatch(filename, test));
      return { status: "PROVED", reason: "The new assertion caught the selected mutation. Review witness.patch." };
    } catch (error) {
      feedback = maskKnownSecrets(error.message);
      record("attempt-held", { attempt, reason: feedback });
      rmSync(candidate, { force: true });
    }
  }
  return { status: "HOLD", reason: feedback };
}

/**
 * Explicit targeted-execution contract for shift work (E1.1):
 * `{ fingerprint, sourceSha, runnerRevision }` — all three required.
 * A bare targetFingerprint without pins is refused before any state,
 * network, snapshot, model, or worker activity.
 */
function parseTargetWork(overrides) {
  const legacy = overrides.targetFingerprint !== undefined;
  const targetWork = overrides.targetWork ?? null;
  if (targetWork === null) {
    if (legacy) {
      throw new Error("Targeted execution requires an explicit targetWork contract with expected source SHA and runner revision pins; targetFingerprint alone is not accepted.");
    }
    return null;
  }
  if (typeof targetWork !== "object" || Array.isArray(targetWork)) {
    throw new Error("targetWork must be an object { fingerprint, sourceSha, runnerRevision }.");
  }
  for (const field of ["fingerprint", "sourceSha", "runnerRevision"]) {
    if (typeof targetWork[field] !== "string" || targetWork[field].trim() === "") {
      throw new Error(`targetWork.${field} is required (non-empty string); targeted execution requires expected source SHA and runner revision pins.`);
    }
  }
  return { fingerprint: targetWork.fingerprint, sourceSha: targetWork.sourceSha, runnerRevision: targetWork.runnerRevision };
}

async function trial(context) {
  const { root, sha, snapshot, dir, record, runId, stateDir, services, runnerRevision } = context;
  if (context.targetWork) {
    // Revision pins are enforced before Sonar, snapshot, scan, model, or
    // worker activity: targeted work runs only at the exact revisions
    // the queue pinned when the item was claimed.
    if (sha !== context.targetWork.sourceSha) {
      return { status: "HOLD", reason: `Targeted work source revision mismatch: expected pinned ${context.targetWork.sourceSha}, local main is ${sha}; refusing to run.` };
    }
    if (runnerRevision !== context.targetWork.runnerRevision) {
      return { status: "HOLD", reason: `Targeted work runner revision mismatch: expected pinned ${context.targetWork.runnerRevision}, HEAD is ${runnerRevision}; refusing to run.` };
    }
  }
  const sonar = await services.readSonar(sha);
  record("sonar", { gate: sonar.gate, coverage: sonar.coverage, analysisId: sonar.analysisId });
  services.prepareSnapshot(root, snapshot, sha);
  const baselinePasses = cleanSuite(snapshot);
  const before = services.scanSnapshot(snapshot, join(dir, "before.json"));
  record("baseline", { passes: baselinePasses, counts: before.counts });
  const eligible = before.survivors.filter(item => item.file === "src/gate.js");
  const targetWork = context.targetWork ?? null;
  let survivor;
  if (targetWork !== null) {
    // Targeted selection (E1 shift queue): match against the COMPLETE
    // parsed mutations across the whole report — exactly one match,
    // Survived, allowlisted, and replay-supported. Missing, changed,
    // duplicate/contradictory, or unsupported targets refuse closed
    // before any model or worker call; never fall back.
    const shown = targetWork.fingerprint.replace(/\s+/g, " ").slice(0, 200);
    const matches = (before.mutations ?? []).filter(item => item.fingerprint === targetWork.fingerprint);
    if (matches.length !== 1) {
      return {
        status: "HOLD",
        reason: matches.length === 0
          ? `Requested mutation ${shown} was not found in the fresh mutation report at the pinned source; refusing to substitute another mutation.`
          : `Requested mutation ${shown} matched ${matches.length} mutations in the fresh report (duplicate or contradictory fingerprint); refusing to substitute another mutation.`,
      };
    }
    if (!isSupportedGateMutation(matches[0])) {
      return { status: "HOLD", reason: `Requested mutation ${shown} is not a supported eligible survivor (status ${matches[0].status}, file ${matches[0].file}); refusing to substitute another mutation.` };
    }
    // Validate the range against the actual pinned snapshot line before
    // any model or worker call: bounds and exact original substring.
    const pinnedSource = readFileSync(join(snapshot, matches[0].file), "utf8");
    if (!isSupportedGateMutation(matches[0], pinnedSource)) {
      return { status: "HOLD", reason: `Requested mutation ${shown} range does not match the pinned source content; refusing to substitute another mutation.` };
    }
    survivor = matches[0];
  } else {
    survivor = selectSurvivor(rankSurvivors(eligible));
  }
  if (!survivor) return { status: "HOLD", reason: "No surviving mutation in src/gate.js." };
  record("selected", { fingerprint: survivor.fingerprint, original: survivor.original, replacement: survivor.replacement });
  const evidence = {
    sha, sonar, survivor,
    source: readFileSync(join(snapshot, survivor.file), "utf8"),
    tests: readFileSync(join(snapshot, "test/gate.test.js"), "utf8"),
  };
  writeFileSync(join(dir, "evidence.json"), JSON.stringify(evidence, null, 2));
  // Recovery state for resumeOnce(): everything needed to reconstruct this
  // run from the pinned source commit without repeating completed work.
  writeFileSync(join(dir, "recovery.json"), JSON.stringify({
    version: 1,
    runId,
    sha,
    runnerRevision,
    baselinePasses,
    fingerprint: survivor.fingerprint,
  }, null, 2) + "\n");
  const run = await runCase({
    model: services.model, providerRegistry: services.providerRegistry, evidence, stateDir, runId,
    generate: handoff => prove({ ...context, evidence, baselinePasses }, handoff),
    onEvent(event) {
      if (event.kind === "workflow.checkpointed") {
        record("omega", { step: event.checkpoint.superstep, next: event.checkpoint.nextNodeIds });
      }
    },
  });
  if (run.result.status !== "succeeded") throw new Error("Omega workflow failed.");
  writeFileSync(join(dir, "handoff.json"), JSON.stringify({ claim: run.claim, verdict: run.verdictText }, null, 2));
  return run.decision;
}

async function runOnceLocked(runId, root = process.cwd(), overrides = {}) {
  assertSafeRunId(runId);
  const targetWork = parseTargetWork(overrides);
  const services = { readSonar, prepareSnapshot, scanSnapshot, ...overrides };
  services.model ??= requireModel();
  const git = (...args) => execFileSync(gitExecutable(), args, { cwd: root, encoding: "utf8" }).trim();
  const sha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
  if (git("status", "--porcelain")) throw new Error("Commit or set aside local changes before running.");
  const stateDir = join(root, ".state");
  const dir = join(stateDir, runId);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(dir);
  const scratch = mkdtempSync(join(tmpdir(), "night-witness-"));
  const snapshot = join(scratch, "snapshot");
  function record(action, fields) {
    const entry = { ts: new Date().toISOString(), runId, sha, action, ...fields };
    appendFileSync(join(dir, "events.jsonl"), JSON.stringify(entry) + "\n");
    console.log(action, JSON.stringify(fields));
  }
  try {
    const runnerRevision = git("rev-parse", "HEAD");
    record("start", { sha, runner: runnerRevision, pid: process.pid });
    const decision = await trial({ root, sha, snapshot, dir, record, scratch, runId, stateDir, services, runnerRevision, targetWork });
    record("decision", decision);
    return decision.status === "PROVED" ? 0 : 1;
  } catch (error) {
    record("decision", { status: "HOLD", reason: maskKnownSecrets(error.message) });
    return 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

function loadRecoveryState(dir, runId) {
  const file = join(dir, "recovery.json");
  if (!existsSync(file)) {
    throw new Error(`Missing recovery state for run "${runId}" (${file} not found); nothing to resume.`);
  }
  let recovery;
  try {
    recovery = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Corrupt recovery state for run "${runId}": ${error.message}`);
  }
  const invalid = (detail) => new Error(`Corrupt recovery state for run "${runId}": ${detail}.`);
  if (!recovery || typeof recovery !== "object" || Array.isArray(recovery)) throw invalid("not an object");
  if (recovery.version !== 1) throw invalid(`unsupported version ${JSON.stringify(recovery.version)}`);
  if (recovery.runId !== runId) throw new Error(`Recovery state runId mismatch: expected "${runId}", found ${JSON.stringify(recovery.runId)}.`);
  if (typeof recovery.sha !== "string" || recovery.sha.trim() === "") throw invalid("missing sha");
  if (typeof recovery.runnerRevision !== "string" || recovery.runnerRevision.trim() === "") throw invalid("missing runnerRevision");
  if (!Number.isInteger(recovery.baselinePasses) || recovery.baselinePasses < 0) throw invalid("baselinePasses must be a non-negative integer");
  if (typeof recovery.fingerprint !== "string" || recovery.fingerprint.trim() === "") throw invalid("missing fingerprint");
  return recovery;
}

function loadRunEvidence(dir, recovery) {
  const file = join(dir, "evidence.json");
  if (!existsSync(file)) throw new Error(`Missing evidence for run "${recovery.runId}" (${file} not found).`);
  let evidence;
  try {
    evidence = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Corrupt evidence for run "${recovery.runId}": ${error.message}`);
  }
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    throw new Error(`Corrupt evidence for run "${recovery.runId}": not an object.`);
  }
  if (evidence.sha !== recovery.sha) {
    throw new Error(`Evidence sha mismatch for run "${recovery.runId}": recovery pins ${recovery.sha}, evidence has ${JSON.stringify(evidence.sha)}.`);
  }
  if (evidence.survivor?.fingerprint !== recovery.fingerprint) {
    throw new Error(`Evidence fingerprint mismatch for run "${recovery.runId}": recovery pins ${recovery.fingerprint}, evidence has ${JSON.stringify(evidence.survivor?.fingerprint)}.`);
  }
  return evidence;
}

function lastDecisionEvent(dir) {
  const file = join(dir, "events.jsonl");
  if (!existsSync(file)) return null;
  let decision = null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.action === "decision" && typeof entry.status === "string") decision = entry;
    } catch {
      // Tolerate a torn trailing line; earlier history stays authoritative.
    }
  }
  return decision;
}

/**
 * The one baseline validation used for BOTH persisted and regenerated
 * reports: matching snapshot source, complete results, and exactly one
 * mutation matching the selected fingerprint with status Survived.
 * Duplicate fingerprints with contradictory statuses, a Killed/missing
 * selected mutation, or incomplete evidence are all rejected here.
 */
function validateBaselineReport({ raw, snapshotSource, evidence, runId, label }) {
  const fail = (detail) => {
    throw new Error(`${label} baseline for run "${runId}" is contradictory: ${detail}; refusing to resume.`);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("report is not an object");
  if (raw.files?.["src/gate.js"]?.source !== snapshotSource) fail("report source does not match the snapshot source");
  const parsed = parseMutationReport(raw);
  if (!parsed.counts.total || parsed.holds.length || parsed.counts.Pending) fail("incomplete mutation report");
  const matches = parsed.mutations.filter((m) => m.fingerprint === evidence.survivor.fingerprint);
  if (matches.length !== 1) fail(`selected mutation found ${matches.length} time(s), expected exactly once`);
  if (matches[0].status !== "Survived") fail(`selected mutation status is ${matches[0].status}, expected Survived`);
  return parsed;
}

/**
 * Preserve an invalid persisted baseline report byte-for-byte under a
 * unique archive filename in the same private run directory, and record
 * the rejection. Never overwrites a previously archived report. Throws
 * (rejecting recovery) when preservation itself fails.
 */
function archiveInvalidBaseline({ dir, beforePath, error, record }) {
  let archived;
  try {
    const bytes = readFileSync(beforePath);
    for (let attempt = 0; attempt < 100 && archived === undefined; attempt++) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const name = `before.invalid-${stamp}-${process.pid}-${randomUUID()}.json`;
      if (existsSync(join(dir, name))) continue;
      writeFileSync(join(dir, name), bytes, { flag: "wx" });
      archived = name;
    }
    if (archived === undefined) throw new Error("could not allocate a unique archive filename");
  } catch (archiveError) {
    throw new Error(`Could not preserve invalid baseline report for inspection: ${archiveError.message}`);
  }
  record("baseline-rejected", { reason: maskKnownSecrets(error.message), archive: archived });
  return archived;
}

function loadOrRerunBaseline({ snapshot, dir, recovery, evidence, record, services }) {
  const beforePath = join(dir, "before.json");
  const snapshotSource = readFileSync(join(snapshot, "src/gate.js"), "utf8");
  if (existsSync(beforePath)) {
    try {
      const raw = JSON.parse(readFileSync(beforePath, "utf8"));
      const parsed = validateBaselineReport({ raw, snapshotSource, evidence, runId: recovery.runId, label: "Persisted" });
      record("baseline-reused", { passes: recovery.baselinePasses, counts: parsed.counts });
      return recovery.baselinePasses;
    } catch (error) {
      // Invalid persisted baseline evidence: preserve the rejected
      // report for inspection, then regenerate from the pinned snapshot
      // (never present stale data). The regenerated report is held to
      // exactly the same validation. Preservation failure rejects
      // safely before any regeneration overwrites the evidence.
      archiveInvalidBaseline({ dir, beforePath, error, record });
    }
  }
  const passes = cleanSuite(snapshot);
  if (passes !== recovery.baselinePasses) {
    throw new Error(`Baseline test count changed for run "${recovery.runId}": recovery recorded ${recovery.baselinePasses}, snapshot now passes ${passes}.`);
  }
  services.scanSnapshot(snapshot, beforePath);
  let raw;
  try {
    raw = JSON.parse(readFileSync(beforePath, "utf8"));
  } catch (error) {
    throw new Error(`Regenerated baseline for run "${recovery.runId}" is contradictory: report unreadable (${error.message}); refusing to resume.`);
  }
  const parsed = validateBaselineReport({ raw, snapshotSource, evidence, runId: recovery.runId, label: "Regenerated" });
  record("baseline", { passes, counts: parsed.counts });
  return passes;
}

/** First recorded baseline pass count from events.jsonl (saved evidence). */
function savedBaselinePasses(dir) {
  const file = join(dir, "events.jsonl");
  if (!existsSync(file)) return null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.action === "baseline" && Number.isInteger(entry.passes)) return entry.passes;
    } catch {
      // Tolerate torn lines; the first intact baseline record wins.
    }
  }
  return null;
}

function atomicWriteText(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/**
 * Persist handoff.json in the original runOnce format ({claim, verdict})
 * when missing or mismatched; leave an existing valid artifact untouched.
 */
function writeHandoffIfNeeded(dir, claim, verdictText) {
  const file = join(dir, "handoff.json");
  if (existsSync(file)) {
    try {
      const existing = JSON.parse(readFileSync(file, "utf8"));
      if (existing?.claim === claim && existing?.verdict === verdictText) return false;
    } catch {
      // Corrupt existing handoff: replace it atomically below.
    }
  }
  atomicWriteText(file, JSON.stringify({ claim, verdict: verdictText }, null, 2));
  return true;
}

/**
 * Resume an interrupted `once` run from its persisted state:
 * recovery.json + evidence.json + Omega checkpoint + witness receipts
 * under `.state/<runId>/`. Reconstructs a fresh snapshot from the pinned
 * source commit, reuses valid baseline evidence and completed authoring
 * receipts, and resumes the Omega workflow from its checkpoint without
 * repeating completed Scout/Examiner/Tirion work. History in
 * events.jsonl is only ever appended. Returns a process-style exit code
 * (0 PROVED, 1 HOLD/rejected), mirroring runOnce.
 */
async function resumeOnceLocked(runId, root = process.cwd(), overrides = {}) {
  assertSafeRunId(runId);
  const services = { readSonar, prepareSnapshot, scanSnapshot, ...overrides };
  services.model ??= requireModel();
  const stateDir = join(root, ".state");
  const dir = join(stateDir, runId);
  if (!existsSync(dir)) {
    throw new Error(`No run state found for "${runId}" under .state/; nothing to resume.`);
  }
  const git = (...args) => execFileSync(gitExecutable(), args, { cwd: root, encoding: "utf8" }).trim();
  let recordedSha = "unknown";
  let priorDecision = null;
  let workflowDecision = null;
  function record(action, fields) {
    const entry = { ts: new Date().toISOString(), runId, sha: recordedSha, action, ...fields };
    appendFileSync(join(dir, "events.jsonl"), JSON.stringify(entry) + "\n");
    console.log(action, JSON.stringify(fields));
  }
  const onEvent = (event) => {
    if (event.kind === "workflow.checkpointed") {
      record("omega", { step: event.checkpoint.superstep, next: event.checkpoint.nextNodeIds });
    }
  };
  try {
    priorDecision = lastDecisionEvent(dir);
    const recovery = loadRecoveryState(dir, runId);
    recordedSha = recovery.sha;
    const evidence = loadRunEvidence(dir, recovery);
    // Cross-check the persisted baseline count against independent saved
    // baseline evidence (the original baseline event) BEFORE any model,
    // worker, snapshot-scan, or verification work.
    const savedPasses = savedBaselinePasses(dir);
    if (savedPasses === null) {
      throw new Error(`Missing saved baseline evidence for run "${runId}" (no baseline event in events.jsonl); refusing to resume.`);
    }
    if (savedPasses !== recovery.baselinePasses) {
      throw new Error(`Baseline pass count mismatch for run "${runId}": recovery recorded ${recovery.baselinePasses}, saved baseline evidence shows ${savedPasses}; refusing to resume.`);
    }
    const currentMain = git("rev-parse", "--verify", "refs/heads/main^{commit}");
    if (currentMain !== recovery.sha) {
      throw new Error(`Source revision changed since run "${runId}" (was ${recovery.sha}, main is ${currentMain}); refusing to resume.`);
    }
    const currentRunner = git("rev-parse", "HEAD");
    if (currentRunner !== recovery.runnerRevision) {
      throw new Error(`Runner revision changed since run "${runId}" (was ${recovery.runnerRevision}, HEAD is ${currentRunner}); refusing to resume.`);
    }
    if (git("status", "--porcelain")) throw new Error("Commit or set aside local changes before resuming.");
    record("resume-started", { runnerRevision: recovery.runnerRevision });

    const saved = loadSavedCheckpoint(stateDir, runId);
    record("checkpoint-restored", { phase: saved.checkpoint?.phase, originalWorkflowRunId: saved.originalWorkflowRunId });

    if (saved.checkpoint?.phase === "finished") {
      // Completed run: resumeCase validates and returns the original
      // decision with no model, worker, or scan calls and no new artifacts.
      const run = await resumeCase({
        model: services.model,
        providerRegistry: services.providerRegistry,
        evidence,
        stateDir,
        runId,
        generate: async () => { throw new Error("generate must not run when resuming a finished checkpoint."); },
        onEvent,
      });
      workflowDecision = run.decision;
      writeHandoffIfNeeded(dir, run.claim, run.verdictText);
      if (!priorDecision) record("decision", run.decision);
      record("resume-completed", { status: run.decision.status, reused: true });
      return run.decision.status === "PROVED" ? 0 : 1;
    }

    const scratch = mkdtempSync(join(tmpdir(), "night-witness-resume-"));
    try {
      const snapshot = join(scratch, "snapshot");
      services.prepareSnapshot(root, snapshot, recovery.sha);
      const baselinePasses = loadOrRerunBaseline({ snapshot, dir, recovery, evidence, record, services });
      record("evidence-reused", { fingerprint: evidence.survivor.fingerprint });
      const run = await resumeCase({
        model: services.model,
        providerRegistry: services.providerRegistry,
        evidence,
        stateDir,
        runId,
        generate: handoff => prove({ root, sha: recovery.sha, snapshot, dir, evidence, baselinePasses, record, scratch, runId, stateDir, services, runnerRevision: recovery.runnerRevision }, handoff),
        onEvent,
      });
      if (run.result.status !== "succeeded") throw new Error("Omega workflow failed.");
      workflowDecision = run.decision;
      writeHandoffIfNeeded(dir, run.claim, run.verdictText);
      record("decision", run.decision);
      record("resume-completed", { status: run.decision.status });
      return run.decision.status === "PROVED" ? 0 : 1;
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  } catch (error) {
    // Distinguish retryable recovery rejections from genuine workflow
    // decisions: a failure before the workflow produces a decision (or
    // any failure when a terminal decision already exists) is recorded
    // as resume-rejected, preserving exactly one authoritative decision
    // for a later successful resume to record.
    if (priorDecision) {
      record("resume-rejected", { reason: maskKnownSecrets(error.message) });
      return 1;
    }
    if (!workflowDecision) {
      record("resume-rejected", { reason: maskKnownSecrets(error.message) });
      return 1;
    }
    record("decision", workflowDecision);
    return workflowDecision.status === "PROVED" ? 0 : 1;
  }
}

/**
 * Exclusive per-run locking (D.4): only one active runner may operate on a
 * given runId. The lock is acquired before any workflow operation or
 * evidence modification (runOnce's existing run-directory refusal is
 * preserved inside runOnceLocked) and released in a finally block. A
 * contended run rejects with LockError before any model/worker/scan call.
 *
 * `overrides.targetWork` (E1.1) optionally requests one specific
 * eligible mutation by full fingerprint, pinned to expected source
 * SHA and runner revision; standalone behavior is unchanged when it
 * is not supplied.
 */
export async function runOnce(runId, root = process.cwd(), overrides = {}) {
  const stateDir = join(root, ".state");
  mkdirSync(stateDir, { recursive: true });
  const lock = acquireRunLock(stateDir, runId);
  try {
    return await runOnceLocked(runId, root, overrides);
  } finally {
    lock.release();
  }
}

export async function resumeOnce(runId, root = process.cwd(), overrides = {}) {
  assertSafeRunId(runId);
  const stateDir = join(root, ".state");
  if (!existsSync(join(stateDir, runId))) {
    throw new Error(`No run state found for "${runId}" under .state/; nothing to resume.`);
  }
  const lock = acquireRunLock(stateDir, runId);
  try {
    return await resumeOnceLocked(runId, root, overrides);
  } finally {
    lock.release();
  }
}
