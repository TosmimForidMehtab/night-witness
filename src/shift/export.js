import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withRunLock } from "../omega/run-lock.js";
import {
  assertPublicSafe,
  canonicalTs,
  publishExportBundle,
  recoverInterruptedPublication,
  sanitizeEvents,
} from "../report/export.js";
import { escapeMarkdown, fmtCoverage, fmtInt, formatDurationMs, singleLine, statusCell } from "../report/presentation.js";
import { assertSafeRunId } from "../omega/checkpoints.js";
import { assertSafeShiftId } from "./queue.js";
import { buildShiftReportData } from "./report.js";
import {
  MAX_OMEGA_REQUESTS_PER_SHIFT,
  MAX_PROVED_PER_SHIFT,
  MAX_TIRION_ATTEMPTS_PER_SHIFT,
  shiftStatePath,
} from "./state.js";

/**
 * Consolidated public overnight shift evidence export (Milestone E4.2).
 *
 * Publishes `runs/<shiftId>/{morning.md,events.jsonl,summary.json}` from
 * persisted private evidence only. Verification is recomputed from the
 * original child artifacts (never from previously rendered Markdown);
 * only terminal shifts with valid essential evidence are exported, and
 * degraded/failed terminal shifts remain exportable with their
 * limitations explicit. Publication reuses the single-case bundle
 * machinery: build in a canonical staging directory, run the public
 * safety scan, then swap atomically under the scheduler lock. A failed
 * export preserves any previous bundle byte-for-byte and never
 * overwrites an unrelated or single-case bundle.
 */

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const SHIFT_ACTIONS = new Set([
  "shift-started", "shift-resumed", "shift-interrupted",
  "initialization-started", "initialization-completed",
  "sonar-checked", "source-verified",
  "cycle-started", "cycle-completed",
  "work-claimed", "child-started", "child-resumed", "child-completed",
  "work-proved", "work-held",
  "verification-started", "verification-completed",
  "queue-exhausted", "monitoring-completed",
  "execution-mode-changed", "next-cycle-scheduled",
  "shift-completed", "shift-failed",
]);
const CHILD_FIELDS_BY_ACTION = {
  start: ["sourceSha", "runnerRevision"],
  sonar: ["gate", "coverage"],
  baseline: ["passes", "counts"],
  "baseline-reused": ["passes", "counts"],
  selected: ["file", "line", "column", "mutator", "mutationId"],
  omega: ["step", "nextNodeIds"],
  "authoring-started": ["attempt", "filename"],
  "authoring-reused": ["attempt", "filename"],
  "authoring-uncertain": ["attempt", "filename", "reasonCode"],
  "attempt-held": ["attempt", "filename", "reasonCode"],
  tirion: ["attempt", "filename"],
  "authoring-completed": ["attempt", "filename", "witnessBytes"],
  replay: ["original", "altered"],
  clean: ["passes"],
  after: ["counts", "mutationId", "status"],
  decision: ["status", "reasonCode"],
  "evidence-reused": ["mutationId"],
  "resume-started": ["runnerRevision"],
  "checkpoint-restored": ["phase"],
  "resume-completed": ["status", "reused"],
  "resume-rejected": ["reasonCode"],
  "baseline-rejected": ["reasonCode", "archived"],
};
const SAFE_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function safeCode(value) {
  return typeof value === "string" && SAFE_CODE.test(value) ? value : undefined;
}

function intValue(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

function sanitizedShiftDetail(action, detail) {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return undefined;
  const out = {};
  if (action === "verification-started") {
    const provedCount = intValue(detail.provedCount);
    if (provedCount !== undefined) out.provedCount = provedCount;
  }
  if (action === "verification-completed") {
    const passes = intValue(detail.passes);
    const expected = intValue(detail.expected);
    if (passes !== undefined) out.passes = passes;
    if (expected !== undefined) out.expected = expected;
  }
  if (action === "monitoring-completed") {
    const reason = safeCode(detail.reason);
    const gate = safeCode(detail.gate);
    if (reason) out.reason = reason;
    if (gate) out.gate = gate;
    if (typeof detail.findingsHash === "string" && /^[0-9a-f]{16}$/.test(detail.findingsHash)) {
      out.findingsHash = detail.findingsHash;
    }
  }
  if (action === "execution-mode-changed") {
    if (detail.executionMode === "monitoring-only") out.executionMode = detail.executionMode;
    const providerStatus = safeCode(detail.providerStatus);
    if (providerStatus) out.providerStatus = providerStatus;
  }
  if (action === "shift-resumed") {
    const downtimeMs = intValue(detail.downtimeMs);
    if (downtimeMs !== undefined) out.downtimeMs = downtimeMs;
  }
  if (action === "sonar-checked") {
    if (Number.isFinite(detail.coverage) && detail.coverage >= 0 && detail.coverage <= 100) out.coverage = detail.coverage;
  }
  if (action === "child-resumed" || action === "work-held") {
    const phase = safeCode(detail.phase);
    if (phase) out.phase = phase;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Sanitize one persisted shift event through an explicit allowlist. */
export function sanitizeShiftEvent(entry, state, childRunIds) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const ts = canonicalTs(entry.ts);
  if (!ts || !SHIFT_ACTIONS.has(entry.action)) return null;
  const seq = intValue(entry.seq, 1);
  if (seq === undefined) return null;
  if (entry.shiftId !== state.shiftId) return null;
  const out = { ts, source: "shift", shiftId: state.shiftId, shiftSeq: seq, action: entry.action };
  const cycle = intValue(entry.cycle);
  if (cycle !== undefined) out.cycle = cycle;
  if (typeof entry.childRunId === "string" && childRunIds.has(entry.childRunId)) {
    try {
      assertSafeRunId(entry.childRunId);
      out.childRunId = entry.childRunId;
    } catch { /* omit unrecognized child references */ }
  }
  const result = safeCode(entry.result);
  if (result) out.result = result;
  const detail = sanitizedShiftDetail(entry.action, entry.detail);
  if (detail) out.detail = detail;
  return out;
}

function sanitizeChildPublicEvent(event, shiftId) {
  const out = {
    ts: event.ts,
    source: "child",
    shiftId,
    childRunId: event.runId,
    action: `child/${event.action}`,
  };
  for (const field of CHILD_FIELDS_BY_ACTION[event.action] ?? []) {
    if (event[field] !== undefined) out[field] = event[field];
  }
  return out;
}

/** Merge sanitized shift and child events chronologically with public seqs. */
export function buildPublicShiftEvents(data, stateDir) {
  const { state, rows } = data;
  const startedMs = Date.parse(state.startedAt);
  const childRunIds = new Set(rows.map((r) => r.item.childRunId).filter(Boolean));
  const merged = [];
  let shiftExcluded = 0;
  data.events.forEach((entry, index) => {
    const clean = sanitizeShiftEvent(entry, state, childRunIds);
    if (clean) merged.push({ ...clean, _order: index });
    else shiftExcluded += 1;
  });
  let childMalformed = 0;
  let childExcluded = 0;
  let childTotal = 0;
  rows.forEach((row, rowIndex) => {
    const childId = row.item.childRunId;
    if (!childId) return;
    const eventsPath = join(stateDir, childId, "events.jsonl");
    if (!existsSync(eventsPath)) return;
    const sanitized = sanitizeEvents(readFileSync(eventsPath, "utf8"), childId);
    childMalformed += sanitized.malformed;
    childExcluded += sanitized.excluded;
    childTotal += sanitized.totalLines;
    sanitized.events.forEach((event, eventIndex) => {
      merged.push({
        ...sanitizeChildPublicEvent(event, state.shiftId),
        _order: 100000 + rowIndex * 10000 + eventIndex,
      });
    });
  });
  merged.sort((a, b) => (Date.parse(a.ts) - Date.parse(b.ts)) || (a._order - b._order));
  const events = merged.map((entry, index) => {
    const { _order, ...rest } = entry;
    return {
      seq: index + 1,
      ...rest,
      elapsedMs: Math.max(0, Date.parse(rest.ts) - startedMs),
    };
  });
  return {
    events,
    counts: {
      exported: events.length,
      shiftExported: events.filter((e) => e.source === "shift").length,
      childExported: events.filter((e) => e.source === "child").length,
      shiftExcluded,
      childExcluded,
      childMalformed,
      childTotalLines: childTotal,
    },
  };
}

function limitationCodes(data) {
  const counts = new Map();
  const push = (code, count = 1) => counts.set(code, (counts.get(code) ?? 0) + count);
  const { state, summary, rows, eventValidation } = data;
  if (!eventValidation.ok) push("event_history_invalid");
  else if (eventValidation.records === 0) push("event_history_missing");
  if (state.initialization.queueInitialized && !data.queue) push("queue_evidence_missing");
  else if (!data.queue) push("queue_not_initialized");
  if (summary.unverifiedClaims > 0) push("unverified_proved_claims", summary.unverifiedClaims);
  if (rows.some((r) => r.childVerified && r.item.status !== "proved")) push("queue_child_outcome_mismatch");
  if (rows.some((r) => r.issues.some((i) => i.includes("mismatch")))) push("child_identity_mismatch");
  if (state.status !== "running" && !state.finalHealth) push("final_health_missing");
  if (state.executionMode === "monitoring-only") push("monitoring_only");
  if (state.status === "completed-degraded") push("degraded_completion");
  return [...counts.entries()].map(([code, count]) => ({ code, count }));
}

function durationClassification(state, elapsedMs) {
  const plannedDurationClass = state.durationMs >= SIX_HOURS_MS ? "overnight-length" : "rehearsal-length";
  const actualDurationClass = elapsedMs >= SIX_HOURS_MS ? "overnight-length" : "short";
  const earlyFailure = state.status === "failed" && elapsedMs < state.durationMs;
  const durationClass = earlyFailure
    ? "early-failure"
    : actualDurationClass === "overnight-length" ? "overnight-length" : "rehearsal-length";
  return { durationClass, plannedDurationClass, actualDurationClass, earlyFailure };
}

/** Build the versioned machine-readable public shift summary. */
export function buildPublicShiftSummary(data, eventCounts) {
  const { state, summary, rows } = data;
  const sonar = state.lastSonar;
  const duration = durationClassification(state, data.elapsedMs);
  const childStartedIds = new Set(data.events
    .filter((e) => (e.action === "child-started" || e.action === "child-resumed") && typeof e.childRunId === "string")
    .map((e) => e.childRunId));
  const discovered = rows.length;
  const attempted = rows.filter((r) => r.item.attempts > 0).length;
  const agentProcessed = rows.filter((r) => childStartedIds.has(r.item.childRunId) || r.data).length;
  return {
    schemaVersion: 1,
    shiftId: state.shiftId,
    sourceSha: state.sourceSha,
    runnerRevision: state.runnerRevision,
    status: state.status,
    durationClass: duration.durationClass,
    plannedDurationClass: duration.plannedDurationClass,
    actualDurationClass: duration.actualDurationClass,
    earlyFailure: duration.earlyFailure,
    interrupted: data.interrupted,
    startedAt: state.startedAt,
    completedAt: state.completedAt,
    elapsedMs: data.elapsedMs,
    plannedDurationMs: state.durationMs,
    intervalMs: state.intervalMs,
    finalHealth: state.finalHealth
      ? { result: state.finalHealth.result, at: state.finalHealth.at }
      : null,
    cycles: {
      successful: state.counters.successfulCycles,
      failed: state.counters.failedCycles,
      completed: state.counters.cyclesCompleted,
      current: state.currentCycle,
    },
    verification: {
      total: summary.total,
      discovered,
      attempted,
      agentProcessed,
      verified: summary.verified,
      queueProvedClaims: summary.queueProvedClaims,
      unverifiedClaims: summary.unverifiedClaims,
      held: summary.held,
      pending: summary.pending,
      inProgress: summary.inProgress,
    },
    cases: rows.map((row) => ({
      mutationId: `${row.item.file}:${row.item.line}:${row.item.column}:${row.item.mutator}`,
      file: row.item.file,
      line: row.item.line,
      column: row.item.column,
      mutator: row.item.mutator,
      beforeStatus: row.data?.beforeStatus ?? null,
      afterStatus: row.data?.afterStatus ?? null,
      queueStatus: row.item.status,
      verified: row.verified,
      childRunId: row.item.childRunId,
      outcomeReasonCode: row.item.outcome?.reasonCode ?? null,
    })),
    sonar: sonar ? {
      gate: sonar.gate,
      coverage: sonar.coverage ?? null,
      complexity: sonar.complexity ?? null,
      uncoveredConditions: sonar.uncoveredConditions ?? null,
      findingsHash: sonar.findingsHash ?? null,
      findingsCount: sonar.findingsCount ?? null,
      at: sonar.at,
    } : null,
    resources: {
      omegaRequests: state.counters.omegaRequests,
      maxOmegaRequests: state.limits.maxOmegaRequests,
      tirionAttempts: state.counters.tirionAttempts,
      maxTirionAttempts: MAX_TIRION_ATTEMPTS_PER_SHIFT,
      maxProved: MAX_PROVED_PER_SHIFT,
      providerRetries: state.counters.providerRetries,
      maxCostUsd: state.limits.maxCostUsd ?? null,
      executionMode: state.executionMode,
      providerStatus: state.provider.status,
      providerReasonCode: state.provider.reasonCode ?? null,
      usage: {
        reportedRequests: state.usage.reportedRequests,
        promptTokens: state.usage.promptTokens ?? null,
        completionTokens: state.usage.completionTokens ?? null,
        reasoningTokens: state.usage.reasoningTokens ?? null,
        totalTokens: state.usage.totalTokens ?? null,
        costUsd: state.usage.costUsd ?? null,
      },
    },
    reliability: {
      interruptions: state.counters.interruptions,
      recoveries: state.counters.recoveries,
      downtimeMs: data.downtimeMs,
      consecutiveFailures: state.counters.consecutiveFailures,
      lastErrorCode: state.lastError?.code ?? null,
      lastSuccessfulActivityAt: state.lastSuccessfulActivityAt,
    },
    events: eventCounts,
    limitations: limitationCodes(data),
  };
}

const LIMITATION_TEXT = {
  event_history_invalid: "Shift event history failed validation.",
  event_history_missing: "Shift event history is missing or empty; zero recorded events are not valid evidence of overnight execution.",
  queue_evidence_missing: "The initialized queue evidence is missing or unreadable.",
  queue_not_initialized: "No queue was initialized before this shift ended.",
  unverified_proved_claims: "A queue proved claim did not independently verify and is not counted as verified.",
  queue_child_outcome_mismatch: "A child verifies PROVED but its queue item is not proved; it is not counted as verified.",
  child_identity_mismatch: "A child artifact does not match the pinned shift identity.",
  final_health_missing: "No final health check was recorded.",
  monitoring_only: "Paid execution became unavailable and the shift continued in monitoring-only mode.",
  degraded_completion: "The shift completed degraded.",
};

function publicRecommendation(data, summary) {
  const { state } = data;
  if (summary.unverifiedClaims > 0) {
    return "Do not treat unverified queue claims as proved. Review the evidence limitations below.";
  }
  if (summary.verified > 0) {
    return "Review the verified cases below. Patches remain in the private run directory and are not part of this public bundle; request them from the operator if needed.";
  }
  if (state.executionMode === "monitoring-only") {
    return "Restore provider availability or budget in a new shift before expecting further verified cases.";
  }
  if (state.status === "failed") {
    return "Review the failure reason and evidence limitations below before starting a new shift.";
  }
  return "No independently verified regression test was produced by this shift.";
}

function publicTimelineDetail(event) {
  const parts = [];
  const detail = event.detail;
  if (detail && typeof detail === "object") {
    if (detail.phase) parts.push(`phase=${escapeMarkdown(detail.phase)}`);
    if (detail.reason) parts.push(`reason=${escapeMarkdown(detail.reason)}`);
    if (detail.gate) parts.push(`gate=${escapeMarkdown(detail.gate)}`);
    if (Number.isFinite(detail.downtimeMs)) parts.push(`downtime=${formatDurationMs(detail.downtimeMs)}`);
    if (Number.isFinite(detail.passes)) parts.push(`passes=${detail.passes}`);
    if (Number.isFinite(detail.provedCount)) parts.push(`proved=${detail.provedCount}`);
  }
  return parts.join("; ");
}

/** Render the public consolidated shift morning report. */
export function renderPublicShiftMorning(data, summary, publicEvents) {
  const { state, rows } = data;
  const line = (value) => escapeMarkdown(singleLine(value ?? "", 240));
  const fmtMoney = (value) => (Number.isFinite(value) ? `USD ${value}` : "Unavailable");
  const clean = state.status === "completed" && summary.limitations.length === 0;
  const alertKind = clean ? "IMPORTANT" : state.status === "failed" ? "WARNING" : "CAUTION";
  const alertTitle = clean
    ? "**Shift completed — verified cases below are ready for maintainer review.**"
    : state.status === "failed"
      ? "**Shift failed — review the failure and evidence limitations below.**"
      : state.status === "completed-degraded"
        ? "**Shift completed degraded — review held, unverified, and monitoring-only evidence.**"
        : "**Shift evidence is incomplete — do not trust headline counts without review.**";
  const lines = [];
  lines.push("# 🌙 Night Witness — Overnight Shift", "");
  lines.push(`## Morning Report${state.startedAt ? ` — ${state.startedAt.slice(0, 10)}` : ""}`, "");
  lines.push(`> [!${alertKind}]`, `> ${alertTitle}`, "");
  lines.push(`- **Final status:** ${line(state.status)} · final health ${state.finalHealth ? line(state.finalHealth.result) : "Unavailable"}`);
  lines.push(`- **Independently verified regression tests:** ${summary.verification.verified}`);
  lines.push(`- **Held / unresolved:** held ${summary.verification.held}; unverified claims ${summary.verification.unverifiedClaims}; pending ${summary.verification.pending}; in progress ${summary.verification.inProgress}`);
  lines.push(`- **Recommended next action:** ${line(publicRecommendation(data, summary.verification))}`);
  lines.push(`- **Execution mode:** ${line(state.executionMode)} · **Provider:** ${line(state.provider.status)}${state.provider.reasonCode ? ` (${line(state.provider.reasonCode)})` : ""}`);
  lines.push("");
  if (summary.earlyFailure) {
    lines.push(`This shift failed early after ${formatDurationMs(data.elapsedMs)}, before its planned ${formatDurationMs(state.durationMs)} duration`
      + ` (planned class: ${summary.plannedDurationClass}; actual elapsed class: ${summary.actualDurationClass}).`
      + " Elapsed wall-clock time alone does not prove uninterrupted execution.", "");
  } else if (summary.durationClass === "rehearsal-length") {
    lines.push(`This was a rehearsal-length shift (planned ${formatDurationMs(state.durationMs)}), not a six-hour overnight shift${summary.interrupted ? ", and it was interrupted" : ""}. Elapsed wall-clock time alone does not prove uninterrupted execution.`, "");
  } else if (summary.interrupted) {
    lines.push("This overnight-length shift was interrupted. Elapsed wall-clock time alone does not prove uninterrupted execution.", "");
  } else {
    lines.push("This was an overnight-length shift. Elapsed wall-clock time alone does not prove uninterrupted execution.", "");
  }
  lines.push("### ⚡ What happened", "");
  lines.push("| Item | Value |", "| --- | --- |");
  lines.push(`| Shift ID | \`${line(state.shiftId)}\` |`);
  lines.push(`| Source SHA | \`${line(state.sourceSha)}\` |`);
  lines.push(`| Runner revision | \`${line(state.runnerRevision)}\` |`);
  lines.push(`| Start (UTC) | ${line(state.startedAt)} |`);
  lines.push(`| Finish (UTC) | ${line(state.completedAt ?? "Unavailable")} |`);
  lines.push(`| Elapsed | ${formatDurationMs(data.elapsedMs)} (planned ${formatDurationMs(state.durationMs)}) |`);
  lines.push(`| Successful / failed cycles | ${fmtInt(state.counters.successfulCycles)} / ${fmtInt(state.counters.failedCycles)} |`);
  lines.push(`| Interruptions / recoveries | ${fmtInt(state.counters.interruptions)} / ${fmtInt(state.counters.recoveries)} · downtime ${formatDurationMs(data.downtimeMs)} |`);
  lines.push(`| SonarQube gate | ${state.lastSonar ? `${line(state.lastSonar.gate)} (coverage ${fmtCoverage(state.lastSonar.coverage)})` : "Unavailable"} |`);
  lines.push(`| Final health | ${state.finalHealth ? `${line(state.finalHealth.result)} at ${line(state.finalHealth.at)}` : "Unavailable"} |`);
  lines.push("");

  lines.push("### 🧪 Mutation results", "");
  if (summary.cases.length === 0) {
    lines.push("- Unavailable — no queue cases are recorded for this shift.");
  } else {
    lines.push("| Mutation | Before → after | Status | Child | Recommendation |", "| --- | --- | --- | --- | --- |");
    rows.forEach((row, index) => {
      const item = summary.cases[index];
      const status = row.verified ? statusCell("passed", "independently verified")
        : item.queueStatus === "proved" ? statusCell("attention", "queue claim not verified")
        : item.queueStatus === "held" ? statusCell("held")
        : item.queueStatus === "in_progress" ? statusCell("attention", "unresolved")
        : "Pending";
      const recommendation = row.verified
        ? "Review the private patch from the operator if needed; nothing merges automatically."
        : item.queueStatus === "proved" ? "Do not treat this claim as proved."
        : item.queueStatus === "held" ? "Review the held outcome."
        : item.queueStatus === "in_progress" ? "Reconcile before starting duplicate work."
        : "No action yet.";
      lines.push(`| \`${line(item.mutationId)}\` | ${line(item.beforeStatus ?? "Unavailable")} → ${line(item.afterStatus ?? "Unavailable")} | ${status} | ${item.childRunId ? `\`${line(item.childRunId)}\`` : "Unavailable"} | ${line(recommendation)} |`);
    });
  }
  lines.push("");

  lines.push("### 🤝 Contributions and resources", "");
  const beforeSurvived = summary.cases.filter((c) => c.beforeStatus === "Survived").length;
  lines.push("| Component | Outcome |", "| --- | --- |");
  lines.push(`| SonarQube | ${state.lastSonar ? `${line(state.lastSonar.gate)} gate · coverage ${fmtCoverage(state.lastSonar.coverage)}` : "Unavailable"} |`);
  lines.push(`| Stryker | ${fmtInt(summary.verification.discovered)} discovered mutation(s); ${fmtInt(beforeSurvived)} confirmed surviving before the witness |`);
  lines.push(`| Omega Scout / Examiner | Processed ${fmtInt(summary.verification.agentProcessed)} of ${fmtInt(summary.verification.discovered)} discovered case(s) (${fmtInt(summary.verification.attempted)} claimed/attempted); ${fmtInt(summary.verification.verified)} independently verified · ${fmtInt(summary.verification.held)} held · ${fmtInt(summary.verification.pending)} pending |`);
  lines.push(`| Tirion | ${fmtInt(state.counters.tirionAttempts)} authoring attempt(s) consumed; ${fmtInt(summary.verification.verified)} verified witness(es) |`);
  lines.push("| Human review | Required — nothing merges automatically |");
  lines.push("");
  lines.push(`- **Omega requests:** ${fmtInt(state.counters.omegaRequests)} of ${fmtInt(state.limits.maxOmegaRequests)} · **Tirion attempts:** ${fmtInt(state.counters.tirionAttempts)} of ${fmtInt(MAX_TIRION_ATTEMPTS_PER_SHIFT)} · **Proved limit:** ${fmtInt(summary.verification.verified)} of ${fmtInt(MAX_PROVED_PER_SHIFT)}`);
  lines.push(`- **Provider retries:** ${fmtInt(state.counters.providerRetries)} · **Monetary budget:** ${state.limits.maxCostUsd === null || state.limits.maxCostUsd === undefined ? "not configured" : fmtMoney(state.limits.maxCostUsd)} · **Reported cost:** ${fmtMoney(state.usage.costUsd)}`);
  lines.push(`- **Reported usage:** requests=${fmtInt(state.usage.reportedRequests)} · promptTokens=${Number.isFinite(state.usage.promptTokens) ? state.usage.promptTokens : "Unavailable"}`
    + ` · completionTokens=${Number.isFinite(state.usage.completionTokens) ? state.usage.completionTokens : "Unavailable"} · totalTokens=${Number.isFinite(state.usage.totalTokens) ? state.usage.totalTokens : "Unavailable"}`);
  lines.push("");

  lines.push("### 🕘 Timeline", "");
  const timeline = publicEvents.filter((e) => e.source === "shift");
  if (timeline.length === 0) {
    lines.push("- Unavailable — no shift events are recorded.");
  } else {
    lines.push("| Time (UTC) | Event | Cycle | Result | Child | Detail |", "| --- | --- | --- | --- | --- | --- |");
    for (const event of timeline) {
      lines.push(`| ${line(event.ts)} | \`${line(event.action)}\` | ${fmtInt(event.cycle)} | ${line(event.result ?? "")} | ${event.childRunId ? `\`${line(event.childRunId)}\`` : ""} | ${publicTimelineDetail(event)} |`);
    }
  }
  lines.push("");
  lines.push("### 📎 Evidence limitations", "");
  if (summary.limitations.length === 0) {
    lines.push("- None known from the validated public evidence.");
  } else {
    for (const limitation of summary.limitations) {
      lines.push(`- \`${line(limitation.code)}\`${limitation.count > 1 ? ` (${limitation.count})` : ""} — ${line(LIMITATION_TEXT[limitation.code] ?? "See the private shift evidence.")}`);
    }
  }
  lines.push("- Elapsed wall-clock time alone does not prove uninterrupted execution.");
  lines.push("");
  lines.push("**Exported artifacts**", "");
  lines.push("- [events.jsonl](events.jsonl) — sanitized public shift and child-milestone log");
  lines.push("- [summary.json](summary.json) — machine-readable summary (schemaVersion 1)");
  lines.push("");
  return lines.join("\n");
}

function assertExportable(data, publicShiftEvents) {
  const { state, summary, rows, eventValidation } = data;
  if (state.status === "running") {
    throw new Error(`Refusing to export non-terminal shift "${state.shiftId}"; resume or finish it first.`);
  }
  if (!eventValidation.ok) {
    throw new Error(`Refusing to export shift "${state.shiftId}": event history is invalid (${eventValidation.error}).`);
  }
  if (eventValidation.records === 0) {
    throw new Error(`Refusing to export shift "${state.shiftId}": shift event history is missing or empty.`);
  }
  for (const entry of data.events) {
    if (entry.shiftId !== state.shiftId) {
      throw new Error(`Refusing to export shift "${state.shiftId}": event seq ${JSON.stringify(entry.seq)} belongs to another shift or lacks a shift ID.`);
    }
    if (!canonicalTs(entry.ts)) {
      throw new Error(`Refusing to export shift "${state.shiftId}": event seq ${JSON.stringify(entry.seq)} has an invalid timestamp.`);
    }
  }
  const hasStart = data.events.some((e) => e.action === "shift-started" && e.ts === state.startedAt);
  if (!hasStart) {
    throw new Error(`Refusing to export shift "${state.shiftId}": no matching shift-started event is recorded.`);
  }
  const cycleStarted = data.events.filter((e) => e.action === "cycle-started");
  const cycleCompleted = data.events.filter((e) => e.action === "cycle-completed");
  const successfulCycles = cycleCompleted.filter((e) => e.result === "completed").length;
  const failedCycles = cycleCompleted.filter((e) => e.result === "failed").length;
  if (cycleStarted.length !== state.currentCycle
    || cycleCompleted.length !== state.counters.cyclesCompleted
    || successfulCycles !== state.counters.successfulCycles
    || failedCycles !== state.counters.failedCycles) {
    throw new Error(
      `Refusing to export shift "${state.shiftId}": recorded cycle activity does not reconcile with persisted state `
      + `(started ${cycleStarted.length}/${state.currentCycle}, completed ${cycleCompleted.length}/${state.counters.cyclesCompleted}, `
      + `successful ${successfulCycles}/${state.counters.successfulCycles}, failed ${failedCycles}/${state.counters.failedCycles}).`,
    );
  }
  if (state.initialization.queueInitialized && !data.queue) {
    throw new Error(`Refusing to export shift "${state.shiftId}": initialized queue evidence is missing or unreadable.`);
  }
  const expectedAction = state.status === "failed" ? "shift-failed" : "shift-completed";
  const expectedResult = state.status === "failed" ? (state.lastError?.code ?? "failed") : state.status;
  const hasTerminal = publicShiftEvents.some((e) => e.action === expectedAction && e.result === expectedResult)
    || (state.status === "failed" && publicShiftEvents.some((e) => e.action === "shift-completed" && e.result === "failed"));
  if (!hasTerminal) {
    throw new Error(`Refusing to export shift "${state.shiftId}": no matching terminal event is recorded for status ${state.status}.`);
  }
  if (summary.inProgress > 0) {
    throw new Error(`Refusing to export shift "${state.shiftId}": ${summary.inProgress} queue item(s) remain unresolved.`);
  }
  if (summary.unverifiedClaims > 0) {
    throw new Error(`Refusing to export shift "${state.shiftId}": ${summary.unverifiedClaims} proved queue claim(s) did not independently verify.`);
  }
  if (rows.some((r) => r.childVerified && r.item.status !== "proved")) {
    throw new Error(`Refusing to export shift "${state.shiftId}": a child verifies PROVED but its queue item is not proved.`);
  }
  if (rows.some((r) => r.issues.some((i) => i.includes("mismatch")))) {
    throw new Error(`Refusing to export shift "${state.shiftId}": child identity evidence does not match the pinned shift.`);
  }
}

function assertNotSingleCaseBundle(destination, shiftId) {
  if (!existsSync(destination)) return;
  const summaryPath = join(destination, "summary.json");
  if (!existsSync(summaryPath)) {
    throw new Error(`Refusing to export shift "${shiftId}" over existing bundle at ${destination} without a readable summary. Move it aside manually; nothing was changed.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(summaryPath, "utf8"));
  } catch {
    throw new Error(`Refusing to export shift "${shiftId}" over unreadable existing bundle at ${destination}. Move it aside manually; nothing was changed.`);
  }
  if (!parsed || typeof parsed !== "object" || parsed.shiftId !== shiftId) {
    throw new Error(`Refusing to export shift "${shiftId}" over existing bundle at ${destination}: it is not a shift bundle for this ID (possible single-case bundle). Nothing was changed.`);
  }
}

/**
 * Generate and publish the public shift bundle under
 * `runs/<shiftId>/` via staged atomic directory swap. Rejects
 * non-terminal shifts and invalid/missing essential evidence before
 * writing anything; failures preserve any previous bundle.
 */
export async function generateShiftPublicExport({ stateDir, runsDir, shiftId, publishDeps = {} } = {}) {
  assertSafeShiftId(shiftId);
  if (!existsSync(shiftStatePath(stateDir, shiftId))) {
    throw new Error(`No shift state found for shift "${shiftId}"; nothing to export.`);
  }
  return withRunLock(stateDir, `shift-${shiftId}-scheduler`, async () => {
    recoverInterruptedPublication({ runsDir, runId: shiftId, deps: publishDeps });
    const data = buildShiftReportData({ stateDir, shiftId });
    const { state } = data;
    if (state.status === "running") {
      throw new Error(`Refusing to export non-terminal shift "${shiftId}"; resume or finish it first.`);
    }
    const { events: publicEvents, counts } = buildPublicShiftEvents(data, stateDir);
    assertExportable(data, publicEvents.filter((e) => e.source === "shift"));
    const summary = buildPublicShiftSummary(data, counts);
    const contents = {
      "events.jsonl": publicEvents.map((e) => JSON.stringify(e)).join("\n") + (publicEvents.length ? "\n" : ""),
      "summary.json": `${JSON.stringify(summary, null, 2)}\n`,
      "morning.md": renderPublicShiftMorning(data, summary, publicEvents),
    };
    assertPublicSafe(Object.values(contents).join("\n"));
    const destination = join(runsDir, shiftId);
    assertNotSingleCaseBundle(destination, shiftId);
    mkdirSync(runsDir, { recursive: true });
    const staging = join(runsDir, `.export-${shiftId}-tmp-${randomUUID()}`);
    const write = publishDeps.writeFileSync ?? writeFileSync;
    const remove = publishDeps.rmSync ?? rmSync;
    try {
      mkdirSync(staging, { recursive: true });
      for (const [name, content] of Object.entries(contents)) write(join(staging, name), content);
      const published = publishExportBundle({ staging, destination, runsDir, runId: shiftId, deps: publishDeps });
      return {
        exportDir: destination,
        files: contents,
        summary,
        data,
        eventCounts: counts,
        cleanupPending: published.cleanupPending ?? false,
        backup: published.backup ?? null,
      };
    } finally {
      remove(staging, { recursive: true, force: true });
    }
  });
}
