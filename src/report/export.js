import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { assertSafeRunId } from "../omega/checkpoints.js";
import { withRunLock } from "../omega/run-lock.js";
import { computeReportData, loadRunArtifacts } from "./morning.js";
import { avail, escapeMarkdown, fmtPct, fmtPp, formatDurationMs, limitationInline, singleLine, statusCell } from "./presentation.js";
import { parseVerdictDetailed } from "../omega/workflow.js";

/**
 * Public-safe evidence export (Milestone D.5.2).
 *
 * Reads private persisted evidence under `.state/<runId>/` (through the
 * D.5.1 loader/compute pipeline, under the per-run lock) and publishes:
 *
 *   runs/<runId>/events.jsonl   allowlisted, schema-validated event log
 *   runs/<runId>/summary.json   versioned machine-readable facts
 *   runs/<runId>/morning.md     sanitized public morning report
 *
 * Protection is schema-based field selection per event action (never
 * passthrough objects), with a defensive forbidden-pattern scan of the
 * final serialized output as a backstop. Entirely offline: no models,
 * workers, scans, APIs, or test execution. Private evidence is never
 * modified; publication is build-in-staging + per-file atomic rename, so
 * a failed export preserves any previous valid export byte-for-byte.
 */

const KNOWN_ACTIONS = new Set([
  "start", "sonar", "baseline", "baseline-reused", "baseline-rejected", "selected",
  "omega", "authoring-started", "authoring-completed", "authoring-reused",
  "authoring-uncertain", "attempt-held", "tirion", "replay", "clean", "after",
  "decision", "evidence-reused", "resume-started", "checkpoint-restored",
  "resume-completed", "resume-rejected",
]);
const KNOWN_NODES = new Set(["input", "scout", "examiner", "generate", "final", "read_case", "read_subject"]);
const COUNT_KEYS = ["total", "Killed", "Survived", "Timeout", "NoCoverage", "RuntimeError", "CompileError", "Ignored", "Pending"];
const HEX40 = /^[0-9a-f]{40}$/i;
const WITNESS_FILENAME = /^test\/witness-[A-Za-z0-9][A-Za-z0-9._-]*\.test\.js$/;
const ARCHIVE_FILENAME = /^before\.invalid-[A-Za-z0-9.:_-]+\.json$/;

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function intInRange(v, min, max) {
  return Number.isInteger(v) && v >= min && v <= max ? v : undefined;
}

function boundedString(v, max = 200) {
  if (typeof v !== "string") return undefined;
  const text = v.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (text === "" || text.length > max) return undefined;
  return text;
}

function hexSha(v) {
  return typeof v === "string" && HEX40.test(v) ? v.toLowerCase() : undefined;
}

function enumValue(v, allowed) {
  return typeof v === "string" && allowed.includes(v) ? v : undefined;
}

function countsField(v) {
  if (!isPlainObject(v)) return undefined;
  const out = {};
  for (const key of COUNT_KEYS) {
    const n = intInRange(v[key], 0, 1_000_000);
    if (n !== undefined) out[key] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Map a raw (private, untrusted) reason message to a safe structured code. */
export function reasonCodeFor(message) {
  const text = String(message ?? "");
  const rules = [
    ["does not match required template", "template_invalid"],
    ["content is invalid", "template_invalid"],
    ["worker failed", "worker_failed"],
    ["unexpected worker output", "worker_output_unexpected"],
    ["must be killed by the new test", "mutation_not_killed"],
    ["exactly one additional passing test", "clean_suite_mismatch"],
    ["must fail by assertion", "replay_assertion_failed"],
    ["Commit or set aside local changes", "dirty_working_tree"],
    ["Source revision changed", "source_revision_changed"],
    ["Runner revision changed", "runner_revision_changed"],
    ["Baseline pass count", "baseline_count_mismatch"],
    ["baseline", "baseline_contradictory"],
    ["Could not preserve invalid baseline", "baseline_preservation_failed"],
    ["SonarQube gate", "sonar_gate"],
    ["Authoring outcome is uncertain", "authoring_uncertain"],
    ["interrupted after its intent", "authoring_interrupted"],
    ["Corrupt", "corrupt_evidence"],
    ["Missing recovery state", "missing_recovery_state"],
    ["No run state found", "missing_run_state"],
    ["caught the selected mutation", "verified"],
  ];
  for (const [needle, code] of rules) {
    if (text.includes(needle)) return code;
  }
  return "other_failure";
}

const KNOWN_MUTATORS = new Set([
  "ArithmeticOperator", "AssignmentExpression", "BlockStatement", "BooleanLiteral",
  "ConditionalExpression", "EqualityOperator", "LogicalOperator", "MethodCall",
  "MethodExpression", "ObjectLiteral", "OptionalChaining", "StringLiteral",
  "TaggedTemplateExpression", "UnaryOperator", "UpdateOperator", "ArrayDeclaration",
  "ArrowFunction", "AssignmentOperator", "SequenceExpression", "SpreadElement",
]);

function validSourceFile(v) {
  // Only the currently supported source file may appear publicly.
  return v === "src/gate.js";
}

/** Structured mutation identity built only from validated fields. */
function mutationIdentity({ file, line, column, mutator } = {}) {
  const ln = intInRange(line, 1, 1_000_000);
  const col = intInRange(column, 1, 1_000_000);
  if (!validSourceFile(file) || ln === undefined || col === undefined || !KNOWN_MUTATORS.has(mutator)) return undefined;
  return { file, line: ln, column: col, mutator, mutationId: `${file}:${ln}:${col}:${mutator}` };
}

/**
 * Parse a parser fingerprint (`file:line:col:endLine:endCol:mutator:replacement`)
 * into a structured identity. The replacement tail is never exported.
 */
function parseFingerprintIdentity(v) {
  if (typeof v !== "string") return undefined;
  const parts = v.split(":");
  if (parts.length < 6) return undefined;
  const [file, lineS, colS, endLineS, endColS, mutator] = parts;
  const nums = [lineS, colS, endLineS, endColS].map((s) => /^\d+$/.test(s) ? Number(s) : Number.NaN);
  if (nums.some((n) => !Number.isInteger(n) || n <= 0) || nums[2] < nums[0]) return undefined;
  return mutationIdentity({ file, line: nums[0], column: nums[1], mutator });
}

/** Canonical UTC timestamp (exact `toISOString()` round-trip) or undefined. */
export function canonicalTs(v) {
  if (typeof v !== "string" || v.length > 40) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString() === v ? v : undefined;
}

function filenameField(v) {
  // Witness filenames are constructed by Night Witness as
  // test/witness-<line>-<column>.test.js with canonical positive integers;
  // arbitrary filename strings are never exported.
  if (typeof v !== "string") return undefined;
  const match = /^test\/witness-([1-9]\d*)-([1-9]\d*)\.test\.js$/.exec(v);
  if (!match) return undefined;
  const line = Number(match[1]);
  const column = Number(match[2]);
  if (line > 1_000_000 || column > 1_000_000) return undefined;
  return `test/witness-${line}-${column}.test.js`;
}

/**
 * Sanitize one parsed event object through the per-action allowlist.
 * Returns a fresh public object, or null when the event must be excluded
 * (unknown action, invalid timestamp, or non-object entry).
 */
export function sanitizeEvent(entry, runId) {
  if (!isPlainObject(entry)) return null;
  const ts = canonicalTs(entry.ts);
  if (!ts) return null;
  if (typeof entry.action !== "string" || !KNOWN_ACTIONS.has(entry.action)) return null;

  const out = { ts, runId, action: entry.action };
  const put = (key, value) => { if (value !== undefined) out[key] = value; };

  switch (entry.action) {
    case "start":
      put("sourceSha", hexSha(entry.sha));
      put("runnerRevision", hexSha(entry.runner));
      break;
    case "sonar":
      put("gate", enumValue(entry.gate, ["OK", "ERROR", "WARN", "NONE"]));
      if (typeof entry.coverage === "number" && Number.isFinite(entry.coverage) && entry.coverage >= 0 && entry.coverage <= 100) {
        out.coverage = entry.coverage;
      }
      break;
    case "baseline":
    case "baseline-reused":
      put("passes", intInRange(entry.passes, 0, 1_000_000));
      put("counts", countsField(entry.counts));
      break;
    case "selected": {
      const identity = parseFingerprintIdentity(entry.fingerprint);
      if (identity) Object.assign(out, identity);
      break;
    }
    case "omega":
      put("step", intInRange(entry.step, 0, 10000));
      if (Array.isArray(entry.next)) {
        const next = entry.next.filter((n) => KNOWN_NODES.has(n));
        if (next.length) out.nextNodeIds = next;
      }
      break;
    case "authoring-started":
    case "authoring-reused":
    case "authoring-uncertain":
    case "attempt-held":
    case "tirion":
      put("attempt", intInRange(entry.attempt, 1, 100));
      put("filename", filenameField(entry.filename));
      if (entry.action === "authoring-uncertain" || entry.action === "attempt-held") {
        put("reasonCode", reasonCodeFor(entry.reason));
      }
      break;
    case "authoring-completed":
      put("attempt", intInRange(entry.attempt, 1, 100));
      put("filename", filenameField(entry.filename));
      put("witnessBytes", intInRange(entry.witnessBytes, 0, 1_000_000));
      break;
    case "replay":
      put("original", enumValue(entry.original, ["pass", "fail"]));
      put("altered", enumValue(entry.altered, ["ERR_ASSERTION", "pass", "fail"]));
      break;
    case "clean":
      if (Array.isArray(entry.passes) && entry.passes.length <= 10 &&
          entry.passes.every((n) => Number.isInteger(n) && n >= 0)) {
        out.passes = [...entry.passes];
      }
      break;
    case "after": {
      put("counts", countsField(entry.counts));
      const identity = parseFingerprintIdentity(entry.fingerprint);
      if (identity) out.mutationId = identity.mutationId;
      put("status", enumValue(entry.status, ["Killed", "Survived", "Timeout", "NoCoverage", "RuntimeError", "CompileError"]));
      break;
    }
    case "decision": {
      const status = enumValue(entry.status, ["PROVED", "HOLD"]);
      if (!status) return null;
      out.status = status;
      out.reasonCode = status === "PROVED" ? "recorded" : reasonCodeFor(entry.reason);
      break;
    }
    case "evidence-reused": {
      const identity = parseFingerprintIdentity(entry.fingerprint);
      if (identity) out.mutationId = identity.mutationId;
      break;
    }
    case "resume-started":
      put("runnerRevision", hexSha(entry.runnerRevision));
      break;
    case "checkpoint-restored":
      put("phase", enumValue(entry.phase, ["after_superstep", "waiting", "failed", "finished"]));
      break;
    case "resume-completed":
      put("status", enumValue(entry.status, ["PROVED", "HOLD"]));
      if (typeof entry.reused === "boolean") out.reused = entry.reused;
      break;
    case "resume-rejected":
      put("reasonCode", reasonCodeFor(entry.reason));
      break;
    case "baseline-rejected":
      put("reasonCode", reasonCodeFor(entry.reason));
      if (typeof entry.archive === "string" && ARCHIVE_FILENAME.test(entry.archive)) out.archived = true;
      break;
    default:
      return null;
  }
  return out;
}

/**
 * Sanitize a whole events.jsonl text. Returns the public events plus
 * transparent counts: total non-empty lines, exported, excluded
 * (unknown/invalid), and malformed (unparseable/non-object lines).
 */
export function sanitizeEvents(text, runId) {
  const events = [];
  let totalLines = 0;
  let malformed = 0;
  let excluded = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    totalLines += 1;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformed += 1;
      continue;
    }
    if (!isPlainObject(parsed)) {
      malformed += 1;
      continue;
    }
    const clean = sanitizeEvent(parsed, runId);
    if (clean === null) excluded += 1;
    else events.push(clean);
  }
  return { events, totalLines, malformed, excluded };
}

const FORBIDDEN_PATTERNS = [
  /nvapi-[A-Za-z0-9_-]{8,}/,
  /\bBearer\s+\S+/i,
  /(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/i,
  /[A-Za-z]:\\(?:Users|home|root|tmp|var|etc)\\/, // Windows absolute paths
  /\/(?:home|Users|root|tmp|var|etc)\//, // POSIX absolute paths
  /\\\\wsl\$\\/,
];

/** Fail closed if any serialized public output carries forbidden material. */
export function assertPublicSafe(text) {
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(text)) {
      throw new Error(`Public export failed its safety scan (matched ${pattern}); refusing to publish.`);
    }
  }
}

function round4(value) {
  return Number.isFinite(value) ? Math.round(value * 10000) / 10000 : null;
}

function selectedMutationSummary(survivor) {
  if (!survivor || typeof survivor !== "object") return null;
  // Structured identity only: original/replacement expressions and raw
  // fingerprint strings are never exported.
  return mutationIdentity({ file: survivor.file, line: survivor.line, column: survivor.column, mutator: survivor.mutator }) ?? null;
}

/** Map a private limitation/critical string to a trusted public code. */
function limitationCode(issue) {
  const text = String(issue ?? "");
  if (/legacy evidence limitation/.test(text)) return "legacy_no_receipts";
  if (/no terminal decision/.test(text)) return "missing_terminal_decision";
  if (/evidence\.json missing/.test(text)) return "missing_evidence";
  if (/handoff\.json missing/.test(text)) return "missing_handoff";
  if (/handoff claim is empty/.test(text)) return "missing_claim";
  if (/handoff verdict/.test(text)) return "malformed_verdict";
  if (/SonarQube gate evidence contradicts/.test(text)) return "sonar_gate_contradiction";
  if (/SonarQube gate is/.test(text)) return "sonar_gate_not_ok";
  if (/SonarQube gate evidence missing/.test(text)) return "sonar_gate_missing";
  if (/Baseline pass count mismatch/.test(text)) return "baseline_count_mismatch";
  if (/before report source/.test(text)) return "baseline_source_mismatch";
  if (/before\.json|before report/.test(text)) return "baseline_evidence_inconsistent";
  if (/after-report|after report/.test(text)) return "after_evidence_inconsistent";
  if (/witness\.patch/.test(text)) return "patch_inconsistent";
  if (/assertion\.tap/.test(text)) return "tap_inconsistent";
  if (/replay event/.test(text)) return "replay_evidence_missing";
  if (/clean-suite passes/.test(text)) return "clean_suite_inconsistent";
  if (/receipt/.test(text)) return "receipt_inconsistent";
  if (/selected mutation/.test(text)) return "selected_mutation_inconsistent";
  return "evidence_inconsistent";
}

/** Build the versioned public summary object from validated report data. */
export function buildPublicSummary({ data, eventCounts, publicEvents = [] }) {
  const limitations = [];
  const pushLimitation = (entry) => {
    if (!limitations.some((l) => l.code === entry.code)) limitations.push(entry);
  };
  for (const issue of data.criticalIssues ?? []) pushLimitation({ code: limitationCode(issue) });
  for (const note of data.legacyLimitations ?? []) pushLimitation({ code: limitationCode(note) });
  const excludedTotal = eventCounts.excluded + eventCounts.malformed;
  if (excludedTotal > 0) pushLimitation({ code: "events_excluded", count: excludedTotal });
  pushLimitation({ code: "private_artifacts_not_exported" });
  const augmentedPasses = Array.isArray(data.augmentedPasses) && data.augmentedPasses.length <= 10 &&
    data.augmentedPasses.every((n) => Number.isInteger(n) && n >= 1 && n <= 1_000_000)
    ? [...data.augmentedPasses] : null;
  const lastPublicDecision = [...publicEvents].reverse().find((e) => e.action === "decision" && ["PROVED", "HOLD"].includes(e.status));
  const startedAt = canonicalTs(publicEvents[0]?.ts) ?? null;
  const endedAt = canonicalTs(publicEvents.at(-1)?.ts) ?? null;
  const elapsedMs = startedAt && endedAt && Date.parse(endedAt) >= Date.parse(startedAt)
    ? Date.parse(endedAt) - Date.parse(startedAt) : null;
  const coverage = typeof data.sonarCoverage === "number" && Number.isFinite(data.sonarCoverage) &&
    data.sonarCoverage >= 0 && data.sonarCoverage <= 100 ? data.sonarCoverage : null;
  return {
    schemaVersion: 1,
    runId: data.runId,
    recordedDecision: lastPublicDecision?.status ?? null,
    verifiedDecision: data.overall,
    sourceSha: hexSha(data.sourceSha) ?? null,
    runnerRevision: hexSha(data.runnerRevision) ?? null,
    startedAt,
    endedAt,
    elapsedMs,
    sonar: {
      gate: enumValue(data.sonarGate, ["OK", "ERROR", "WARN", "NONE"]) ?? null,
      coverage,
    },
    tests: {
      baselinePasses: Number.isInteger(data.baselinePasses) ? data.baselinePasses : null,
      augmentedPasses,
    },
    mutation: {
      beforeScore: round4(data.beforeScore),
      afterScore: round4(data.afterScore),
      improvementPp: round4(data.improvementPp),
      detectedBefore: Number.isInteger(data.detectedBefore) ? data.detectedBefore : null,
      detectedAfter: Number.isInteger(data.detectedAfter) ? data.detectedAfter : null,
      remainingSurvivors: Number.isInteger(data.remainingSurvivors) ? data.remainingSurvivors : null,
      selected: selectedMutationSummary(data.survivor),
    },
    authoring: {
      attempts: data.tirionAttempts ?? null,
      confirmedInvocations: data.workerInvocationsConfirmed ?? null,
      uncertainIntents: data.receiptCounts?.intent ?? null,
      reusedEvents: data.authoringReused ?? null,
    },
    recovery: {
      attempts: data.recoveryAttempts ?? null,
      completedRecoveries: data.recoveriesCompleted ?? null,
      checkpointPhases: (data.checkpointPhases ?? []).filter((p) => ["after_superstep", "waiting", "failed", "finished"].includes(p)),
      baselineReused: Boolean(data.baselineReused),
    },
    events: {
      exported: eventCounts.exported,
      excluded: eventCounts.excluded,
      malformed: eventCounts.malformed,
      totalLines: eventCounts.totalLines,
    },
    limitations,
  };
}

/**
 * Render the public morning report from validated summary facts.
 * Deliberately separate from the private D.5.1 report: no private
 * artifact links, no raw reasons (reason codes only), no patch contents.
 */
export function renderPublicMorning({ data, summary }) {
  const s = summary.mutation.selected ?? {};
  const detailed = data.verdictText ? parseVerdictDetailed(data.verdictText) : null;
  const verdictLabel = !detailed ? "Unavailable" : detailed.wellFormed ? detailed.verdict : "Malformed (treated as HOLD)";
  // Trusted template prose only: raw Scout claim text is never exported.
  // Behavior attribution requires actual claim evidence — a surviving
  // mutation alone does not establish Scout participation.
  const hasClaim = typeof data.claim === "string" && data.claim.trim() !== "";
  const behavior = hasClaim && data.beforeStatus === "Survived" && s.file
    ? `The ${s.mutator} mutation at ${s.file}:${s.line}:${s.column} survived the existing suite without a failing assertion.`
    : null;
  const why = data.replayValidated && data.afterStatus === "Killed"
    ? "The witness passes on the original code and fails by assertion on the altered code, so it detects this specific mutation."
    : null;
  const holdCode = data.overall === "HOLD" ? reasonCodeFor(data.decisionReason) : null;
  const remainingText = Number.isInteger(summary.mutation.remainingSurvivors)
    ? (summary.mutation.remainingSurvivors > 0
      ? `${summary.mutation.remainingSurvivors} mutation(s) still survive in the after-witness scan — additional findings still require investigation. Successful verification of the selected mutation is not complete mutation coverage.`
      : "No surviving mutations remain in the after-witness scan — human review of the patch remains (the patch itself is not exported).")
    : "Remaining survivors are Unavailable — human review of the patch remains (the patch itself is not exported).";
  const reportDate = typeof summary.startedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(summary.startedAt) ? summary.startedAt.slice(0, 10) : null;
  const alertKind = data.overall === "PROVED" ? "IMPORTANT" : data.overall === "HOLD" ? "WARNING" : "CAUTION";
  const alertTitle = data.overall === "PROVED" ? "**Verified: a regression test is ready for human review.**" : data.overall === "HOLD" ? `**Hold for human review (reason code: \`${holdCode}\`).**` : "**Incomplete evidence — see limitations below before trusting this run.**";
  const lines = [];
  lines.push("# 🌙 Night Witness", "");
  lines.push(`## Morning Report${reportDate ? ` — ${reportDate}` : ""}`, "");
  lines.push(`> [!${alertKind}]`, `> ${alertTitle}`, "");
  lines.push(`- **Verified decision:** ${data.overall}`);
  if (data.recordedDecision && data.recordedDecision !== data.overall) lines.push(`- **Recorded decision:** ${escapeMarkdown(data.recordedDecision)}`);
  lines.push(`- **Most important finding:** ${s.file && data.beforeStatus === "Survived"
    ? `\`${escapeMarkdown(s.file)}:${s.line}:${s.column}\` — ${escapeMarkdown(s.mutator)} mutation survived the existing suite.`
    : "Unavailable — survival not confirmed in baseline evidence."}`);
  lines.push(`- **Recommended human action:** ${data.overall === "PROVED"
    ? "Review the witness patch in the private run directory and submit it through your own PR process if satisfied. Night Witness never merges automatically."
    : data.overall === "HOLD"
      ? `Resolve the recorded hold (reason code: ${holdCode}) before proceeding. Do not merge anything from this run until a human has reviewed the cause.`
      : `Supply or regenerate the missing evidence listed under Evidence limitations, then regenerate the export.`}`);
  lines.push(`- **Reviewable patch:** ${data.artifacts?.patch ? "Not exported — the patch stays in the private run directory; request it from the operator." : "Not available — no patch artifact is present in the private run directory."}`);
  lines.push(`- **Source revision:** ${avail(summary.sourceSha)}`);
  lines.push(`- **Run ID:** \`${escapeMarkdown(data.runId)}\``);
  lines.push(`- **Key metrics:** Mutation score ${fmtPct(summary.mutation.beforeScore)} → ${fmtPct(summary.mutation.afterScore)} (${fmtPp(summary.mutation.improvementPp)}) · Detected ${summary.mutation.detectedBefore ?? "Unavailable"} → ${summary.mutation.detectedAfter ?? "Unavailable"} · SonarQube coverage ${summary.sonar.coverage === null ? "Unavailable" : `${summary.sonar.coverage}%`}`);
  lines.push("");

  const passingChange = summary.tests.baselinePasses !== null && Array.isArray(summary.tests.augmentedPasses) && summary.tests.augmentedPasses.length === 2 && summary.tests.augmentedPasses.every((n) => n === summary.tests.baselinePasses + 1) ? "+1 test (both runs)" : "Unavailable";
  const detectedChange = Number.isInteger(summary.mutation.detectedBefore) && Number.isInteger(summary.mutation.detectedAfter) ? (summary.mutation.detectedAfter - summary.mutation.detectedBefore > 0 ? `+${summary.mutation.detectedAfter - summary.mutation.detectedBefore}` : String(summary.mutation.detectedAfter - summary.mutation.detectedBefore)) : "Unavailable";
  const beforeSurvivors = data.beforeSurvivors ?? null;
  const survivorsChange = Number.isInteger(beforeSurvivors) && Number.isInteger(summary.mutation.remainingSurvivors) ? (summary.mutation.remainingSurvivors - beforeSurvivors < 0 ? `−${beforeSurvivors - summary.mutation.remainingSurvivors}` : String(summary.mutation.remainingSurvivors - beforeSurvivors)) : "Unavailable";
  lines.push("### ⚡ Before / After Impact", "");
  lines.push("This run is a single reported case, not an overnight run; the table compares the recorded baseline with the recorded after-witness evidence.", "");
  lines.push("| Metric | Before | With witness | Change |", "| --- | --- | --- | --- |");
  lines.push(`| Passing tests | ${summary.tests.baselinePasses ?? "Unavailable"} | ${summary.tests.augmentedPasses ? summary.tests.augmentedPasses.join(", then ") : "Unavailable"} | ${passingChange} |`);
  lines.push(`| Detected mutations | ${summary.mutation.detectedBefore ?? "Unavailable"} | ${summary.mutation.detectedAfter ?? "Unavailable"} | ${detectedChange} |`);
  lines.push(`| Surviving mutations | ${beforeSurvivors ?? "Unavailable"} | ${summary.mutation.remainingSurvivors ?? "Unavailable"} | ${survivorsChange} |`);
  lines.push(`| Mutation score | ${fmtPct(summary.mutation.beforeScore)} | ${fmtPct(summary.mutation.afterScore)} | ${fmtPp(summary.mutation.improvementPp)} |`);
  lines.push(`| Selected mutation | ${data.beforeStatus ?? "Unavailable"} | ${data.afterStatus ?? "Unavailable"} | ${data.beforeStatus && data.afterStatus ? `${escapeMarkdown(data.beforeStatus)} → ${escapeMarkdown(data.afterStatus)}` : "Unavailable"} |`);
  lines.push(`| SonarQube coverage (single snapshot) | ${summary.sonar.coverage === null ? "Unavailable" : `${summary.sonar.coverage}%`} | — | — |`);
  lines.push("");
  lines.push("Coverage measures lines exercised; mutation testing measures whether assertions would catch a change. SonarQube coverage above is one snapshot from the run evidence, not a before/after pair.");
  if (typeof summary.sonar.coverage === "number" && summary.sonar.coverage >= 80 && data.beforeStatus === "Survived" && s.file) {
    lines.push("", `> ⚠️ High line coverage (${summary.sonar.coverage}%) coexisted with a surviving mutation at \`${escapeMarkdown(s.file)}:${s.line}:${s.column}\` — the code was exercised, but no assertion distinguished the original from the altered behavior.`);
  }
  lines.push("", "<details>", "<summary>Run details</summary>", "");
  lines.push(`- **Run ID:** \`${escapeMarkdown(data.runId)}\``);
  lines.push(`- **Source commit:** ${avail(summary.sourceSha)}`);
  lines.push(`- **Runner revision:** ${avail(summary.runnerRevision)}`);
  lines.push(`- **Start (UTC):** ${avail(summary.startedAt)}`);
  lines.push(`- **End (UTC):** ${avail(summary.endedAt)}`);
  lines.push(`- **Elapsed wall-clock:** ${formatDurationMs(summary.elapsedMs)}`);
  lines.push(`- **SonarQube gate:** ${avail(summary.sonar.gate)}`);
  lines.push(`- **Tirion authoring attempts:** ${summary.authoring.attempts ?? "Unavailable"}`);
  lines.push("</details>");
  lines.push("");

  lines.push("### 🔍 What Your Tests Missed", "");
  lines.push(`- **File:** ${s.file ? `\`${escapeMarkdown(s.file)}\`` : "Unavailable"}`);
  lines.push(`- **Location:** ${s.line !== undefined ? `${s.line}:${s.column}` : "Unavailable"}`);
  lines.push(`- **Mutation operator:** ${avail(s.mutator)}`);
  lines.push(`- **Mutation ID:** ${s.mutationId ? `\`${escapeMarkdown(s.mutationId)}\`` : "Unavailable"}`);
  lines.push(`- **Behavior at risk (Scout):** ${avail(behavior, (v) => escapeMarkdown(singleLine(v, 300)))}`);
  lines.push(`- **Examiner verdict:** ${escapeMarkdown(verdictLabel)}`);
  lines.push(`- **Why the proposed assertion matters:** ${avail(why, (v) => escapeMarkdown(singleLine(v, 300)))}`);
  lines.push(`- **Why the existing tests missed it:** ${data.beforeStatus === "Survived" && s.file ? `The existing suite passed on the altered code; no assertion distinguished the original from the altered behavior at \`${escapeMarkdown(s.file)}:${s.line}:${s.column}\`.` : "Unavailable — survival was not confirmed in baseline evidence."}`);
  lines.push(`- **How the proposed test detects it:** ${data.replayValidated ? "Independent replay confirmed the witness passes on the original source and fails by assertion (`ERR_ASSERTION`) on the altered source." : "Unavailable — no validated replay confirms the original/altered contrast."}`);
  lines.push(`- **What remains unresolved:** ${data.overall === "PROVED" ? remainingText : data.overall === "HOLD" ? `Resolve the recorded hold (reason code: \`${holdCode}\`) before proceeding.` : "See the evidence limitations below."}`);
  lines.push("");

  const rc = data.receiptCounts ?? { completed: 0, failed: 0, intent: 0 };
  const tirionOutcome = rc.completed > 0 ? `${rc.completed} completed receipt(s)` : rc.failed > 0 ? `${rc.failed} failed attempt(s)` : rc.intent > 0 ? `${rc.intent} uncertain intent(s) — outcome not confirmed` : "Unavailable";
  const sonarOutcome = summary.sonar.gate !== null || summary.sonar.coverage !== null ? `Gate ${avail(summary.sonar.gate)} · Coverage ${summary.sonar.coverage === null ? "Unavailable" : `${summary.sonar.coverage}%`}` : "Unavailable";
  const strykerOutcome = summary.mutation.detectedBefore !== null ? `Baseline: ${summary.mutation.detectedBefore} detected, ${beforeSurvivors ?? "Unavailable"} surviving (score ${fmtPct(summary.mutation.beforeScore)})` : "Unavailable";
  lines.push("### 🤝 How the Agents Worked Together", "");
  lines.push("| Component | Responsibility | Actual outcome |", "| --- | --- | --- |");
  lines.push(`| SonarQube | Supply gate/coverage evidence for ranking | ${sonarOutcome} |`);
  lines.push(`| Stryker | Mutate the source and run the suite per mutant | ${strykerOutcome} |`);
  lines.push(`| Omega Scout | Identify behavior at risk and a distinguishing input | ${hasClaim ? "Claim recorded in validated handoff evidence" : "Unavailable — no claim evidence"} |`);
  lines.push(`| Omega Examiner | Independently check Scout's claim against source and evidence | ${escapeMarkdown(verdictLabel)} |`);
  lines.push(`| Tirion | Author the witness test in an isolated scratch copy | ${tirionOutcome} |`);
  lines.push(`| Independent verification | Replay, clean suite, and re-scan outside the worker | ${data.replayValidated ? "Replay validated" : "Unavailable — no validated replay"}${data.afterStatus === "Killed" ? " · after-scan killed the selected mutation" : ""} |`);
  lines.push("| Human review | Approve, revise, or reject the patch | Required — nothing merges automatically |");
  lines.push("");

  const augmentedValid = summary.tests.baselinePasses !== null && Array.isArray(summary.tests.augmentedPasses) && summary.tests.augmentedPasses.length === 2 && summary.tests.augmentedPasses.every((n) => n === summary.tests.baselinePasses + 1);
  const examinerState = !detailed ? "unavailable" : !detailed.wellFormed ? "attention" : detailed.verdict === "ACCEPT" ? "passed" : detailed.verdict === "HOLD" ? "failed" : "attention";
  const replayState = data.replayState ?? (data.replayValidated ? "validated" : "missing");
  lines.push("### ✅ Verification", "");
  lines.push("| Check | Result |", "| --- | --- |");
  lines.push(`| Baseline suite | ${summary.tests.baselinePasses === null ? statusCell("unavailable") : statusCell("passed", `${summary.tests.baselinePasses} passing`)} |`);
  lines.push(`| Selected mutation survived baseline | ${data.beforeStatus === "Survived" ? statusCell("confirmed", "survived the existing suite") : data.beforeStatus ? statusCell("failed", `status: ${escapeMarkdown(data.beforeStatus)}`) : statusCell("unavailable")} |`);
  lines.push(`| Examiner acceptance | ${statusCell(examinerState, examinerState === "attention" ? "malformed verdict treated as HOLD" : escapeMarkdown(verdictLabel))} |`);
  lines.push(`| Witness authoring | ${rc.completed > 0 ? statusCell("passed", `${rc.completed} completed receipt(s)`) : rc.failed > 0 ? statusCell("failed", `${rc.failed} failed attempt(s)`) : rc.intent > 0 ? statusCell("attention", `${rc.intent} uncertain intent(s)`) : statusCell("unavailable")} |`);
  lines.push(`| Witness passes on original code | ${replayState === "validated" ? statusCell("passed", "replay on original source") : replayState === "invalid" ? statusCell("failed", "replay event present but not validated") : statusCell("unavailable")} |`);
  lines.push(`| Witness fails by assertion on altered code | ${replayState === "validated" ? statusCell("passed", "ERR_ASSERTION on altered source") : replayState === "invalid" ? statusCell("failed", "replay event present but not validated") : statusCell("unavailable")} |`);
  lines.push(`| Two augmented clean-suite runs | ${augmentedValid ? statusCell("passed", `${summary.tests.augmentedPasses.join(", then ")} passing`) : Array.isArray(summary.tests.augmentedPasses) ? statusCell("failed", "recorded runs do not match baseline + 1 twice") : statusCell("unavailable")} |`);
  lines.push(`| Identical mutation killed | ${data.afterStatus === "Killed" ? statusCell("passed", "killed in after-witness scan") : data.afterStatus ? statusCell("failed", `status: ${escapeMarkdown(data.afterStatus)}`) : statusCell("unavailable")} |`);
  lines.push(`| Verified patch available | ${data.artifacts?.patch ? (data.overall === "PROVED" ? statusCell("passed", "in private run, not exported") : statusCell("attention", "patch present privately but decision is not PROVED")) : statusCell("unavailable", "not available")} |`);
  lines.push(`| Final deterministic verification | ${data.overall === "PROVED" ? statusCell("passed", "PROVED") : data.overall === "HOLD" ? statusCell("failed", `HOLD — reason code: \`${holdCode}\``) : statusCell("failed", "INCOMPLETE — missing or contradictory evidence")} |`);
  lines.push("");

  lines.push("### 🛟 Recovery and Reliability", "");
  lines.push(`- **Recovery occurred:** ${summary.recovery.completedRecoveries > 0 ? `Yes (${summary.recovery.completedRecoveries} completed)` : summary.recovery.attempts > 0 ? "Attempted — not completed" : "No"}`);
  lines.push(`- **Rejected recovery attempts:** ${data.rejectedRecoveryAttempts ?? "Unavailable"}`);
  lines.push(`- **Resume attempts / completed recoveries:** ${summary.recovery.attempts ?? "Unavailable"} / ${summary.recovery.completedRecoveries ?? "Unavailable"}`);
  lines.push(`- **Checkpoint phases restored:** ${summary.recovery.checkpointPhases.length ? summary.recovery.checkpointPhases.map((p) => escapeMarkdown(p)).join(", ") : "None recorded"}`);
  lines.push(`- **Confirmed worker invocations:** ${summary.authoring.confirmedInvocations ?? "Unavailable"}; uncertain intents: ${summary.authoring.uncertainIntents ?? "Unavailable"}`);
  lines.push(`- **Baseline evidence reused:** ${summary.recovery.baselineReused ? "Yes" : "No"}`);
  if (summary.authoring.reusedEvents > 0) lines.push("- ✅ Completed Tirion authoring was reused without repeating the worker invocation.");
  lines.push(`- **Elapsed wall-clock duration:** ${formatDurationMs(summary.elapsedMs)}`);
  lines.push(`- **Public event log:** ${summary.events.exported} exported, ${summary.events.excluded + summary.events.malformed} excluded or malformed`);
  lines.push("- Elapsed time is wall-clock between the first and last recorded events; it does not by itself prove uninterrupted unattended execution.");
  lines.push("");

  lines.push("### 👉 Your Next Action", "");
  if (data.overall === "PROVED") {
    lines.push("Review the witness patch in the private run directory and the evidence above. If satisfied, apply it through your own branch/PR process and let normal review and CI decide. Night Witness never merges automatically.");
  } else if (data.overall === "HOLD") {
    lines.push(`Resolve the recorded hold (reason code: ${holdCode}) before proceeding. Do not merge anything from this run until a human has reviewed the cause.`);
  } else {
    lines.push("This export is INCOMPLETE — do not treat the run as proved. Missing or contradictory evidence:");
    for (const issue of summary.limitations) lines.push(`- ${limitationInline(issue)}`);
  }
  lines.push("");

  lines.push("### 📎 Evidence — Limitations", "");
  for (const limitation of summary.limitations) lines.push(`- ${limitationInline(limitation)}`);
  lines.push("");

  lines.push("**Exported artifacts**", "");
  lines.push("- [events.jsonl](events.jsonl) — sanitized public event log");
  lines.push("- [summary.json](summary.json) — machine-readable summary (schemaVersion 1)");
  lines.push("");
  return lines.join("\n");
}

/**
 * Public verification view derived ONLY from sanitized (eligible) events.
 * A PROVED claim additionally requires eligible replay and clean-suite
 * evidence for the successful attempt; when those events were excluded
 * (e.g. invalid timestamps), the public verified decision downgrades to
 * INCOMPLETE instead of trusting ineligible private events. The private
 * recorded decision is an upper bound — this never upgrades it.
 */
export function derivePublicVerification(data, publicEvents) {
  const cleanByAttempt = new Map();
  const replayByAttempt = new Map();
  let current = null;
  for (const event of publicEvents) {
    if (Number.isInteger(event.attempt) && (event.action.startsWith("authoring-") || event.action === "attempt-held" || event.action === "tirion")) {
      current = event.attempt;
    }
    if (event.action === "clean" && current !== null && Array.isArray(event.passes)) cleanByAttempt.set(current, event.passes);
    if (event.action === "replay" && current !== null) replayByAttempt.set(current, event);
  }
  const attempt = data.successfulAttempt ?? null;
  const replayEvent = attempt !== null ? replayByAttempt.get(attempt) : undefined;
  const replayValidated = !!replayEvent && replayEvent.original === "pass" && replayEvent.altered === "ERR_ASSERTION";
  const cleanArr = attempt !== null ? cleanByAttempt.get(attempt) : undefined;
  const cleanOk = Array.isArray(cleanArr) && cleanArr.length === 2 && data.baselinePasses !== null &&
    cleanArr.every((n) => Number.isInteger(n) && n > 0 && n === data.baselinePasses + 1);
  const critical = [...(data.criticalIssues ?? [])];
  if (data.overall === "PROVED") {
    if (!replayValidated) critical.push("no eligible replay event for the successful attempt (original=\"pass\", altered=\"ERR_ASSERTION\" required)");
    if (!cleanOk) critical.push("augmented clean-suite passes evidence missing or ineligible for the successful attempt");
  }
  const overall = data.overall === "PROVED" && critical.length === 0 ? "PROVED"
    : data.overall === "PROVED" ? "INCOMPLETE"
      : data.overall;
  const tirionEligible = publicEvents.filter((e) => e.action === "tirion").length;
  return {
    ...data,
    overall,
    criticalIssues: overall === "INCOMPLETE" ? critical : (data.criticalIssues ?? []),
    replayValidated: attempt !== null ? replayValidated : false,
    replayState: replayValidated ? "validated" : replayEvent ? "invalid" : "missing",
    augmentedPasses: cleanArr ?? null,
    recoveryAttempts: publicEvents.filter((e) => e.action === "resume-started").length,
    recoveriesCompleted: publicEvents.filter((e) => e.action === "resume-completed").length,
    rejectedRecoveryAttempts: publicEvents.filter((e) => e.action === "resume-rejected").length,
    authoringReused: publicEvents.filter((e) => e.action === "authoring-reused").length,
    baselineReused: publicEvents.some((e) => e.action === "baseline-reused"),
    checkpointPhases: publicEvents.filter((e) => e.action === "checkpoint-restored" && typeof e.phase === "string").map((e) => e.phase),
    tirionAttempts: data.legacy ? tirionEligible : data.tirionAttempts,
    workerInvocationsConfirmed: data.legacy ? tirionEligible : data.workerInvocationsConfirmed,
  };
}

const EXPECTED_BUNDLE_FILES = new Set(["events.jsonl", "morning.md", "summary.json"]);

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Exact canonical staging/backup directory name for this run:
 * `.export-<runId>-(tmp|backup)-<uuid>`. Anchored full-name matching
 * means a similarly prefixed run (genuine vs genuine-tmp-team) can never
 * be mistaken for this run's directories.
 */
function canonicalArtifactName(name, runId, kind) {
  const pattern = new RegExp(`^\\.export-${escapeRegExp(runId)}-${kind}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`);
  return pattern.test(name);
}

/**
 * Inspect a bundle directory without modifying it. A *complete* bundle
 * contains exactly the three expected regular files; an *incomplete*
 * bundle is a strict subset (possibly empty) with nothing unexpected.
 */
function inspectBundle(dir, { deps = {} } = {}) {
  const readNames = deps.readdirSync ?? readdirSync;
  let entries;
  try {
    entries = readNames(dir, { withFileTypes: true });
  } catch (error) {
    throw new Error(`Refusing to replace export at ${dir}: cannot inspect existing bundle (${error.message}). Move it aside manually if it is yours.`);
  }
  const unexpected = entries.filter((e) => !EXPECTED_BUNDLE_FILES.has(e.name) || e.isSymbolicLink() || !e.isFile());
  return {
    names: entries.map((e) => e.name),
    unexpected,
    complete: unexpected.length === 0 && entries.length === EXPECTED_BUNDLE_FILES.size,
  };
}

/**
 * Refuse to replace/delete a bundle directory that contains anything
 * beyond the three managed artifacts. Unexpected files or directories
 * are preserved untouched with an actionable error.
 */
export function assertManagedBundle(dir, { deps = {} } = {}) {
  const { unexpected } = inspectBundle(dir, { deps });
  const entry = unexpected[0];
  if (entry) {
    throw new Error(`Refusing to replace export at ${dir}: unexpected ${entry.isDirectory() ? "directory" : "file"} "${entry.name}". Move it aside manually and retry; nothing was changed.`);
  }
}

/**
 * Recover from an interrupted bundle publication (crash between the
 * destination->backup and staging->destination renames). Runs under the
 * per-run lock, so no live publisher can be active. Conservative rules,
 * all checked before anything is modified:
 * - Multiple backups are ambiguous: preserve all of them and refuse
 *   (never pick one by UUID/name ordering).
 * - A complete backup next to an incomplete destination (including an
 *   empty one) is ambiguous: preserve both and refuse.
 * - An incomplete backup with no destination is never promoted.
 * - Staging directories are removed only when they contain nothing
 *   beyond expected managed files (partial bundles are fine).
 * - A backup is restored only when it is the single, complete backup
 *   and the destination is missing; backups are deleted only when the
 *   destination is a complete bundle.
 */
export function recoverInterruptedPublication({ runsDir, runId, deps = {} } = {}) {
  assertSafeRunId(runId);
  const rename = deps.renameSync ?? renameSync;
  const rm = deps.rmSync ?? rmSync;
  const exists = deps.existsSync ?? existsSync;
  const readNames = deps.readdirSync ?? readdirSync;
  if (!exists(runsDir)) return { action: "none", stagingRemoved: 0, backupsPending: [] };
  const names = readNames(runsDir);
  const stagingNames = names.filter((n) => canonicalArtifactName(n, runId, "tmp"));
  const backupNames = names.filter((n) => canonicalArtifactName(n, runId, "backup")).sort();
  const destination = join(runsDir, runId);

  // Ownership + ambiguity checks first: nothing is modified until every
  // check below has passed.
  const backupInfos = backupNames.map((name) => ({ name, info: inspectBundle(join(runsDir, name), { deps }) }));
  for (const { name, info } of backupInfos) {
    const entry = info.unexpected[0];
    if (entry) {
      throw new Error(`Refusing to clean backup for run "${runId}" at ${join(runsDir, name)}: unexpected ${entry.isDirectory() ? "directory" : "file"} "${entry.name}". Move it aside manually and retry; nothing was changed.`);
    }
  }
  if (backupNames.length > 1) {
    throw new Error(`Ambiguous recovery state for run "${runId}": ${backupNames.length} backups exist (${backupNames.join(", ")}); refusing to choose one. Inspect the backups and remove all but the intended one manually.`);
  }
  const destExists = exists(destination);
  const destInfo = destExists ? inspectBundle(destination, { deps }) : null;
  if (destInfo) {
    const entry = destInfo.unexpected[0];
    if (entry) {
      throw new Error(`Refusing to replace export at ${destination}: unexpected ${entry.isDirectory() ? "directory" : "file"} "${entry.name}". Move it aside manually and retry; nothing was changed.`);
    }
  }
  if (backupNames.length === 1) {
    const backupInfo = backupInfos[0].info;
    if (!destExists && !backupInfo.complete) {
      throw new Error(`Cannot recover run "${runId}": only an incomplete backup exists and the destination is missing; preserving it for inspection. Remove the incomplete backup manually and retry.`);
    }
    if (destExists && !destInfo.complete) {
      throw new Error(`Cannot recover run "${runId}": a complete backup exists alongside an incomplete destination; preserving both for inspection. Remove the incomplete destination manually and retry.`);
    }
  }
  for (const name of stagingNames) {
    const info = inspectBundle(join(runsDir, name), { deps });
    const entry = info.unexpected[0];
    if (entry) {
      throw new Error(`Refusing to clean staging directory ${join(runsDir, name)} for run "${runId}": unexpected ${entry.isDirectory() ? "directory" : "file"} "${entry.name}". Move it aside manually and retry; nothing was changed.`);
    }
  }

  // All checks passed: only now modify anything.
  for (const name of stagingNames) rm(join(runsDir, name), { recursive: true, force: true });
  let action = "none";
  if (backupNames.length === 1) {
    if (!destExists) {
      rename(join(runsDir, backupNames[0]), destination);
      action = "restored-backup";
    } else {
      rm(join(runsDir, backupNames[0]), { recursive: true, force: true });
      action = "cleaned-backup";
    }
  }
  return { action, stagingRemoved: stagingNames.length, backupsPending: [] };
}

/**
 * Publish a complete staging bundle by directory swap: move any existing
 * bundle aside to a unique backup, rename staging into place, then delete
 * the backup. If the swap rename fails, the backup is renamed back so
 * the previous valid bundle is restored byte-for-byte. If the rollback
 * rename also fails, the backup remains on disk for
 * recoverInterruptedPublication() on the next invocation.
 */
export function publishExportBundle({ staging, destination, runsDir, runId, deps = {} } = {}) {
  const rename = deps.renameSync ?? renameSync;
  const rm = deps.rmSync ?? rmSync;
  const exists = deps.existsSync ?? existsSync;
  if (!exists(destination)) {
    rename(staging, destination);
    return { backup: null, cleanupPending: false };
  }
  // Refuse before touching anything when the existing bundle contains
  // anything beyond the managed artifacts (user files are preserved).
  assertManagedBundle(destination, { deps });
  const backup = join(runsDir, `.export-${runId}-backup-${randomUUID()}`);
  rename(destination, backup);
  try {
    rename(staging, destination);
  } catch (error) {
    try { rename(backup, destination); } catch { /* backup retained for next-invocation recovery */ }
    throw error;
  }
  // Publication has succeeded; deleting the backup is cleanup, not part
  // of the swap. A cleanup failure is reported distinctly (the new
  // bundle stays live) and retried by next-invocation recovery.
  try {
    assertManagedBundle(backup, { deps });
    rm(backup, { recursive: true, force: true });
    return { backup: null, cleanupPending: false };
  } catch {
    return { backup, cleanupPending: true };
  }
}

/**
 * Generate the public export under the per-run lock and publish it as
 * one complete bundle via staging-directory swap (see
 * publishExportBundle/recoverInterruptedPublication). A failed generation
 * or safety scan leaves any previous export byte-for-byte intact.
 */
export async function generatePublicExport({ stateDir, runsDir, runId, publishDeps = {} } = {}) {
  assertSafeRunId(runId);
  const dir = join(stateDir, runId);
  if (!existsSync(dir)) {
    throw new Error(`No run state found for "${runId}" under .state/; nothing to export.`);
  }
  return withRunLock(stateDir, runId, async () => {
    recoverInterruptedPublication({ runsDir, runId, deps: publishDeps });
    const loaded = loadRunArtifacts({ stateDir, runId });
    const data = computeReportData(loaded);
    const eventsText = existsSync(join(dir, "events.jsonl")) ? readFileSync(join(dir, "events.jsonl"), "utf8") : "";
    const sanitized = sanitizeEvents(eventsText, runId);
    const eventCounts = {
      exported: sanitized.events.length,
      excluded: sanitized.excluded,
      malformed: sanitized.malformed,
      totalLines: sanitized.totalLines,
    };
    const publicData = derivePublicVerification(data, sanitized.events);
    const summary = buildPublicSummary({ data: publicData, eventCounts, publicEvents: sanitized.events });
    const contents = {
      "events.jsonl": sanitized.events.map((e) => JSON.stringify(e)).join("\n") + (sanitized.events.length ? "\n" : ""),
      "summary.json": JSON.stringify(summary, null, 2) + "\n",
      "morning.md": renderPublicMorning({ data: publicData, summary }),
    };
    assertPublicSafe(Object.values(contents).join("\n"));

    mkdirSync(runsDir, { recursive: true });
    const staging = join(runsDir, `.export-${runId}-tmp-${randomUUID()}`);
    const destination = join(runsDir, runId);
    const write = publishDeps.writeFileSync ?? writeFileSync;
    const remove = publishDeps.rmSync ?? rmSync;
    try {
      mkdirSync(staging, { recursive: true });
      for (const [name, content] of Object.entries(contents)) {
        write(join(staging, name), content);
      }
      const published = publishExportBundle({ staging, destination, runsDir, runId, deps: publishDeps });
      return { exportDir: destination, files: contents, summary, data: publicData, eventCounts, cleanupPending: published.cleanupPending ?? false, backup: published.backup ?? null };
    } finally {
      remove(staging, { recursive: true, force: true });
    }
  });
}
