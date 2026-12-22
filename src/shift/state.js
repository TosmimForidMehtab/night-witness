import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { assertSafeShiftId, shiftDir } from "./queue.js";

/**
 * Persistent shift state (Milestone E2): `.state/shifts/<shiftId>/shift.json`
 * plus the append-only `events.jsonl` execution history. Atomic
 * tmp+rename writes, validated before every persistence operation;
 * corrupt/incompatible/mismatched state is always an explicit error —
 * progress is never silently reset.
 */

export const SHIFT_SCHEMA_VERSION = 1;
export const SHIFT_STATUSES = new Set(["running", "completed", "completed-degraded", "failed"]);
export const MAX_PROVED_PER_SHIFT = 3;
export const MAX_TIRION_ATTEMPTS_PER_SHIFT = 6;
export const MAX_OMEGA_REQUESTS_PER_SHIFT = 12;
export const EXECUTION_MODES = new Set(["paid", "monitoring-only"]);
export const PROVIDER_STATUSES = new Set(["available", "degraded", "unavailable"]);
export const PROVIDER_REASON_CODES = new Set([
  "local_budget_exhausted",
  "proved_limit_reached",
  "monetary_budget_exhausted",
  "monetary_budget_unavailable",
  "provider_rate_limited",
  "provider_timeout",
  "temporary_network_failure",
  "temporary_server_error",
  "authentication_failed",
  "provider_quota_exhausted",
  "unknown_provider_failure",
]);

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

export function shiftStatePath(stateDir, shiftId) {
  return join(shiftDir(stateDir, shiftId), "shift.json");
}

export function shiftEventsPath(stateDir, shiftId) {
  return join(shiftDir(stateDir, shiftId), "events.jsonl");
}

function isValidTimestamp(value) {
  return typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value));
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0;
}

/** Create the initial persisted state for a new shift. */
export function createShiftState({ shiftId, sourceSha, runnerRevision, startedAt, plannedEndAt, durationMs, intervalMs, maxOmegaRequests = MAX_OMEGA_REQUESTS_PER_SHIFT, maxCostUsd = null }) {
  assertSafeShiftId(shiftId);
  return {
    schemaVersion: SHIFT_SCHEMA_VERSION,
    shiftId,
    sourceSha,
    runnerRevision,
    startedAt,
    plannedEndAt,
    completedAt: null,
    durationMs,
    intervalMs,
    nextCycleAt: null,
    currentCycle: 0,
    activeChildRunId: null,
    status: "running",
    initialization: {
      sourceVerified: true,
      sonarVerified: false,
      snapshotPrepared: false,
      baselineScanned: false,
      queueInitialized: false,
    },
    baselinePasses: null,
    runnerPid: process.pid,
    finalHealth: null,
    limits: {
      maxOmegaRequests,
      maxCostUsd,
    },
    executionMode: "paid",
    provider: {
      status: "available",
      reasonCode: null,
      updatedAt: null,
    },
    usage: {
      promptTokens: null,
      completionTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      costUsd: null,
      reportedRequests: 0,
    },
    counters: {
      cyclesCompleted: 0,
      successfulCycles: 0,
      failedCycles: 0,
      proved: 0,
      held: 0,
      tirionAttempts: 0,
      omegaRequests: 0,
      providerRetries: 0,
      recoveries: 0,
      interruptions: 0,
      consecutiveFailures: 0,
    },
    countedChildRunIds: [],
    lastSonar: null,
    lastError: null,
    lastActivityAt: startedAt,
    lastSuccessfulActivityAt: null,
  };
}

/**
 * Fill E3 fields on pre-E3 persisted state. Defaults are applied only
 * when a field is absent; present-but-invalid values are rejected by
 * validateShiftState below. Loading/validating an older terminal
 * shift therefore works without rewriting its file.
 */
function normalizeShiftState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return state;
  state.limits ??= {};
  if (state.limits && typeof state.limits === "object" && !Array.isArray(state.limits)) {
    state.limits.maxOmegaRequests ??= MAX_OMEGA_REQUESTS_PER_SHIFT;
    state.limits.maxCostUsd ??= null;
  }
  state.executionMode ??= "paid";
  state.provider ??= { status: "available", reasonCode: null, updatedAt: null };
  state.usage ??= {
    promptTokens: null, completionTokens: null, reasoningTokens: null,
    totalTokens: null, costUsd: null, reportedRequests: 0,
  };
  if (state.counters && typeof state.counters === "object" && !Array.isArray(state.counters)) {
    state.counters.omegaRequests ??= 0;
    state.counters.providerRetries ??= 0;
  }
  return state;
}

export function validateShiftState(state, shiftId, file) {
  const corrupt = (detail) => new Error(`Corrupt shift state at ${file}: ${detail}.`);
  if (!state || typeof state !== "object" || Array.isArray(state)) throw corrupt("not an object");
  normalizeShiftState(state);
  if (state.schemaVersion !== SHIFT_SCHEMA_VERSION) {
    throw new Error(`Incompatible shift state schema version ${JSON.stringify(state.schemaVersion)} at ${file}; expected ${SHIFT_SCHEMA_VERSION}. Refusing to modify existing state.`);
  }
  if (state.shiftId !== shiftId) throw corrupt(`shiftId ${JSON.stringify(state.shiftId)} does not match ${JSON.stringify(shiftId)}`);
  if (typeof state.sourceSha !== "string" || !COMMIT_SHA_PATTERN.test(state.sourceSha)) throw corrupt("sourceSha is not a valid commit SHA");
  if (typeof state.runnerRevision !== "string" || !COMMIT_SHA_PATTERN.test(state.runnerRevision)) throw corrupt("runnerRevision is not a valid commit SHA");
  if (!isValidTimestamp(state.startedAt)) throw corrupt("missing or invalid startedAt");
  if (!isValidTimestamp(state.plannedEndAt)) throw corrupt("missing or invalid plannedEndAt");
  if (Date.parse(state.plannedEndAt) <= Date.parse(state.startedAt)) throw corrupt("plannedEndAt is not after startedAt");
  if (state.completedAt !== null && !isValidTimestamp(state.completedAt)) throw corrupt("invalid completedAt");
  if (state.completedAt !== null && Date.parse(state.completedAt) < Date.parse(state.startedAt)) throw corrupt("completedAt precedes startedAt");
  if (!Number.isInteger(state.durationMs) || state.durationMs <= 0) throw corrupt("durationMs must be a positive integer");
  if (Date.parse(state.plannedEndAt) - Date.parse(state.startedAt) !== state.durationMs) throw corrupt("durationMs does not match startedAt..plannedEndAt");
  if (!Number.isInteger(state.intervalMs) || state.intervalMs <= 0) throw corrupt("intervalMs must be a positive integer");
  if (state.nextCycleAt !== null && !isValidTimestamp(state.nextCycleAt)) throw corrupt("invalid nextCycleAt");
  if (!isNonNegativeInt(state.currentCycle)) throw corrupt("currentCycle must be a non-negative integer");
  if (state.activeChildRunId !== null && (typeof state.activeChildRunId !== "string" || state.activeChildRunId === "")) throw corrupt("invalid activeChildRunId");
  if (!SHIFT_STATUSES.has(state.status)) throw corrupt(`unknown status ${JSON.stringify(state.status)}`);
  if (state.status !== "running" && state.completedAt === null) throw corrupt("terminal shift without completedAt");
  if (state.status === "running" && state.completedAt !== null) throw corrupt("running shift carries completedAt");
  const init = state.initialization;
  if (!init || typeof init !== "object" || Array.isArray(init)) throw corrupt("missing initialization");
  for (const step of ["sourceVerified", "sonarVerified", "snapshotPrepared", "baselineScanned", "queueInitialized"]) {
    if (typeof init[step] !== "boolean") throw corrupt(`initialization.${step} must be a boolean`);
  }
  if (state.baselinePasses !== null && !isNonNegativeInt(state.baselinePasses)) throw corrupt("baselinePasses must be null or a non-negative integer");
  const counters = state.counters;
  if (!counters || typeof counters !== "object" || Array.isArray(counters)) throw corrupt("missing counters");
  for (const field of ["cyclesCompleted", "successfulCycles", "failedCycles", "proved", "held", "tirionAttempts", "omegaRequests", "providerRetries", "recoveries", "interruptions", "consecutiveFailures"]) {
    if (!isNonNegativeInt(counters[field])) throw corrupt(`counters.${field} must be a non-negative integer`);
  }
  if (!Array.isArray(state.countedChildRunIds) || state.countedChildRunIds.some((id) => typeof id !== "string")) {
    throw corrupt("countedChildRunIds must be an array of strings");
  }
  if (!state.limits || typeof state.limits !== "object" || Array.isArray(state.limits)) throw corrupt("missing limits");
  if (!Number.isInteger(state.limits.maxOmegaRequests) || state.limits.maxOmegaRequests <= 0) throw corrupt("limits.maxOmegaRequests must be a positive integer");
  if (state.limits.maxCostUsd !== null && state.limits.maxCostUsd !== undefined
    && (!Number.isFinite(state.limits.maxCostUsd) || state.limits.maxCostUsd <= 0)) throw corrupt("limits.maxCostUsd must be null or a positive finite number");
  if (!EXECUTION_MODES.has(state.executionMode)) throw corrupt(`unknown executionMode ${JSON.stringify(state.executionMode)}`);
  if (!state.provider || typeof state.provider !== "object" || Array.isArray(state.provider)) throw corrupt("missing provider");
  if (!PROVIDER_STATUSES.has(state.provider.status)) throw corrupt(`unknown provider.status ${JSON.stringify(state.provider.status)}`);
  if (state.provider.reasonCode !== null && state.provider.reasonCode !== undefined
    && !PROVIDER_REASON_CODES.has(state.provider.reasonCode)) throw corrupt(`unknown provider.reasonCode ${JSON.stringify(state.provider.reasonCode)}`);
  if (state.provider.updatedAt !== null && state.provider.updatedAt !== undefined && !isValidTimestamp(state.provider.updatedAt)) throw corrupt("invalid provider.updatedAt");
  if (!state.usage || typeof state.usage !== "object" || Array.isArray(state.usage)) throw corrupt("missing usage");
  for (const field of ["promptTokens", "completionTokens", "reasoningTokens", "totalTokens"]) {
    if (state.usage[field] !== null && state.usage[field] !== undefined
      && (!Number.isFinite(state.usage[field]) || state.usage[field] < 0)) throw corrupt(`usage.${field} must be null or a non-negative finite number`);
  }
  if (state.usage.costUsd !== null && state.usage.costUsd !== undefined
    && (!Number.isFinite(state.usage.costUsd) || state.usage.costUsd < 0)) throw corrupt("usage.costUsd must be null or a non-negative finite number");
  if (!isNonNegativeInt(state.usage.reportedRequests)) throw corrupt("usage.reportedRequests must be a non-negative integer");
  if (state.runnerPid !== null && state.runnerPid !== undefined && (!Number.isInteger(state.runnerPid) || state.runnerPid <= 0)) throw corrupt("invalid runnerPid");
  if (state.finalHealth !== null && state.finalHealth !== undefined) {
    const fh = state.finalHealth;
    if (!fh || typeof fh !== "object" || !["passed", "failed"].includes(fh.result) || !isValidTimestamp(fh.at)) throw corrupt("invalid finalHealth");
  }
  if (state.lastSonar !== null) {
    const ls = state.lastSonar;
    if (!ls || typeof ls !== "object" || typeof ls.gate !== "string" || !isValidTimestamp(ls.at)
      || (ls.coverage !== null && ls.coverage !== undefined && !Number.isFinite(ls.coverage))
      || (ls.complexity !== null && ls.complexity !== undefined && !Number.isFinite(ls.complexity))
      || (ls.uncoveredConditions !== null && ls.uncoveredConditions !== undefined && !Number.isFinite(ls.uncoveredConditions))
      || (ls.analysisId !== null && ls.analysisId !== undefined && typeof ls.analysisId !== "string")
      || (ls.findingsHash !== null && ls.findingsHash !== undefined && typeof ls.findingsHash !== "string")) {
      throw corrupt("invalid lastSonar");
    }
  }
  if (state.lastError !== null) {
    const le = state.lastError;
    if (!le || typeof le !== "object" || typeof le.code !== "string" || le.code === "" || !isValidTimestamp(le.at)) {
      throw corrupt("invalid lastError");
    }
  }
  if (!isValidTimestamp(state.lastActivityAt)) throw corrupt("missing or invalid lastActivityAt");
  if (state.lastSuccessfulActivityAt !== null && !isValidTimestamp(state.lastSuccessfulActivityAt)) throw corrupt("invalid lastSuccessfulActivityAt");
  return state;
}

/** Load and validate shift state. Read-only; never creates or resets. */
export function loadShiftState({ stateDir, shiftId } = {}) {
  assertSafeShiftId(shiftId);
  const file = shiftStatePath(stateDir, shiftId);
  if (!existsSync(file)) {
    throw new Error(`No shift state found for shift "${shiftId}" at ${file}; create it with the shift command first. Nothing was reset.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Corrupt shift state at ${file}: ${error.message}. Refusing to modify existing state.`);
  }
  return validateShiftState(parsed, shiftId, file);
}

/** Validate-then-atomically-persist shift state (tmp + rename). */
export function persistShiftState(stateDir, state) {
  const dir = shiftDir(stateDir, state.shiftId);
  mkdirSync(dir, { recursive: true });
  const file = shiftStatePath(stateDir, state.shiftId);
  validateShiftState(state, state.shiftId, file);
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(tmp, file);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/**
 * Inspect an existing event log before appending. Every complete
 * record must be valid JSON with the next contiguous sequence number;
 * corruption in any complete/earlier record is an explicit error and
 * is never discarded. Only an unterminated, unparseable final segment
 * (a crash-torn trailing append) may be truncated back to the last
 * complete record; a parseable final record that merely lacks its
 * newline is preserved and terminated instead. A parseable trailing
 * record is never treated as torn: a shape or sequence mismatch is
 * corruption and is rejected with the original file preserved. Only
 * genuinely incomplete, unparseable trailing JSON may be truncated
 * (and only when allowIncompleteTrailing is set, i.e. when appending).
 */
function inspectShiftEventLog(content, file, { allowIncompleteTrailing = true } = {}) {
  const corrupt = (detail) => new Error(`Corrupt shift event log at ${file}: ${detail}. Refusing to append; existing records were preserved.`);
  if (content === "") return { seq: 1, truncateToBytes: null, terminateWithNewline: false };
  const terminated = content.endsWith("\n");
  const segments = content.split("\n");
  const trailing = terminated ? null : segments.pop();
  let seq = 1;
  const validateRecord = (raw, lineNumber, label) => {
    if (!raw.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw corrupt(`${label} at line ${lineNumber} is not valid JSON`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw corrupt(`${label} at line ${lineNumber} is not an event object`);
    }
    if (parsed.seq !== seq) {
      throw corrupt(`${label} at line ${lineNumber} has seq ${JSON.stringify(parsed.seq)}, expected ${seq}`);
    }
    seq += 1;
  };
  segments.forEach((line, index) => validateRecord(line, index + 1, "invalid complete record"));
  if (trailing === null) return { seq, truncateToBytes: null, terminateWithNewline: false };
  const prefix = content.slice(0, content.length - trailing.length);
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  if (!trailing.trim()) return { seq, truncateToBytes: prefixBytes, terminateWithNewline: false };
  let parsed;
  try {
    parsed = JSON.parse(trailing);
  } catch {
    if (!allowIncompleteTrailing) {
      throw corrupt(`incomplete trailing record at line ${segments.length + 1} is not valid JSON`);
    }
    return { seq, truncateToBytes: prefixBytes, terminateWithNewline: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw corrupt(`invalid trailing record at line ${segments.length + 1} is not an event object`);
  }
  if (parsed.seq !== seq) {
    throw corrupt(`invalid trailing record at line ${segments.length + 1} has seq ${JSON.stringify(parsed.seq)}, expected ${seq}`);
  }
  return { seq: seq + 1, truncateToBytes: null, terminateWithNewline: true };
}

/**
 * Validate the complete shift event history without modifying it.
 * Unlike append-time inspection, an incomplete trailing record is
 * reported rather than truncated. Returns { seq, records } where seq
 * is the next sequence number.
 */
export function validateShiftEventLog(stateDir, shiftId) {
  assertSafeShiftId(shiftId);
  const file = shiftEventsPath(stateDir, shiftId);
  if (!existsSync(file)) return { seq: 1, records: 0 };
  const inspection = inspectShiftEventLog(readFileSync(file, "utf8"), file, { allowIncompleteTrailing: false });
  return { seq: inspection.seq, records: inspection.seq - 1 };
}

/**
 * Append one structured event to the shift's append-only history.
 * Fields are caller-controlled safe values only (no secrets, prompts,
 * or model responses belong here); `ts` comes from the caller's clock.
 * An incomplete trailing record left by a torn append is reconciled
 * first (see inspectShiftEventLog); complete records are preserved
 * byte-for-byte. Returns the appended entry (with its sequence number).
 */
export function appendShiftEvent(stateDir, state, fields, ts) {
  const dir = shiftDir(stateDir, state.shiftId);
  mkdirSync(dir, { recursive: true });
  const file = shiftEventsPath(stateDir, state.shiftId);
  let inspection = { seq: 1, truncateToBytes: null, terminateWithNewline: false };
  if (existsSync(file)) {
    inspection = inspectShiftEventLog(readFileSync(file, "utf8"), file);
    if (inspection.truncateToBytes !== null) truncateSync(file, inspection.truncateToBytes);
  }
  const entry = {
    seq: inspection.seq,
    ts,
    elapsedMs: Math.max(0, Date.parse(ts) - Date.parse(state.startedAt)),
    shiftId: state.shiftId,
    cycle: fields.cycle ?? state.currentCycle,
    ...(fields.childRunId ? { childRunId: fields.childRunId } : {}),
    action: fields.action,
    ...(fields.result !== undefined ? { result: fields.result } : {}),
    ...(fields.nextCycleAt !== undefined ? { nextCycleAt: fields.nextCycleAt } : {}),
    ...(fields.detail !== undefined ? { detail: fields.detail } : {}),
  };
  appendFileSync(file, `${inspection.terminateWithNewline ? "\n" : ""}${JSON.stringify(entry)}\n`);
  return entry;
}

/** Read the full event history (oldest first); [] when none exists yet. */
export function readShiftEvents(stateDir, shiftId) {
  assertSafeShiftId(shiftId);
  const file = shiftEventsPath(stateDir, shiftId);
  if (!existsSync(file)) return [];
  const events = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* torn trailing line tolerated */ }
  }
  return events;
}

/** Human-readable status lines for `shift-status` (read-only). */
export function formatShiftStatus(state, queueCounts, nowMs) {
  const startedMs = Date.parse(state.startedAt);
  // Terminal shifts freeze elapsed/remaining at completedAt, never the
  // later wall clock.
  const effectiveNowMs = state.completedAt ? Date.parse(state.completedAt) : nowMs;
  const elapsedMs = Math.max(0, effectiveNowMs - startedMs);
  const remainingMs = state.completedAt ? 0 : Math.max(0, Date.parse(state.plannedEndAt) - nowMs);
  const fmtMs = (ms) => {
    const totalMinutes = Math.floor(ms / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
  };
  const limits = state.limits ?? {};
  const maxOmegaRequests = limits.maxOmegaRequests ?? MAX_OMEGA_REQUESTS_PER_SHIFT;
  const omegaRequests = state.counters.omegaRequests ?? 0;
  const provider = state.provider ?? { status: "available", reasonCode: null };
  const usage = state.usage ?? {};
  const reported = (value) => (Number.isFinite(value) ? String(value) : "Unavailable");
  const currentActivity = state.status === "failed" ? "failed"
    : state.status !== "running" ? "completed"
    : state.executionMode === "monitoring-only" ? "monitoring only"
    : state.activeChildRunId ? `executing child ${state.activeChildRunId}`
    : "waiting for next cycle";
  const lines = [
    `shift: ${state.shiftId}`,
    `status: ${state.status}`,
    `runner pid: ${state.runnerPid ?? "Unavailable"}`,
    `source: ${state.sourceSha}`,
    `runner: ${state.runnerRevision}`,
    `gate: ${state.lastSonar ? `${state.lastSonar.gate} (coverage ${state.lastSonar.coverage ?? "Unavailable"}%)` : "Unavailable"}`,
    `started: ${state.startedAt}`,
    `planned completion: ${state.plannedEndAt}`,
    `elapsed: ${fmtMs(elapsedMs)}  remaining: ${fmtMs(remainingMs)}`,
    `cycles completed: ${state.counters.cyclesCompleted}  current cycle: ${state.currentCycle}`,
    `successful cycles: ${state.counters.successfulCycles ?? 0}  failed cycles: ${state.counters.failedCycles ?? 0}`,
    `queue: proved ${state.counters.proved}  held ${state.counters.held}`
      + (queueCounts ? `  (pending ${queueCounts.pending}, in progress ${queueCounts.inProgress})` : ""),
    `worker invocations (authoring attempts): ${state.counters.tirionAttempts} of ${MAX_TIRION_ATTEMPTS_PER_SHIFT} (remaining ${Math.max(0, MAX_TIRION_ATTEMPTS_PER_SHIFT - state.counters.tirionAttempts)})`,
    `omega requests: ${omegaRequests} of ${maxOmegaRequests} (remaining ${Math.max(0, maxOmegaRequests - omegaRequests)})`,
    `provider retries: ${state.counters.providerRetries ?? 0}`,
    `execution mode: ${state.executionMode ?? "paid"}`,
    `provider: ${provider.status}${provider.reasonCode ? ` (${provider.reasonCode})` : ""}`,
    `reported usage: requests=${usage.reportedRequests ?? 0} promptTokens=${reported(usage.promptTokens)} completionTokens=${reported(usage.completionTokens)} totalTokens=${reported(usage.totalTokens)} costUsd=${reported(usage.costUsd)}`,
    `recoveries: ${state.counters.recoveries}  interruptions: ${state.counters.interruptions}`,
    `active child: ${state.activeChildRunId ?? "none"}`,
    `current activity: ${currentActivity}`,
    `next scheduled: ${state.nextCycleAt ?? "—"}`,
    `last activity: ${state.lastActivityAt}`,
    `last successful activity: ${state.lastSuccessfulActivityAt ?? "none"}`,
    `last failure: ${state.lastError ? `${state.lastError.code} at ${state.lastError.at}` : "none"}`,
    `final health: ${state.finalHealth ? `${state.finalHealth.result} at ${state.finalHealth.at}` : "not run"}`,
  ];
  return lines;
}
