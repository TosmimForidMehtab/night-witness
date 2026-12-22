import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeReportData, loadRunArtifacts } from "../report/morning.js";
import { escapeMarkdown, fmtCoverage, fmtInt, formatDurationMs, singleLine, statusCell } from "../report/presentation.js";
import { assertSafeShiftId, loadShiftQueue, shiftDir } from "./queue.js";
import {
  MAX_OMEGA_REQUESTS_PER_SHIFT,
  MAX_PROVED_PER_SHIFT,
  MAX_TIRION_ATTEMPTS_PER_SHIFT,
  loadShiftState,
  readShiftEvents,
  validateShiftEventLog,
} from "./state.js";

/**
 * Consolidated overnight shift morning report (Milestone E4.1).
 *
 * Purely offline and deterministic for unchanged evidence: reads only
 * persisted shift state, the E1 queue, the append-only shift event
 * log, and per-child run artifacts under `.state/`. Every child that
 * the queue claims as proved is independently re-verified with the
 * single-case report verifier (`loadRunArtifacts` +
 * `computeReportData`) and cross-checked against the shift pins and
 * queue fingerprint — a queue claim alone never becomes a verified
 * result in this report. Generation writes only
 * `.state/shifts/<shiftId>/morning.md` (atomic tmp+rename) and never
 * modifies shift state, queue, checkpoints, or child evidence.
 */

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const TIMELINE_ACTIONS = new Set([
  "shift-started", "shift-resumed", "shift-interrupted",
  "initialization-started", "initialization-completed",
  "cycle-started", "cycle-completed",
  "work-claimed", "child-started", "child-resumed", "child-completed",
  "work-proved", "work-held",
  "verification-started", "verification-completed",
  "queue-exhausted", "monitoring-completed",
  "execution-mode-changed", "next-cycle-scheduled",
  "shift-completed", "shift-failed",
]);

function safeMessage(error, stateDir) {
  return String(error?.message ?? error)
    .replaceAll(stateDir, ".state")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fmtNumber(value) {
  return Number.isFinite(value) ? String(value) : "Unavailable";
}

function fmtMoney(value) {
  return Number.isFinite(value) ? `USD ${value}` : "Unavailable";
}

function elapsedFor(state) {
  const finishMs = state.completedAt
    ? Date.parse(state.completedAt)
    : Date.parse(state.lastActivityAt);
  return Math.max(0, finishMs - Date.parse(state.startedAt));
}

function downtimeFor(events) {
  let total = 0;
  for (const event of events) {
    if (event.action === "shift-resumed" && Number.isFinite(event.detail?.downtimeMs)) {
      total += event.detail.downtimeMs;
    }
  }
  return total;
}

function verifyChild(stateDir, state, item) {
  const base = {
    item,
    verified: false,
    childVerified: false,
    data: null,
    issues: [],
  };
  if (!item.childRunId) return base;
  let data;
  try {
    data = computeReportData(loadRunArtifacts({ stateDir, runId: item.childRunId }));
  } catch (error) {
    return { ...base, issues: [`child evidence unavailable: ${safeMessage(error, stateDir)}`] };
  }
  const issues = [];
  if (data.runId !== item.childRunId) issues.push("child run ID mismatch");
  if (data.sourceSha !== state.sourceSha) issues.push("child source SHA mismatch");
  if (data.runnerRevision !== state.runnerRevision) issues.push("child runner revision mismatch");
  if (data.survivor?.fingerprint !== item.fingerprint) issues.push("child fingerprint mismatch");
  if (data.overall !== "PROVED" && item.status === "proved") {
    for (const issue of data.criticalIssues ?? []) issues.push(issue);
    if (issues.length === 0) issues.push(`child overall decision is ${data.overall ?? "Unavailable"}`);
  }
  const childVerified = issues.length === 0 && data.overall === "PROVED";
  if (childVerified && item.status !== "proved") {
    issues.push(`child evidence verifies PROVED but queue status is ${item.status}; not counted as verified`);
  }
  return {
    ...base,
    data,
    issues,
    childVerified,
    // A verified count requires both the queue's proved outcome and
    // independent child verification. Held/pending/unresolved queue
    // items never contribute, even if child artifacts alone verify.
    verified: childVerified && item.status === "proved",
  };
}

function rowStatus(row) {
  const { item } = row;
  if (row.verified) return statusCell("passed", "independently verified");
  if (item.status === "proved") return statusCell("attention", "queue claim not verified");
  if (item.status === "held") return statusCell("held");
  if (item.status === "in_progress") return statusCell("attention", "unresolved");
  return "Pending";
}

function recommendationFor(row) {
  const { item, verified, data } = row;
  if (verified) {
    return data?.artifacts?.patch
      ? "Review the patch; submit through your own PR process if satisfied."
      : "Verified, but no patch artifact is available to review.";
  }
  if (item.status === "proved") return "Do not merge from this claim; investigate the verification mismatch first.";
  if (item.status === "held") return "Review the held outcome; use a new shift if this work should be attempted again.";
  if (item.status === "in_progress") return "Resume/reconcile the scheduler; do not start a duplicate child.";
  return "No action yet; a future scheduled cycle may claim this item.";
}

function evidenceLinks(row) {
  const links = [];
  const childId = row.item.childRunId;
  if (!childId || !row.data) return "Unavailable";
  const base = `../../${childId}`;
  if (row.data.artifacts?.patch) links.push(`[patch](${base}/witness.patch)`);
  if (row.data.artifacts?.events) links.push(`[events](${base}/events.jsonl)`);
  if (row.data.artifacts?.evidence) links.push(`[evidence](${base}/evidence.json)`);
  if (row.data.artifacts?.handoff) links.push(`[handoff](${base}/handoff.json)`);
  return links.length > 0 ? links.join("<br>") : "Unavailable";
}

function summarizeRows(rows) {
  return {
    total: rows.length,
    verified: rows.filter((r) => r.verified).length,
    queueProvedClaims: rows.filter((r) => r.item.status === "proved").length,
    unverifiedClaims: rows.filter((r) => r.item.status === "proved" && !r.verified).length,
    held: rows.filter((r) => r.item.status === "held").length,
    pending: rows.filter((r) => r.item.status === "pending").length,
    inProgress: rows.filter((r) => r.item.status === "in_progress").length,
  };
}

function overallRecommendation(state, summary, issues) {
  if (state.status === "running") {
    return "This is an in-progress snapshot. Let the shift continue, or resume it after an interruption; do not treat it as final.";
  }
  if (issues.length > 0 || summary.unverifiedClaims > 0) {
    return "Investigate the evidence inconsistencies below before trusting counts or merging any patch from this shift.";
  }
  if (summary.verified > 0) {
    return "Review the independently verified patches below and submit any you accept through your own branch/PR process. Nothing merges automatically.";
  }
  if (state.executionMode === "monitoring-only") {
    return "Restore provider availability or budget in a new shift before expecting further proved cases; this shift preserved monitoring only.";
  }
  if (state.status === "failed") {
    return "Review the failure reason and evidence gaps below, fix the cause, then start a new shift.";
  }
  return "No verified regression test was produced. Review held or unresolved cases below before starting a new shift.";
}

function timelineDetail(event) {
  const parts = [];
  const detail = event.detail;
  if (detail && typeof detail === "object") {
    if (detail.phase) parts.push(`phase=${escapeMarkdown(detail.phase)}`);
    if (detail.reasonCode) parts.push(`reason=${escapeMarkdown(detail.reasonCode)}`);
    if (detail.reason) parts.push(`reason=${escapeMarkdown(detail.reason)}`);
    if (detail.gate) parts.push(`gate=${escapeMarkdown(detail.gate)}`);
    if (Number.isFinite(detail.downtimeMs)) parts.push(`downtime=${formatDurationMs(detail.downtimeMs)}`);
    if (Number.isFinite(detail.passes)) parts.push(`passes=${detail.passes}`);
  }
  return parts.join("; ");
}

/** Build the consolidated report model from persisted evidence only. */
export function buildShiftReportData({ stateDir, shiftId } = {}) {
  assertSafeShiftId(shiftId);
  const state = loadShiftState({ stateDir, shiftId });
  const issues = [];

  let queue = null;
  try {
    queue = loadShiftQueue({
      stateDir,
      shiftId,
      sourceSha: state.sourceSha,
      runnerRevision: state.runnerRevision,
    });
  } catch (error) {
    issues.push(`Queue evidence unavailable: ${safeMessage(error, stateDir)}`);
  }
  if (state.initialization.queueInitialized && !queue) {
    issues.push("Queue was initialized but is missing or unreadable; processed work cannot be reconstructed from the queue.");
  }

  let eventValidation = { ok: true, records: 0, error: null };
  try {
    eventValidation = { ...validateShiftEventLog(stateDir, shiftId), ok: true, error: null };
  } catch (error) {
    eventValidation = { ok: false, records: 0, error: safeMessage(error, stateDir) };
    issues.push(`Event history invalid: ${eventValidation.error}`);
  }
  if (eventValidation.ok && eventValidation.records === 0) {
    issues.push("Shift event history is missing or empty; zero recorded events are not valid evidence of overnight execution.");
  }
  const events = readShiftEvents(stateDir, shiftId);

  const rows = (queue?.items ?? []).map((item) => {
    const row = verifyChild(stateDir, state, item);
    for (const issue of row.issues) {
      issues.push(`${item.childRunId ?? item.workId}: ${issue}`);
    }
    return row;
  });
  const summary = summarizeRows(rows);

  if (state.status === "running") {
    issues.push("Shift has not reached a terminal state; this report is an evidence snapshot, not a final result.");
  }
  if (state.status !== "running" && !state.finalHealth) {
    issues.push("Terminal shift has no recorded final health check.");
  }

  return {
    state,
    queue,
    rows,
    summary,
    events,
    eventValidation,
    issues,
    elapsedMs: elapsedFor(state),
    downtimeMs: downtimeFor(events),
    interrupted: state.counters.interruptions > 0
      || events.some((e) => e.action === "shift-resumed" || e.action === "shift-interrupted"),
    rehearsalLength: state.durationMs < SIX_HOURS_MS,
  };
}

/** Render the consolidated shift morning report (deterministic). */
export function renderShiftReport(data) {
  const { state, rows, summary, events, issues } = data;
  const line = (value) => escapeMarkdown(singleLine(value ?? "", 240));
  const elapsed = formatDurationMs(data.elapsedMs);
  const alertKind = state.status === "completed" && issues.length === 0
    ? "IMPORTANT"
    : state.status === "failed" ? "WARNING" : "CAUTION";
  const alertTitle = state.status === "completed" && issues.length === 0
    ? "**Shift completed — independently verified cases are ready for human review.**"
    : state.status === "failed"
      ? "**Shift failed — review the failure and evidence gaps below.**"
      : state.status === "completed-degraded"
        ? "**Shift completed degraded — review held, unverified, and monitoring-only evidence.**"
        : state.status === "running"
          ? "**Shift still running — this report is an evidence snapshot, not a final result.**"
          : "**Shift evidence is incomplete — do not trust headline counts without review.**";
  const finishLabel = state.completedAt ? "Finish (UTC)" : "Last recorded activity (UTC)";
  const finishValue = state.completedAt ?? state.lastActivityAt;
  const sonar = state.lastSonar;
  const usage = state.usage;
  const limits = state.limits;

  const lines = [];
  lines.push("# 🌙 Night Witness", "");
  lines.push(`## Overnight Shift Report${state.startedAt ? ` — ${state.startedAt.slice(0, 10)}` : ""}`, "");
  lines.push(`> [!${alertKind}]`, `> ${alertTitle}`, "");
  lines.push(`- **Final status:** ${line(state.status)}`
    + `${state.finalHealth ? ` · final health ${line(state.finalHealth.result)}` : " · final health Unavailable"}`);
  lines.push(`- **Independently verified regression tests:** ${summary.verified}`);
  lines.push(
    `- **Held / unresolved:** held ${summary.held}; unverified queue claims ${summary.unverifiedClaims}; `
    + `pending ${summary.pending}; in progress ${summary.inProgress}`,
  );
  lines.push(`- **Needs human review:** ${summary.verified > 0
    ? `${summary.verified} verified patch${summary.verified === 1 ? "" : "es"} below`
    : "no verified patch"}`);
  lines.push(`- **Recommended next action:** ${line(overallRecommendation(state, summary, issues))}`);
  lines.push(
    `- **Execution mode:** ${line(state.executionMode)} · **Provider:** ${line(state.provider.status)}`
    + `${state.provider.reasonCode ? ` (${line(state.provider.reasonCode)})` : ""}`,
  );
  lines.push("");

  lines.push("### ⚡ What happened", "");
  if (data.rehearsalLength) {
    lines.push(`This was a short, rehearsal-length shift (planned ${formatDurationMs(state.durationMs)}), not a six-hour overnight shift.`, "");
  } else if (data.interrupted) {
    lines.push("This overnight-length shift was interrupted. Elapsed wall-clock time does not prove uninterrupted execution.", "");
  } else {
    lines.push("Elapsed wall-clock time alone does not prove uninterrupted execution.", "");
  }
  lines.push("| Item | Value |", "| --- | --- |");
  lines.push(`| Shift ID | \`${line(state.shiftId)}\` |`);
  lines.push(`| Source SHA | \`${line(state.sourceSha)}\` |`);
  lines.push(`| Runner revision | \`${line(state.runnerRevision)}\` |`);
  lines.push(`| Start (UTC) | ${line(state.startedAt)} |`);
  lines.push(`| ${finishLabel} | ${line(finishValue)} |`);
  lines.push(`| Elapsed | ${elapsed} (planned ${formatDurationMs(state.durationMs)}) |`);
  lines.push(`| Successful / failed cycles | ${fmtInt(state.counters.successfulCycles)} / ${fmtInt(state.counters.failedCycles)} |`);
  lines.push(`| Interruptions / recoveries | ${fmtInt(state.counters.interruptions)} / ${fmtInt(state.counters.recoveries)} |`);
  lines.push(`| Recorded downtime | ${formatDurationMs(data.downtimeMs)} |`);
  lines.push(`| SonarQube gate | ${sonar ? `${line(sonar.gate)} (coverage ${fmtCoverage(sonar.coverage)})` : "Unavailable"} |`);
  lines.push(`| Final health | ${state.finalHealth ? `${line(state.finalHealth.result)} at ${line(state.finalHealth.at)}` : "Unavailable"} |`);
  lines.push(`| Last failure | ${state.lastError ? `${line(state.lastError.code)} at ${line(state.lastError.at)}` : "none recorded"} |`);
  lines.push("");

  lines.push("### 🧪 Mutation results", "");
  lines.push(
    `${summary.verified} independently verified · ${summary.queueProvedClaims} queue proved claim(s) · `
    + `${summary.held} held · ${summary.pending} pending · ${summary.inProgress} in progress. `
    + "Counts come from per-child re-verification, never from queue claims alone, and overlapping scans are not summed as distinct improvements.",
    "",
  );
  if (rows.length === 0) {
    lines.push("- Unavailable — no queue items are recorded for this shift.");
  } else {
    lines.push("| Mutation | Original → altered | Before → after | Status | Evidence | Recommendation |", "| --- | --- | --- | --- | --- | --- |");
    for (const row of rows) {
      const { item, data: child } = row;
      const survivor = child?.survivor ?? {};
      const mutation = `\`${line(`${item.file}:${item.line}:${item.column}`)}\` ${line(item.mutator)}`;
      const change = child
        ? `\`${line(singleLine(survivor.original ?? "", 80))}\` → \`${line(singleLine(survivor.replacement ?? "", 80))}\``
        : "Unavailable";
      const beforeAfter = child
        ? `${line(child.beforeStatus ?? "Unavailable")} → ${line(child.afterStatus ?? "Unavailable")}`
        : "Unavailable";
      lines.push(`| ${mutation} | ${change} | ${beforeAfter} | ${rowStatus(row)} | ${evidenceLinks(row)} | ${line(recommendationFor(row))} |`);
    }
    lines.push("");
    lines.push("<details>", "<summary>Per-case evidence detail</summary>", "");
    for (const row of rows) {
      const { item, data: child } = row;
      lines.push(`- \`${line(item.fingerprint)}\``);
      lines.push(`  - Child: ${item.childRunId ? `\`${line(item.childRunId)}\`` : "Unavailable"} · Queue attempts: ${fmtInt(item.attempts)}`
        + `${item.outcome ? ` · Outcome: ${line(item.outcome.status)} (${line(item.outcome.reasonCode ?? "other")})` : ""}`);
      if (child) {
        lines.push(`  - Child decision: ${line(child.overall)} · Successful attempt: ${child.successfulAttempt ?? "Unavailable"} · Replay: ${line(child.replayState)}`);
      }
      for (const issue of row.issues) lines.push(`  - Issue: ${line(issue)}`);
    }
    lines.push("", "</details>");
  }
  lines.push("");

  lines.push("### 🛟 Resources, provider, and reliability", "");
  lines.push("| Resource | Consumed | Limit | Remaining |", "| --- | --- | --- | --- |");
  lines.push(`| Omega requests | ${fmtInt(state.counters.omegaRequests)} | ${fmtInt(limits.maxOmegaRequests)} | ${fmtInt(Math.max(0, limits.maxOmegaRequests - state.counters.omegaRequests))} |`);
  lines.push(`| Tirion attempts | ${fmtInt(state.counters.tirionAttempts)} | ${fmtInt(MAX_TIRION_ATTEMPTS_PER_SHIFT)} | ${fmtInt(Math.max(0, MAX_TIRION_ATTEMPTS_PER_SHIFT - state.counters.tirionAttempts))} |`);
  lines.push(`| Proved witnesses | ${fmtInt(summary.verified)} verified (${fmtInt(summary.queueProvedClaims)} claimed) | ${fmtInt(MAX_PROVED_PER_SHIFT)} | ${fmtInt(Math.max(0, MAX_PROVED_PER_SHIFT - summary.verified))} |`);
  lines.push(`| Provider retries | ${fmtInt(state.counters.providerRetries)} | — | — |`);
  lines.push("");
  lines.push(`- **Provider:** ${line(state.provider.status)}${state.provider.reasonCode ? ` (${line(state.provider.reasonCode)})` : ""}`
    + `${state.provider.updatedAt ? ` at ${line(state.provider.updatedAt)}` : ""}`);
  lines.push(`- **Monetary budget:** ${limits.maxCostUsd === null || limits.maxCostUsd === undefined ? "not configured" : fmtMoney(limits.maxCostUsd)}`
    + ` · **Reported cost:** ${fmtMoney(usage.costUsd)}`);
  lines.push(`- **Reported usage:** requests=${fmtInt(usage.reportedRequests)} · promptTokens=${fmtNumber(usage.promptTokens)}`
    + ` · completionTokens=${fmtNumber(usage.completionTokens)} · totalTokens=${fmtNumber(usage.totalTokens)} · costUsd=${fmtMoney(usage.costUsd)}`);
  lines.push(`- **Event history:** ${data.eventValidation.ok
    ? `${fmtInt(data.eventValidation.records)} validated record(s)`
    : `invalid — ${line(data.eventValidation.error)}`}`);
  lines.push("");

  lines.push("### 🕘 Timeline", "");
  const timeline = events.filter((e) => TIMELINE_ACTIONS.has(e.action));
  if (timeline.length === 0) {
    lines.push("- Unavailable — no meaningful shift events are recorded.");
  } else {
    lines.push("| Time (UTC) | Event | Cycle | Result | Child | Detail |", "| --- | --- | --- | --- | --- | --- |");
    for (const event of timeline) {
      lines.push(`| ${line(event.ts)} | \`${line(event.action)}\` | ${fmtInt(event.cycle)} | ${line(event.result ?? "")} | ${event.childRunId ? `\`${line(event.childRunId)}\`` : ""} | ${timelineDetail(event)} |`);
    }
  }
  lines.push("");

  lines.push("### 📎 Evidence limitations", "");
  if (issues.length === 0) {
    lines.push("- None known from the persisted evidence validated for this report.");
  } else {
    for (const issue of issues) lines.push(`- ${line(issue)}`);
  }
  lines.push("- Elapsed wall-clock time alone does not prove uninterrupted execution.");
  lines.push("");
  lines.push("- [shift events](events.jsonl) — append-only scheduler history");
  lines.push("- [queue.json](queue.json) — durable E1 work queue");
  lines.push("- [shift.json](shift.json) — persisted shift state");
  lines.push("");
  return lines.join("\n");
}

function writeReportAtomically(reportPath, markdown) {
  const tmp = `${reportPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, markdown);
    renameSync(tmp, reportPath);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/**
 * Generate `.state/shifts/<shiftId>/morning.md` from persisted evidence
 * only. Deterministic for unchanged evidence (no generation timestamp);
 * never modifies shift state, queue, checkpoints, or child evidence.
 */
export async function generateShiftReport({ stateDir, shiftId } = {}) {
  assertSafeShiftId(shiftId);
  const data = buildShiftReportData({ stateDir, shiftId });
  const markdown = renderShiftReport(data);
  const dir = shiftDir(stateDir, shiftId);
  mkdirSync(dir, { recursive: true });
  const reportPath = join(dir, "morning.md");
  writeReportAtomically(reportPath, markdown);
  return { reportPath, markdown, data };
}
