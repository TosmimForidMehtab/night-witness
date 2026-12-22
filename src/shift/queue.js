import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rankSurvivors } from "../mutation/rank.js";
import { isSupportedGateMutation } from "../mutation/proof.js";
import { assertSafeRunId, loadSavedCheckpoint, validateResumeCheckpoint } from "../omega/checkpoints.js";
import { CASE_NODE_ORDER } from "../omega/case.js";
import { maskKnownSecrets } from "../doctor.js";
import { acquireRunLock } from "../omega/run-lock.js";

/**
 * Durable overnight work queue (Milestone E1).
 *
 * A shift pins one source commit and one runner revision, then works
 * through the eligible surviving mutations of that snapshot in the
 * existing deterministic ranking order — each exactly once. Work
 * identity is `<sourceSha>:<full mutation fingerprint>` (never the
 * numeric Stryker mutant id, which moves between scans). An earlier
 * independent demonstration/rehearsal run is never treated as shift
 * work: only items recorded in this shift's queue file count.
 *
 * Intended scheduler flow (the scheduler itself is a later milestone):
 *   1. createShiftQueue(...) once per shift from parsed survivors.
 *   2. claimNextWork(...) — persists the claim AND the stable child run
 *      ID before returning; the caller may start the child only after.
 *   3. outcome "claimed"            -> runOnce(childRunId, root,
 *                                      { ...services, targetWork: {
 *                                        fingerprint: item.fingerprint,
 *                                        sourceSha: queue.sourceSha,
 *                                        runnerRevision: queue.runnerRevision } })
 *      outcome "recovery-required"  -> reconcileInProgress(...):
 *        phase "no-child"            -> child never began; start it with
 *                                       the same childRunId (nothing to redo)
 *        phase "resumable"           -> resumeOnce(childRunId, ...) reuses
 *                                       receipts/checkpoints; never re-run
 *                                       runOnce or re-invoke Tirion blindly
 *        phase "finished"            -> read the child's terminal decision,
 *                                       then completeWork from it
 *        phase "incomplete"/"corrupt" -> evidence missing or invalid; not
 *                                       resumable — scheduler/human policy
 *                                       decides, E1 never deletes or resets it
 *      outcome "no-work"            -> shift exhausted (or empty); stop,
 *                                       never fabricate work
 *   4. completeWork(...) with "proved"/"held" from the child's decision.
 *      Finalized items never re-enter the queue.
 *
 * All operations run under the per-shift run lock
 * (`shift-<shiftId>` in the shared run-lock database) and persist via
 * tmp+rename atomic writes under `.state/shifts/<shiftId>/queue.json`.
 * Corrupt state, schema/source/runner mismatches are always explicit
 * errors — an existing queue is never silently reset.
 */

export const QUEUE_SCHEMA_VERSION = 1;
/** Existing allowlisted source scope (mirrors the single-case runner). */
export const SHIFT_ALLOWED_FILES = new Set(["src/gate.js"]);
export const SHIFT_ITEM_STATUSES = new Set(["pending", "in_progress", "proved", "held"]);

const FINAL_STATUSES = new Set(["proved", "held"]);

export function assertSafeShiftId(shiftId) {
  try {
    assertSafeRunId(shiftId);
  } catch {
    throw new Error(`Unsafe or invalid shift id: ${JSON.stringify(shiftId)}`);
  }
  return shiftId;
}

export function shiftDir(stateDir, shiftId) {
  return join(stateDir, "shifts", assertSafeShiftId(shiftId));
}

export function queueFilePath(stateDir, shiftId) {
  return join(shiftDir(stateDir, shiftId), "queue.json");
}

/** Stable work identity: pinned source SHA + full mutation fingerprint. */
export function workIdentityFor(sourceSha, fingerprint) {
  return `${sourceSha}:${fingerprint}`;
}

/**
 * Stable child run ID for a work item: deterministic in the shift ID and
 * work identity, so restarts/reconciliation always reuse the same child
 * run instead of creating a duplicate.
 */
export function childRunIdFor(shiftId, workId) {
  assertSafeShiftId(shiftId);
  const digest = createHash("sha256").update(workId).digest("hex").slice(0, 20);
  const childRunId = `${shiftId}-w${digest}`;
  assertSafeRunId(childRunId);
  return childRunId;
}

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

function requireCommitSha(value, label) {
  if (typeof value !== "string" || !COMMIT_SHA_PATTERN.test(value)) {
    throw new Error(`Shift queue requires a valid 40-character commit SHA for ${label}, got ${JSON.stringify(value)}.`);
  }
  return value;
}

function isValidTimestamp(value) {
  return typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value));
}

/**
 * Allowlisted outcome reason codes and their safe descriptions. Only
 * these structured values are ever persisted for queue outcomes —
 * arbitrary provider/model error text (which may embed credentials in
 * any format: Basic/Bearer authorization, JSON fields, prefixed env
 * assignments, quoted multiword values) is classified on a
 * secret-masked copy and never stored.
 */
export const OUTCOME_REASON_DESCRIPTIONS = {
  mutation_killed: "The witness test killed the selected mutation.",
  examiner_hold: "The examiner held the case.",
  worker_failed: "The worker failed to author a valid witness test.",
  authoring_uncertain: "Authoring outcome is uncertain and requires reconciliation.",
  verification_failed: "Independent verification did not confirm the outcome.",
  gate_failed: "A required gate or evidence check failed.",
  recovery_required: "Recovery evidence is incomplete or corrupt; held for human review.",
  manual_hold: "Held for human review.",
  other: "Recorded outcome; see the private run evidence.",
};

export function reasonCodeFor(reason) {
  const t = String(reason ?? "").toLowerCase();
  if (t.includes("kill") || t.includes("caught the selected")) return "mutation_killed";
  if (t.includes("uncertain")) return "authoring_uncertain";
  if (t.includes("recover")) return "recovery_required";
  if (t.includes("examiner")) return "examiner_hold";
  if (t.includes("worker")) return "worker_failed";
  if (t.includes("verif") || t.includes("replay") || t.includes("clean suite") || t.includes("assertion")) return "verification_failed";
  if (t.includes("gate") || t.includes("sonar") || t.includes("evidence") || t.includes("mismatch") || t.includes("source revision")) return "gate_failed";
  if (t.includes("hold") || t.includes("held")) return "manual_hold";
  return "other";
}

function sanitizeReason(reason) {
  if (typeof reason !== "string" || reason.trim() === "") return null;
  return OUTCOME_REASON_DESCRIPTIONS[reasonCodeFor(maskKnownSecrets(reason))];
}

/**
 * Only replay-supported eligible survivors enter a shift queue — the
 * same predicate targeted execution uses (see mutation/proof.js).
 */
function eligibleSurvivors(survivors) {
  return (survivors ?? []).filter((s) => isSupportedGateMutation(s));
}

function withShiftLock(stateDir, shiftId, fn) {
  assertSafeShiftId(shiftId);
  mkdirSync(stateDir, { recursive: true });
  const lock = acquireRunLock(stateDir, `shift-${shiftId}`);
  try {
    return fn();
  } finally {
    lock.release();
  }
}

function validateQueueShape(queue, shiftId, file) {
  const corrupt = (detail) => new Error(`Corrupt shift queue at ${file}: ${detail}.`);
  if (!queue || typeof queue !== "object" || Array.isArray(queue)) throw corrupt("not an object");
  if (queue.schemaVersion !== QUEUE_SCHEMA_VERSION) {
    throw new Error(`Incompatible shift queue schema version ${JSON.stringify(queue.schemaVersion)} at ${file}; expected ${QUEUE_SCHEMA_VERSION}. Refusing to modify existing state.`);
  }
  if (queue.shiftId !== shiftId) throw corrupt(`shiftId ${JSON.stringify(queue.shiftId)} does not match ${JSON.stringify(shiftId)}`);
  if (typeof queue.sourceSha !== "string" || !COMMIT_SHA_PATTERN.test(queue.sourceSha)) throw corrupt("sourceSha is not a valid commit SHA");
  if (typeof queue.runnerRevision !== "string" || !COMMIT_SHA_PATTERN.test(queue.runnerRevision)) throw corrupt("runnerRevision is not a valid commit SHA");
  if (!isValidTimestamp(queue.createdAt)) throw corrupt("missing or invalid createdAt");
  if (!isValidTimestamp(queue.updatedAt)) throw corrupt("missing or invalid updatedAt");
  if (Date.parse(queue.updatedAt) < Date.parse(queue.createdAt)) throw corrupt("updatedAt precedes createdAt; timestamps are inconsistent");
  if (!Array.isArray(queue.items)) throw corrupt("items must be an array");
  const workIds = new Set();
  const childRunIds = new Set();
  let inProgressCount = 0;
  for (const item of queue.items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw corrupt("item is not an object");
    if (typeof item.fingerprint !== "string" || item.fingerprint === "") throw corrupt("item missing fingerprint");
    const expectedWorkId = workIdentityFor(queue.sourceSha, item.fingerprint);
    if (item.workId !== expectedWorkId) throw corrupt(`item workId ${JSON.stringify(item.workId)} does not match pinned identity ${JSON.stringify(expectedWorkId)}`);
    if (workIds.has(item.workId)) throw corrupt(`duplicate workId ${JSON.stringify(item.workId)}`);
    workIds.add(item.workId);
    if (!SHIFT_ALLOWED_FILES.has(item.file)) throw corrupt(`item file ${JSON.stringify(item.file)} is outside the allowlisted scope`);
    if (!Number.isInteger(item.line) || item.line < 1 || !Number.isInteger(item.column) || item.column < 1) throw corrupt(`item ${item.workId} has invalid line/column`);
    if (typeof item.mutator !== "string" || item.mutator === "") throw corrupt(`item ${item.workId} missing mutator`);
    if (!SHIFT_ITEM_STATUSES.has(item.status)) throw corrupt(`item ${item.workId} has unknown status ${JSON.stringify(item.status)}`);
    if (!Number.isInteger(item.attempts) || item.attempts < 0) throw corrupt(`item ${item.workId} has invalid attempts`);
    if (!isValidTimestamp(item.createdAt) || !isValidTimestamp(item.updatedAt)) throw corrupt(`item ${item.workId} has missing or invalid timestamps`);
    if (Date.parse(item.updatedAt) < Date.parse(item.createdAt)) throw corrupt(`item ${item.workId} updatedAt precedes createdAt`);
    if (Date.parse(item.createdAt) < Date.parse(queue.createdAt)) throw corrupt(`item ${item.workId} createdAt precedes queue createdAt`);
    if (Date.parse(queue.updatedAt) < Date.parse(item.updatedAt)) throw corrupt(`queue updatedAt precedes item ${item.workId} updatedAt; timestamps are inconsistent`);
    if (item.status === "pending") {
      if (item.childRunId !== null || item.claimedAt !== null || item.attempts !== 0 || (item.outcome !== null && item.outcome !== undefined)) {
        throw corrupt(`pending item ${item.workId} carries claim state (childRunId/claimedAt/attempts/outcome); pending items must be unclaimed`);
      }
      continue;
    }
    // Claimed or final items: deterministic child identity, positive
    // attempts, and a valid claim timestamp are mandatory.
    const expectedChildRunId = childRunIdFor(shiftId, item.workId);
    if (item.childRunId !== expectedChildRunId) {
      throw corrupt(`item ${item.workId} childRunId ${JSON.stringify(item.childRunId)} does not match deterministic identity ${JSON.stringify(expectedChildRunId)} (tampered or foreign claim)`);
    }
    if (childRunIds.has(item.childRunId)) throw corrupt(`duplicate childRunId ${JSON.stringify(item.childRunId)}`);
    childRunIds.add(item.childRunId);
    if (item.attempts < 1) throw corrupt(`item ${item.workId} is ${item.status} but has no claim attempt`);
    if (!isValidTimestamp(item.claimedAt)) throw corrupt(`item ${item.workId} has missing or invalid claimedAt`);
    if (Date.parse(item.claimedAt) < Date.parse(item.createdAt)) throw corrupt(`item ${item.workId} claimedAt precedes createdAt`);
    if (Date.parse(item.updatedAt) < Date.parse(item.claimedAt)) throw corrupt(`item ${item.workId} updatedAt precedes claimedAt`);
    if (item.status === "in_progress") {
      inProgressCount += 1;
      if (item.outcome !== null && item.outcome !== undefined) throw corrupt(`in-progress item ${item.workId} carries an outcome`);
    } else if (FINAL_STATUSES.has(item.status)) {
      const outcome = item.outcome;
      if (!outcome || typeof outcome !== "object" || outcome.status !== item.status) throw corrupt(`finalized item ${item.workId} missing matching outcome`);
      if (!isValidTimestamp(outcome.at)) throw corrupt(`finalized item ${item.workId} outcome has missing or invalid timestamp`);
      if (Date.parse(outcome.at) < Date.parse(item.claimedAt)) throw corrupt(`finalized item ${item.workId} outcome predates claim`);
      if (outcome.reason !== null && outcome.reason !== undefined && typeof outcome.reason !== "string") throw corrupt(`finalized item ${item.workId} outcome reason must be a string or null`);
      if (outcome.reasonCode !== undefined && !Object.hasOwn(OUTCOME_REASON_DESCRIPTIONS, outcome.reasonCode)) throw corrupt(`finalized item ${item.workId} outcome has non-allowlisted reasonCode ${JSON.stringify(outcome.reasonCode)}`);
    }
  }
  if (inProgressCount > 1) {
    throw corrupt(`${inProgressCount} items are in_progress; at most one item may be claimed at a time — reconcile manually before use`);
  }
  return queue;
}

function checkPins(queue, { sourceSha, runnerRevision }) {
  if (sourceSha !== undefined && queue.sourceSha !== sourceSha) {
    throw new Error(`Shift queue source revision mismatch for shift "${queue.shiftId}": queue pins ${queue.sourceSha}, caller requires ${sourceSha}; refusing to touch existing state.`);
  }
  if (runnerRevision !== undefined && queue.runnerRevision !== runnerRevision) {
    throw new Error(`Shift queue runner revision mismatch for shift "${queue.shiftId}": queue pins ${queue.runnerRevision}, caller requires ${runnerRevision}; refusing to touch existing state.`);
  }
}

function loadQueueLocked(stateDir, shiftId, pins) {
  const file = queueFilePath(stateDir, shiftId);
  if (!existsSync(file)) {
    throw new Error(`No shift queue found for shift "${shiftId}" at ${file}; create it with createShiftQueue first. Nothing was reset.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Corrupt shift queue at ${file}: ${error.message}. Refusing to modify existing state.`);
  }
  const queue = validateQueueShape(parsed, shiftId, file);
  checkPins(queue, pins);
  return queue;
}

function persistQueue(stateDir, queue) {
  const dir = shiftDir(stateDir, queue.shiftId);
  mkdirSync(dir, { recursive: true });
  const file = queueFilePath(stateDir, queue.shiftId);
  // Validate the complete proposed state before touching the existing
  // queue file: an inconsistent state (e.g. backward clock) is rejected
  // here and the previous queue remains byte-for-byte unchanged.
  validateQueueShape(queue, queue.shiftId, file);
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(queue, null, 2)}\n`);
    renameSync(tmp, file);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

function summarize(queue) {
  const counts = { total: queue.items.length, pending: 0, inProgress: 0, proved: 0, held: 0 };
  for (const item of queue.items) {
    if (item.status === "pending") counts.pending += 1;
    else if (item.status === "in_progress") counts.inProgress += 1;
    else counts[item.status] += 1;
  }
  return counts;
}

/**
 * Classify a claimed item's child run from persisted evidence only,
 * validating identity bindings before anything is called recoverable.
 * Checkpoint structure/progression/outputs are checked with the same
 * shared validateResumeCheckpoint resumeCase uses (no model/worker
 * invocation), and baseline evidence is cross-checked against the
 * saved baseline event exactly as resumeOnce does:
 * - "no-child"    no child directory (claimed, never started)
 * - "incomplete"  child started; required files are missing
 * - "corrupt"     a present file is unparseable/mismatched, the
 *                 checkpoint fails shared validation, or baseline
 *                 evidence disagrees — never resumable
 * - "resumable"   recovery + evidence + checkpoint + baseline all
 *                 validly bound to this item and queue pins
 * - "finished"    same valid evidence with a finished checkpoint;
 *                 resumeOnce reconciles/records the terminal decision
 *                 (preserving recovery if the crash landed between
 *                 checkpoint completion and decision recording)
 * recoveryAvailable is true only for resumable/finished.
 */
export function childProgress(stateDir, item, queue) {
  const childRunId = item?.childRunId ?? null;
  const absent = { phase: "no-child", childStarted: false, recoveryAvailable: false, finished: false };
  if (typeof childRunId !== "string" || childRunId === "") return absent;
  assertSafeRunId(childRunId);
  const dir = join(stateDir, childRunId);
  if (!existsSync(dir)) return absent;
  const readJson = (name) => {
    const file = join(dir, name);
    if (!existsSync(file)) return { state: "missing" };
    try { return { state: "ok", value: JSON.parse(readFileSync(file, "utf8")) }; }
    catch { return { state: "invalid" }; }
  };
  const recovery = readJson("recovery.json");
  const evidence = readJson("evidence.json");
  const recoveryValid = recovery.state === "ok" && recovery.value !== null && typeof recovery.value === "object" && !Array.isArray(recovery.value)
    && recovery.value.version === 1
    && recovery.value.runId === childRunId
    && recovery.value.sha === queue?.sourceSha
    && recovery.value.runnerRevision === queue?.runnerRevision
    && recovery.value.fingerprint === item.fingerprint
    && Number.isInteger(recovery.value.baselinePasses) && recovery.value.baselinePasses >= 0;
  const evidenceValid = evidence.state === "ok" && evidence.value?.sha === queue?.sourceSha
    && evidence.value?.survivor?.fingerprint === item.fingerprint;
  // Baseline evidence, consistent with resumeOnce: the first intact
  // baseline event in events.jsonl must agree with recovery.json.
  let baselineState = "missing";
  const eventsFile = join(dir, "events.jsonl");
  if (existsSync(eventsFile)) {
    for (const line of readFileSync(eventsFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.action === "baseline" && Number.isInteger(entry.passes)) {
          baselineState = recoveryValid && entry.passes === recovery.value.baselinePasses ? "ok" : "mismatch";
          break;
        }
      } catch { /* tolerate torn lines, as resume does */ }
    }
  }
  // Checkpoint via the shared resume validator (structure, phase,
  // workflow/original/run bindings, evidence binding, progression,
  // restored outputs) — classification only, nothing is invoked.
  let checkpointState = "missing";
  let checkpointPhase = null;
  if (existsSync(join(dir, "checkpoint.json"))) {
    try {
      const saved = loadSavedCheckpoint(stateDir, childRunId);
      const evidenceJson = evidence.state === "ok" ? JSON.stringify(evidence.value) : null;
      checkpointPhase = validateResumeCheckpoint(saved, evidenceJson, CASE_NODE_ORDER, childRunId).phase;
      checkpointState = "ok";
    } catch {
      checkpointState = "invalid";
    }
  }
  const presentButInvalid = [recovery, evidence].some((r) => r.state === "invalid")
    || (recovery.state === "ok" && !recoveryValid)
    || (evidence.state === "ok" && !evidenceValid)
    || checkpointState === "invalid"
    || baselineState === "mismatch";
  if (presentButInvalid) {
    return { phase: "corrupt", childStarted: true, recoveryAvailable: false, finished: false };
  }
  if (recoveryValid && evidenceValid && baselineState === "ok" && checkpointState === "ok") {
    const finished = checkpointPhase === "finished";
    return { phase: finished ? "finished" : "resumable", childStarted: true, recoveryAvailable: true, finished };
  }
  return { phase: "incomplete", childStarted: true, recoveryAvailable: false, finished: false };
}

/**
 * Create the queue for a shift, or reopen it unchanged if it already
 * exists (progress preserved; pins must match). Items are the eligible
 * survivors in existing deterministic ranking order, deduplicated by
 * fingerprint. Returns { queue, created }.
 */
export function createShiftQueue({ stateDir, shiftId, sourceSha, runnerRevision, survivors = [], now = () => new Date().toISOString() } = {}) {
  assertSafeShiftId(shiftId);
  requireCommitSha(sourceSha, "sourceSha");
  requireCommitSha(runnerRevision, "runnerRevision");
  return withShiftLock(stateDir, shiftId, () => {
    const file = queueFilePath(stateDir, shiftId);
    if (existsSync(file)) {
      const queue = loadQueueLocked(stateDir, shiftId, { sourceSha, runnerRevision });
      return { queue, created: false };
    }
    const ts = now();
    const items = rankSurvivors(eligibleSurvivors(survivors)).map((s) => ({
      workId: workIdentityFor(sourceSha, s.fingerprint),
      fingerprint: s.fingerprint,
      file: s.file,
      line: s.line ?? s.startPos.line,
      column: s.column ?? s.startPos.column,
      mutator: s.mutator,
      status: "pending",
      childRunId: null,
      attempts: 0,
      createdAt: ts,
      updatedAt: ts,
      claimedAt: null,
      outcome: null,
    }));
    const queue = {
      schemaVersion: QUEUE_SCHEMA_VERSION,
      shiftId,
      sourceSha,
      runnerRevision,
      createdAt: ts,
      updatedAt: ts,
      items,
    };
    validateQueueShape(queue, shiftId, file);
    persistQueue(stateDir, queue);
    return { queue, created: true };
  });
}

/** Load and validate an existing queue (never creates or resets one). */
export function loadShiftQueue({ stateDir, shiftId, sourceSha, runnerRevision } = {}) {
  assertSafeShiftId(shiftId);
  return withShiftLock(stateDir, shiftId, () => loadQueueLocked(stateDir, shiftId, { sourceSha, runnerRevision }));
}

/**
 * Claim the next pending item, or report recovery-required/no-work.
 * The claim (status, stable childRunId, attempt count, timestamps) is
 * persisted before this returns, so a crash after claiming can never
 * silently re-claim the same work under a different child run.
 */
export function claimNextWork({ stateDir, shiftId, sourceSha, runnerRevision, now = () => new Date().toISOString() } = {}) {
  assertSafeShiftId(shiftId);
  return withShiftLock(stateDir, shiftId, () => {
    const queue = loadQueueLocked(stateDir, shiftId, { sourceSha, runnerRevision });
    const inProgress = queue.items.find((item) => item.status === "in_progress");
    if (inProgress) {
      return {
        outcome: "recovery-required",
        item: structuredClone(inProgress),
        childRunId: inProgress.childRunId,
        ...childProgress(stateDir, inProgress, queue),
        counts: summarize(queue),
      };
    }
    const next = queue.items.find((item) => item.status === "pending");
    if (!next) {
      return {
        outcome: "no-work",
        reason: queue.items.length === 0 ? "empty" : "exhausted",
        counts: summarize(queue),
      };
    }
    const ts = now();
    next.status = "in_progress";
    next.childRunId ??= childRunIdFor(shiftId, next.workId);
    next.attempts += 1;
    next.claimedAt = ts;
    next.updatedAt = ts;
    queue.updatedAt = ts;
    persistQueue(stateDir, queue);
    return { outcome: "claimed", item: structuredClone(next), childRunId: next.childRunId, counts: summarize(queue) };
  });
}

/**
 * Reconciliation view for a scheduler restarting after an interruption:
 * every in-progress item with its persisted child progress. Read-only.
 */
export function reconcileInProgress({ stateDir, shiftId, sourceSha, runnerRevision } = {}) {
  assertSafeShiftId(shiftId);
  return withShiftLock(stateDir, shiftId, () => {
    const queue = loadQueueLocked(stateDir, shiftId, { sourceSha, runnerRevision });
    const inProgress = queue.items
      .filter((item) => item.status === "in_progress")
      .map((item) => ({ item: structuredClone(item), childRunId: item.childRunId, ...childProgress(stateDir, item, queue) }));
    return { inProgress, counts: summarize(queue) };
  });
}

/**
 * Finalize a claimed item from its child's terminal decision.
 * Only in-progress items can be finalized; proved/held items never
 * re-enter the queue automatically.
 */
export function completeWork({ stateDir, shiftId, sourceSha, runnerRevision, workId, childRunId, outcome, reason, now = () => new Date().toISOString() } = {}) {
  assertSafeShiftId(shiftId);
  if (!FINAL_STATUSES.has(outcome)) {
    throw new Error(`completeWork outcome must be "proved" or "held", got ${JSON.stringify(outcome)}.`);
  }
  if ((workId === undefined || workId === null) && (childRunId === undefined || childRunId === null)) {
    throw new Error("completeWork requires workId or childRunId.");
  }
  return withShiftLock(stateDir, shiftId, () => {
    const queue = loadQueueLocked(stateDir, shiftId, { sourceSha, runnerRevision });
    let item;
    if (workId != null && childRunId != null) {
      // Both identifiers supplied: they must resolve to the same claimed
      // item, otherwise refuse before modifying any state.
      const byWork = queue.items.find((i) => i.workId === workId);
      if (!byWork) {
        throw new Error(`Unknown work item for shift "${shiftId}": workId ${JSON.stringify(workId)} is not in this queue.`);
      }
      if (byWork.childRunId !== childRunId) {
        throw new Error(`Mismatched work identity for shift "${shiftId}": workId ${workId} is claimed by child ${JSON.stringify(byWork.childRunId)}, not ${JSON.stringify(childRunId)}; refusing to modify state.`);
      }
      item = byWork;
    } else if (workId != null) {
      item = queue.items.find((i) => i.workId === workId);
    } else {
      item = queue.items.find((i) => i.childRunId !== null && i.childRunId === childRunId);
    }
    if (!item) {
      throw new Error(`Unknown work item for shift "${shiftId}": ${JSON.stringify(workId ?? childRunId)} is not in this queue.`);
    }
    if (item.status !== "in_progress") {
      throw new Error(`Work item ${item.workId} is ${item.status}, not in_progress; refusing to change a finalized or unclaimed item.`);
    }
    const ts = now();
    item.status = outcome;
    item.outcome = { status: outcome, reasonCode: reasonCodeFor(maskKnownSecrets(String(reason ?? ""))), reason: sanitizeReason(reason), at: ts };
    item.updatedAt = ts;
    queue.updatedAt = ts;
    persistQueue(stateDir, queue);
    return structuredClone(item);
  });
}
