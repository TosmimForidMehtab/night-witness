import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeRunId } from "../omega/checkpoints.js";
import { loadAuthoringState } from "../omega/receipts.js";
import { parseVerdictDetailed } from "../omega/workflow.js";
import { parseMutationReport } from "../mutation/parse.js";
import { withRunLock } from "../omega/run-lock.js";
import { validateGeneratedTest } from "../tirion/witness.js";
import { avail, escapeMarkdown, fmtCoverage, fmtInt, fmtPct, fmtPp, formatDurationMs, singleLine, statusCell } from "./presentation.js";

export { escapeMarkdown, formatDurationMs };

/**
 * Evidence-based morning report (Milestone D.5.1).
 *
 * Purely offline: reads only persisted artifacts under `.state/<runId>/`
 * (events, evidence, recovery, handoff, mutation reports, receipts,
 * patch, TAP). Never invokes models, workers, scans, or any API.
 *
 * Separation of concerns:
 *   loadRunArtifacts()    — read + parse persisted files (no decisions)
 *   computeReportData()   — validate evidence, derive metrics/decision
 *   renderMorningReport() — deterministic Markdown from computed data
 *   generateMorningReport() — lock + load + compute + atomic write
 *
 * A PROVED overall decision requires consistent critical evidence
 * (well-formed ACCEPT handoff, before/after mutation reports confirming
 * the same fingerprint Survived → Killed, completed receipt for the
 * successful attempt, patch + TAP artifacts, augmented clean passes).
 * Anything less is INCOMPLETE, never an unsupported PROVED.
 */

function readJsonFile(file) {
  if (!existsSync(file)) return { value: undefined, error: null };
  try {
    return { value: JSON.parse(readFileSync(file, "utf8")), error: null };
  } catch (error) {
    return { value: undefined, error };
  }
}

function parseEvents(dir) {
  const file = join(dir, "events.jsonl");
  const events = [];
  let malformed = 0;
  if (!existsSync(file)) return { events, malformed };
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object") events.push(entry);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return { events, malformed };
}

function parseReportFile(file) {
  if (!existsSync(file)) return { raw: undefined, parsed: undefined, error: "missing" };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { raw: undefined, parsed: undefined, error: error.message };
  }
  try {
    return { raw, parsed: parseMutationReport(raw), error: null };
  } catch (error) {
    return { raw, parsed: undefined, error: error.message };
  }
}

/** Load every persisted artifact for one run. Missing/corrupt files are recorded, not thrown. */
export function loadRunArtifacts({ stateDir, runId }) {
  assertSafeRunId(runId);
  const dir = join(stateDir, runId);
  if (!existsSync(dir)) {
    throw new Error(`No run state found for "${runId}" under .state/; nothing to report.`);
  }
  const { events, malformed } = parseEvents(dir);
  const evidenceRead = readJsonFile(join(dir, "evidence.json"));
  const recoveryRead = readJsonFile(join(dir, "recovery.json"));
  const handoffRead = readJsonFile(join(dir, "handoff.json"));

  const names = readdirSync(dir);
  const afterReports = new Map();
  const receipts = [];
  for (const name of names) {
    const afterMatch = /^after-(\d+)\.json$/.exec(name);
    if (afterMatch) {
      const attempt = Number(afterMatch[1]);
      afterReports.set(attempt, { file: name, ...parseReportFile(join(dir, name)) });
      continue;
    }
    const receiptMatch = /^witness-attempt-(\d+)\.json$/.exec(name);
    if (receiptMatch) {
      const read = readJsonFile(join(dir, name));
      receipts.push({ attempt: Number(receiptMatch[1]), file: name, receipt: read.value, error: read.error?.message ?? null });
    }
  }
  receipts.sort((a, b) => a.attempt - b.attempt);

  return {
    runId,
    stateDir,
    dir,
    events,
    malformedEventLines: malformed,
    evidence: evidenceRead.value,
    evidenceError: evidenceRead.error?.message ?? null,
    recovery: recoveryRead.value,
    recoveryError: recoveryRead.error?.message ?? null,
    handoff: handoffRead.value,
    handoffError: handoffRead.error?.message ?? null,
    before: parseReportFile(join(dir, "before.json")),
    afterReports,
    receipts,
    patchText: existsSync(join(dir, "witness.patch")) ? readFileSync(join(dir, "witness.patch"), "utf8") : null,
    tapText: existsSync(join(dir, "assertion.tap")) ? readFileSync(join(dir, "assertion.tap"), "utf8") : null,
    artifacts: {
      patch: existsSync(join(dir, "witness.patch")),
      tap: existsSync(join(dir, "assertion.tap")),
      handoff: existsSync(join(dir, "handoff.json")),
      evidence: existsSync(join(dir, "evidence.json")),
      recovery: existsSync(join(dir, "recovery.json")),
      before: existsSync(join(dir, "before.json")),
      events: existsSync(join(dir, "events.jsonl")),
    },
  };
}

function eventsByAction(events, action) {
  return events.filter((e) => e.action === action);
}

function lastDecisionEvent(events) {
  const decisions = eventsByAction(events, "decision").filter((e) =>
    (e.status === "PROVED" || e.status === "HOLD") &&
    typeof e.ts === "string" && Number.isFinite(Date.parse(e.ts)) && new Date(Date.parse(e.ts)).toISOString() === e.ts);
  return decisions.at(-1) ?? null;
}

/**
 * Map attempt -> clean-suite passes and attempt -> replay event, following
 * sequential prove() events. Tolerates malformed/non-object entries.
 */
function attemptEventMaps(events) {
  const cleanByAttempt = new Map();
  const replayByAttempt = new Map();
  let current = null;
  for (const event of events) {
    if (!event || typeof event !== "object" || typeof event.action !== "string") continue;
    if (Number.isInteger(event.attempt) && (event.action.startsWith("authoring-") || event.action === "attempt-held" || event.action === "tirion")) {
      current = event.attempt;
    }
    if (event.action === "clean" && current !== null && Array.isArray(event.passes)) {
      cleanByAttempt.set(current, event.passes);
    }
    if (event.action === "replay" && current !== null) {
      replayByAttempt.set(current, event);
    }
  }
  return { cleanByAttempt, replayByAttempt };
}

function receiptFor(receipts, attempt) {
  return receipts.find((r) => r.attempt === attempt) ?? null;
}

function selectedInReport(parsed, fingerprint) {
  if (!parsed) return [];
  return parsed.mutations.filter((m) => m.fingerprint === fingerprint);
}

/**
 * Mutations in a report that correspond to the selected survivor: the
 * report's embedded source must equal the evidence source, the
 * fingerprint must match, and the extracted original text must equal
 * the evidence's original expression.
 */
function reportSelection(parsed, raw, evidence) {
  const survivor = evidence?.survivor;
  if (!parsed || !survivor?.fingerprint || typeof evidence.source !== "string") {
    return { sourceOk: false, matches: [], matchesAll: [] };
  }
  const sourceOk = raw?.files?.["src/gate.js"]?.source === evidence.source;
  const matchesAll = selectedInReport(parsed, survivor.fingerprint);
  const matches = sourceOk ? matchesAll.filter((m) =>
    m.original === survivor.original &&
    m.replacement === survivor.replacement &&
    m.mutator === survivor.mutator &&
    m.file === survivor.file &&
    m.line === survivor.line &&
    m.column === survivor.column) : [];
  return { sourceOk, matches, matchesAll };
}

function buildExpectedPatch(filename, contentText) {
  const contentLines = String(contentText).trimEnd().split("\n");
  return [
    `diff --git a/${filename} b/${filename}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${filename}`,
    `@@ -0,0 +1,${contentLines.length} @@`,
    ...contentLines.map((line) => `+${line}`),
    "",
  ].join("\n");
}

/** Extract the new-file content from a witness patch, or null when malformed. */
function patchContent(patchText, filename) {
  if (typeof patchText !== "string") return null;
  const lines = patchText.split("\n");
  if (lines[0] !== `diff --git a/${filename} b/${filename}`) return null;
  if (lines[1] !== "new file mode 100644" || lines[2] !== "--- /dev/null" || lines[3] !== `+++ b/${filename}`) return null;
  const header = /^@@ -0,0 \+1,(\d+) @@$/.exec(lines[4] ?? "");
  if (!header) return null;
  let body = lines.slice(5);
  if (body.at(-1) === "") body = body.slice(0, -1);
  if (body.length !== Number(header[1])) return null;
  if (body.some((line) => !line.startsWith("+"))) return null;
  return body.map((line) => line.slice(1)).join("\n") + "\n";
}

/**
 * Validate evidence and compute the deterministic report model.
 * `overall` is PROVED only when every critical check for the recorded
 * PROVED decision holds; a recorded HOLD stays HOLD; anything else
 * (no decision, or PROVED with inconsistent/missing critical evidence)
 * is INCOMPLETE with the specific issues listed.
 */
export function computeReportData(loaded) {
  const { runId, events, evidence, recovery, handoff } = loaded;
  const survivor = evidence?.survivor && typeof evidence.survivor === "object" ? evidence.survivor : null;
  const fingerprint = survivor?.fingerprint ?? recovery?.fingerprint ?? null;
  const decisionEvent = lastDecisionEvent(events);
  const critical = [];
  const legacyLimitations = [];
  const tirionEventCount = eventsByAction(events, "tirion").length;
  const legacy = loaded.receipts.length === 0 && tirionEventCount > 0;
  if (legacy) {
    legacyLimitations.push("no durable witness receipts found (legacy Milestone C evidence); authoring provenance comes from legacy tirion events only");
  }

  if (!evidence || !survivor?.fingerprint) critical.push("evidence.json missing or lacks the selected survivor");
  if (!decisionEvent) critical.push("no terminal decision recorded in events.jsonl");

  // Successful verification attempt: the attempt whose after-report kills
  // exactly the selected fingerprint (exactly one such attempt expected),
  // with source/original correspondence to the evidence.
  const killingAttempts = [];
  for (const [attempt, after] of [...loaded.afterReports.entries()].sort((a, b) => a[0] - b[0])) {
    if (!after.parsed || !fingerprint || !evidence) continue;
    const { matches } = reportSelection(after.parsed, after.raw, evidence);
    if (matches.length === 1 && matches[0].status === "Killed" && !after.parsed.holds.length && !after.parsed.counts.Pending) {
      killingAttempts.push(attempt);
    }
  }
  const successfulAttempt = killingAttempts.length === 1 ? killingAttempts[0] : null;
  const after = successfulAttempt !== null ? loaded.afterReports.get(successfulAttempt) : null;

  const { cleanByAttempt, replayByAttempt } = attemptEventMaps(events);
  const beforeSelection = loaded.before.parsed && evidence
    ? reportSelection(loaded.before.parsed, loaded.before.raw, evidence)
    : null;
  const beforeStatus = beforeSelection?.sourceOk && beforeSelection.matches.length === 1 && beforeSelection.matches[0].status === "Survived"
    ? "Survived"
    : null;
  const afterSelection = successfulAttempt !== null && evidence
    ? reportSelection(after.parsed, after.raw, evidence)
    : null;
  const afterStatus = afterSelection?.sourceOk && afterSelection.matches.length === 1 && afterSelection.matches[0].status === "Killed"
    ? "Killed"
    : null;
  let replayValidated = false;
  const baselineEvent = eventsByAction(events, "baseline")[0] ?? null;
  const baselinePasses = Number.isInteger(recovery?.baselinePasses)
    ? recovery.baselinePasses
    : (Number.isInteger(baselineEvent?.passes) ? baselineEvent.passes : null);
  const augmentedPasses = successfulAttempt !== null ? (cleanByAttempt.get(successfulAttempt) ?? null) : null;

  if (decisionEvent?.status === "PROVED") {
    if (legacy) {
      critical.push("legacy evidence limitation: no durable witness receipts; an independently verified PROVED is unavailable for this run");
    }
    if (Number.isInteger(recovery?.baselinePasses) && Number.isInteger(baselineEvent?.passes) && recovery.baselinePasses !== baselineEvent.passes) {
      critical.push(`Baseline pass count mismatch: recovery recorded ${recovery.baselinePasses}, saved baseline evidence shows ${baselineEvent.passes}`);
    }
    const sonarGate = evidence?.sonar?.gate;
    const sonarEvent = eventsByAction(events, "sonar")[0] ?? null;
    if (!sonarGate) {
      critical.push("SonarQube gate evidence missing");
    } else if (sonarGate !== "OK") {
      critical.push(`SonarQube gate is ${sonarGate} (not OK); the patch is not review-ready`);
    }
    if (sonarEvent && sonarGate && sonarEvent.gate !== sonarGate) {
      critical.push(`SonarQube gate evidence contradicts the recorded sonar event (${sonarEvent.gate} vs evidence ${sonarGate})`);
    }
    if (!fingerprint) {
      critical.push("selected mutation fingerprint unavailable");
    } else {
      if (!loaded.before.parsed) {
        critical.push(`before.json baseline report missing or unreadable${loaded.before.error ? ` (${loaded.before.error})` : ""}`);
      } else if (!beforeSelection?.sourceOk) {
        critical.push("before report source does not match evidence source");
      } else if (beforeSelection.matchesAll.length !== 1) {
        critical.push(`before report contains ${beforeSelection.matchesAll.length} selected mutation(s), expected exactly once`);
      } else if (beforeSelection.matches.length !== 1 || beforeSelection.matches[0].status !== "Survived") {
        critical.push(`before report does not confirm exactly one Survived selected mutation (found ${beforeSelection.matches.length}, statuses ${beforeSelection.matches.map((m) => m.status).join(",") || "none"})`);
      } else if (loaded.before.parsed.holds.length || loaded.before.parsed.counts.Pending) {
        critical.push("before report is incomplete (holds or pending mutants)");
      }
      let receiptTest = null;
      const expectedFilename = survivor ? `test/witness-${survivor.line}-${survivor.column}.test.js` : null;
      if (successfulAttempt === null) {
        critical.push(killingAttempts.length > 1
          ? `multiple after-reports (${killingAttempts.join(", ")}) kill the selected mutation; successful attempt is ambiguous`
          : "no after-report confirms the selected mutation was killed");
      } else {
        if (!legacy) {
          const receipt = receiptFor(loaded.receipts, successfulAttempt);
          if (!receipt?.receipt || receipt.receipt.status !== "completed") {
            critical.push(`no completed witness receipt for successful attempt ${successfulAttempt}`);
          } else {
            try {
              const state = loadAuthoringState(loaded.stateDir, {
                runId,
                sha: evidence.sha,
                fingerprint,
                attempt: successfulAttempt,
                filename: expectedFilename,
              });
              if (state.kind !== "completed") critical.push(`witness receipt for attempt ${successfulAttempt} is ${state.kind}, not completed`);
              else receiptTest = state.test;
            } catch (error) {
              critical.push(`persisted witness receipt for attempt ${successfulAttempt} is inconsistent: ${error.message}`);
            }
          }
        }
        if (!Array.isArray(augmentedPasses) || augmentedPasses.length !== 2 || baselinePasses === null ||
            augmentedPasses.some((n) => !Number.isInteger(n) || n <= 0 || n !== baselinePasses + 1)) {
          critical.push("augmented clean-suite passes are not exactly two results equal to baseline + 1 for the successful attempt");
        }
        const replayEvent = replayByAttempt.get(successfulAttempt);
        replayValidated = replayEvent?.original === "pass" && replayEvent?.altered === "ERR_ASSERTION";
        if (!replayValidated) {
          critical.push(`no successful replay event for attempt ${successfulAttempt} with original="pass" and altered="ERR_ASSERTION"`);
        }
      }
      if (!loaded.artifacts.patch) {
        critical.push("witness.patch is missing");
      } else if (receiptTest !== null) {
        if (loaded.patchText !== buildExpectedPatch(expectedFilename, receiptTest)) {
          critical.push("witness.patch does not match the completed receipt's validated witness content");
        }
      } else if (legacy) {
        const content = patchContent(loaded.patchText, expectedFilename);
        if (content === null) {
          critical.push("witness.patch is malformed or does not target the expected witness filename");
        } else {
          try {
            validateGeneratedTest(content);
          } catch (error) {
            critical.push(`witness.patch content is invalid: ${error.message}`);
          }
        }
      }
      if (!loaded.artifacts.tap) {
        critical.push("assertion.tap is missing");
      } else {
        const failLines = [...String(loaded.tapText ?? "").matchAll(/^# fail (\d+)\s*$/gm)];
        const tapOk = String(loaded.tapText ?? "").includes("ERR_ASSERTION") && failLines.length === 1 && failLines[0][1] === "1";
        if (!tapOk) critical.push("assertion.tap does not show exactly one ERR_ASSERTION failure");
      }
    }
    if (!handoff || typeof handoff !== "object") {
      critical.push("handoff.json missing or unreadable");
    } else {
      const detailed = parseVerdictDetailed(handoff.verdict);
      if (!detailed.wellFormed || detailed.verdict !== "ACCEPT") {
        critical.push(`handoff verdict is not a well-formed ACCEPT (${detailed.problems.join("; ") || "empty"})`);
      }
      if (typeof handoff.claim !== "string" || handoff.claim.trim() === "") critical.push("handoff claim is empty");
    }
  }

  const overall = decisionEvent?.status === "PROVED" && critical.length === 0
    ? "PROVED"
    : decisionEvent?.status === "HOLD"
      ? "HOLD"
      : "INCOMPLETE";

  const firstTs = events.find((e) => typeof e.ts === "string")?.ts ?? null;
  const lastTs = [...events].reverse().find((e) => typeof e.ts === "string")?.ts ?? null;
  const startMs = firstTs ? Date.parse(firstTs) : Number.NaN;
  const endMs = lastTs ? Date.parse(lastTs) : Number.NaN;
  const elapsedMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null;

  const beforeScore = loaded.before.parsed?.mutationScore ?? null;
  const afterScore = after?.parsed?.mutationScore ?? null;
  const improvementPp = Number.isFinite(beforeScore) && Number.isFinite(afterScore) ? (afterScore - beforeScore) * 100 : null;

  const receiptCounts = { completed: 0, failed: 0, intent: 0, corrupt: 0 };
  for (const r of loaded.receipts) {
    if (r.error || !r.receipt) receiptCounts.corrupt += 1;
    else if (r.receipt.status === "completed") receiptCounts.completed += 1;
    else if (r.receipt.status === "failed") receiptCounts.failed += 1;
    else if (r.receipt.status === "intent") receiptCounts.intent += 1;
    else receiptCounts.corrupt += 1;
  }

  return {
    runId,
    overall,
    criticalIssues: overall === "INCOMPLETE" ? critical : [],
    decisionReason: decisionEvent?.reason ?? null,
    recordedDecision: decisionEvent?.status ?? null,
    sourceSha: evidence?.sha ?? recovery?.sha ?? events.find((e) => typeof e.sha === "string")?.sha ?? null,
    runnerRevision: recovery?.runnerRevision ?? events.find((e) => e.action === "start")?.runner ?? null,
    startTs: firstTs,
    endTs: lastTs,
    elapsedMs,
    sonarGate: evidence?.sonar?.gate ?? null,
    sonarCoverage: evidence?.sonar?.coverage ?? null,
    baselinePasses,
    augmentedPasses,
    successfulAttempt,
    beforeScore: Number.isFinite(beforeScore) ? beforeScore : null,
    afterScore: Number.isFinite(afterScore) ? afterScore : null,
    improvementPp,
    detectedBefore: loaded.before.parsed?.totalDetected ?? null,
    detectedAfter: after?.parsed?.totalDetected ?? null,
    beforeSurvivors: loaded.before.parsed ? loaded.before.parsed.survivors.length : null,
    remainingSurvivors: after?.parsed ? after.parsed.survivors.length : null,
    tirionAttempts: loaded.receipts.length > 0 ? loaded.receipts.length : tirionEventCount,
    receiptCounts,
    workerInvocationsConfirmed: legacy ? tirionEventCount : receiptCounts.completed + receiptCounts.failed,
    recoveryAttempts: eventsByAction(events, "resume-started").length,
    recoveriesCompleted: eventsByAction(events, "resume-completed").length,
    authoringReused: eventsByAction(events, "authoring-reused").length,
    baselineReused: eventsByAction(events, "baseline-reused").length > 0,
    rejectedEvents: events.filter((e) => ["resume-rejected", "baseline-rejected", "authoring-uncertain"].includes(e.action)),
    checkpointPhases: eventsByAction(events, "checkpoint-restored").map((e) => e.phase).filter((p) => typeof p === "string"),
    survivor,
    claim: typeof handoff?.claim === "string" ? handoff.claim : null,
    verdictText: typeof handoff?.verdict === "string" ? handoff.verdict : null,
    artifacts: loaded.artifacts,
    afterFiles: [...loaded.afterReports.values()].map((a) => a.file).sort(compareAfterFiles),
    receiptFiles: loaded.receipts.map((r) => r.file),
    eventsCount: events.length,
    replayRecorded: events.some((e) => e.action === "replay"),
    beforeStatus,
    afterStatus,
    replayValidated,
    replayState: replayValidated ? "validated" : (successfulAttempt !== null && replayByAttempt.has(successfulAttempt) ? "invalid" : "missing"),
    legacy,
    legacyLimitations,
    malformedEventLines: loaded.malformedEventLines ?? 0,
  };
}

function claimField(claim, label) {
  if (typeof claim !== "string") return null;
  for (const line of claim.split(/\r?\n/)) {
    const match = new RegExp(`^${label}:\\s*(.*)$`).exec(line.trim());
    if (match && match[1].trim() !== "") return match[1].trim();
  }
  return null;
}

/**
 * Deterministic ordering for `after-N.json` report filenames: numeric by
 * attempt N (so after-2 sorts before after-10), with code-unit order as a
 * deterministic fallback for equal or non-matching names.
 */
export function compareAfterFiles(a, b) {
  const numA = /^after-(\d+)\.json$/.exec(a)?.[1];
  const numB = /^after-(\d+)\.json$/.exec(b)?.[1];
  if (numA !== undefined && numB !== undefined) {
    const diff = Number(numA) - Number(numB);
    if (diff !== 0) return diff;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function reasonLine(verdictText) {
  if (typeof verdictText !== "string") return null;
  for (const rawLine of verdictText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("REASON:")) continue;
    const reason = line.slice("REASON:".length).trim();
    if (reason !== "") return reason;
  }
  return null;
}

function headlineFor(data) {
  if (data.overall === "PROVED") return data.artifacts?.patch ? "Review the witness patch — it catches the selected mutation." : "The selected mutation is verified killed, but no patch artifact is available for review.";
  if (data.overall === "HOLD") return `Hold for human review${data.decisionReason ? `: ${singleLine(data.decisionReason)}` : "."}`;
  return `Incomplete evidence: ${singleLine(data.criticalIssues[0] ?? "no terminal decision recorded")}.`;
}

function findingLine(data) {
  const s = data.survivor;
  if (!s || typeof s.fingerprint !== "string") return "Unavailable — selected mutation evidence is missing.";
  const where = [s.file, s.line, s.column].filter((v) => v !== undefined && v !== null).join(":");
  const parts = [];
  if (where) parts.push(`\`${escapeMarkdown(singleLine(where, 120))}\``);
  if (s.mutator) parts.push(escapeMarkdown(singleLine(s.mutator, 80)));
  if (s.original !== undefined && s.replacement !== undefined) {
    parts.push(`\`${escapeMarkdown(singleLine(s.original, 120))}\` → \`${escapeMarkdown(singleLine(s.replacement, 120))}\``);
  }
  return `${parts.join(" — ")}${data.beforeStatus === "Survived" ? " survived the existing suite." : " (survival not confirmed in baseline evidence)."}`;
}

/** Render the deterministic GitHub-flavored Markdown morning report. */
export function renderMorningReport(data) {
  const s = data.survivor ?? {};
  const detailed = data.verdictText ? parseVerdictDetailed(data.verdictText) : null;
  const verdictLabel = !detailed ? "Unavailable" : detailed.wellFormed ? detailed.verdict : `Malformed (treated as HOLD)`;
  const behavior = (claimField(data.claim, "BEHAVIOR") ?? singleLine(data.claim ?? "", 240)) || null;
  const input = claimField(data.claim, "INPUT");
  const expected = claimField(data.claim, "EXPECTED");
  const why = claimField(data.claim, "WHY");
  const reason = reasonLine(data.verdictText);
  const augmented = Array.isArray(data.augmentedPasses) ? data.augmentedPasses.map(fmtInt).join(", then ") : null;
  const remainingText = Number.isInteger(data.remainingSurvivors)
    ? (data.remainingSurvivors > 0
      ? `${data.remainingSurvivors} mutation(s) still survive in the after-witness scan — additional findings still require investigation. Successful verification of the selected mutation is not complete mutation coverage.`
      : "No surviving mutations remain in the after-witness scan — human review of the patch remains.")
    : "Remaining survivors are Unavailable — human review of the patch remains.";

  const reportDate = typeof data.startTs === "string" && /^\d{4}-\d{2}-\d{2}/.test(data.startTs) ? data.startTs.slice(0, 10) : null;
  const alertKind = data.overall === "PROVED" ? "IMPORTANT" : data.overall === "HOLD" ? "WARNING" : "CAUTION";
  const alertTitle = data.overall === "PROVED"
    ? "**Verified: a regression test is ready for human review.**"
    : data.overall === "HOLD"
      ? "**Hold: a specific issue requires attention before proceeding.**"
      : "**Incomplete evidence: this run cannot be independently verified yet.**";
  const lines = [];
  lines.push("# 🌙 Night Witness", "");
  lines.push(`## Morning Report${reportDate ? ` — ${reportDate}` : ""}`, "");
  lines.push(`> [!${alertKind}]`, `> ${alertTitle}`, `> ${escapeMarkdown(headlineFor(data))}`, "");
  lines.push(`- **Verified decision:** ${data.overall}`);
  if (data.recordedDecision && data.recordedDecision !== data.overall) lines.push(`- **Recorded decision:** ${escapeMarkdown(data.recordedDecision)}`);
  lines.push(`- **Most important finding:** ${findingLine(data)}`);
  lines.push(`- **Recommended human action:** ${data.overall === "PROVED"
    ? (data.artifacts.patch ? "Review `witness.patch` below and submit it through your own PR process if satisfied. Night Witness never merges automatically." : "Regenerate or locate the missing patch artifact before submitting anything. Night Witness never merges automatically.")
    : data.overall === "HOLD"
      ? `Resolve this first: ${avail(data.decisionReason)}`
      : `Supply or regenerate the missing evidence (${data.criticalIssues.map((i) => escapeMarkdown(i)).join("; ")}), then rerun this report.`}`);
  lines.push(`- **Reviewable patch:** ${data.artifacts.patch ? "Available — [witness.patch](witness.patch)" : "Not available"}`);
  lines.push(`- **Source revision:** ${avail(data.sourceSha)}`);
  lines.push(`- **Run ID:** \`${escapeMarkdown(data.runId)}\``);
  lines.push(`- **Key metrics:** Mutation score ${fmtPct(data.beforeScore)} → ${fmtPct(data.afterScore)} (${fmtPp(data.improvementPp)}) · Detected ${fmtInt(data.detectedBefore)} → ${fmtInt(data.detectedAfter)} · SonarQube coverage ${fmtCoverage(data.sonarCoverage)}`);
  lines.push("");

  const passingChange = data.baselinePasses !== null && Array.isArray(data.augmentedPasses) && data.augmentedPasses.length === 2 && data.augmentedPasses.every((n) => n === data.baselinePasses + 1) ? "+1 test (both runs)" : "Unavailable";
  const detectedChange = Number.isInteger(data.detectedBefore) && Number.isInteger(data.detectedAfter) ? (data.detectedAfter - data.detectedBefore > 0 ? `+${data.detectedAfter - data.detectedBefore}` : String(data.detectedAfter - data.detectedBefore)) : "Unavailable";
  const survivorsChange = Number.isInteger(data.beforeSurvivors) && Number.isInteger(data.remainingSurvivors) ? (data.remainingSurvivors - data.beforeSurvivors < 0 ? `−${data.beforeSurvivors - data.remainingSurvivors}` : String(data.remainingSurvivors - data.beforeSurvivors)) : "Unavailable";
  lines.push("### ⚡ Before / After Impact", "");
  lines.push("This run is a single reported case, not an overnight run; the table compares the recorded baseline with the recorded after-witness evidence.", "");
  lines.push("| Metric | Before | With witness | Change |", "| --- | --- | --- | --- |");
  lines.push(`| Passing tests | ${fmtInt(data.baselinePasses)} | ${augmented ? escapeMarkdown(augmented) : "Unavailable"} | ${passingChange} |`);
  lines.push(`| Detected mutations | ${fmtInt(data.detectedBefore)} | ${fmtInt(data.detectedAfter)} | ${detectedChange} |`);
  lines.push(`| Surviving mutations | ${fmtInt(data.beforeSurvivors)} | ${fmtInt(data.remainingSurvivors)} | ${survivorsChange} |`);
  lines.push(`| Mutation score | ${fmtPct(data.beforeScore)} | ${fmtPct(data.afterScore)} | ${fmtPp(data.improvementPp)} |`);
  lines.push(`| Selected mutation | ${data.beforeStatus ?? "Unavailable"} | ${data.afterStatus ?? "Unavailable"} | ${data.beforeStatus && data.afterStatus ? `${escapeMarkdown(data.beforeStatus)} → ${escapeMarkdown(data.afterStatus)}` : "Unavailable"} |`);
  lines.push(`| SonarQube coverage (single snapshot) | ${fmtCoverage(data.sonarCoverage)} | — | — |`);
  lines.push("");
  lines.push("Coverage measures lines exercised; mutation testing measures whether assertions would catch a change. SonarQube coverage above is one snapshot from the run evidence, not a before/after pair.");
  if (typeof data.sonarCoverage === "number" && data.sonarCoverage >= 80 && data.beforeStatus === "Survived") {
    lines.push("", `> ⚠️ High line coverage (${fmtCoverage(data.sonarCoverage)}) coexisted with a surviving mutation — the code was exercised, but no assertion distinguished \`${escapeMarkdown(singleLine(s.original ?? "", 120))}\` from \`${escapeMarkdown(singleLine(s.replacement ?? "", 120))}\`.`);
  }
  lines.push("", "<details>", "<summary>Run details</summary>", "");
  lines.push(`- **Run ID:** \`${escapeMarkdown(data.runId)}\``);
  lines.push(`- **Source commit:** ${avail(data.sourceSha)}`);
  lines.push(`- **Runner revision:** ${avail(data.runnerRevision)}`);
  lines.push(`- **Start (UTC):** ${avail(data.startTs)}`);
  lines.push(`- **End (UTC):** ${avail(data.endTs)}`);
  lines.push(`- **Elapsed wall-clock:** ${formatDurationMs(data.elapsedMs)}`);
  lines.push(`- **SonarQube gate:** ${avail(data.sonarGate, (v) => escapeMarkdown(singleLine(v, 80)))}`);
  lines.push(`- **Tirion authoring attempts:** ${fmtInt(data.tirionAttempts)}`);
  lines.push("</details>");
  lines.push("");

  lines.push("### 🔍 What Your Tests Missed", "");
  lines.push(`- **File:** ${avail(s.file, (v) => `\`${escapeMarkdown(singleLine(v, 160))}\``)}`);
  lines.push(`- **Location:** ${s.line !== undefined || s.column !== undefined ? escapeMarkdown([s.line, s.column].filter((v) => v !== undefined && v !== null).join(":")) : "Unavailable"}`);
  lines.push(`- **Mutation operator:** ${avail(s.mutator, (v) => escapeMarkdown(singleLine(v, 100)))}`);
  lines.push(`- **Original:** \`${escapeMarkdown(singleLine(s.original ?? "", 200))}\``);
  lines.push(`- **Altered:** \`${escapeMarkdown(singleLine(s.replacement ?? "", 200))}\``);
  lines.push(`- **Behavior at risk (Scout):** ${avail(behavior, (v) => escapeMarkdown(singleLine(v, 300)))}`);
  if (input) lines.push(`- **Distinguishing input:** \`${escapeMarkdown(singleLine(input, 300))}\``);
  if (expected) lines.push(`- **Expected result:** ${escapeMarkdown(singleLine(expected, 300))}`);
  lines.push(`- **Examiner verdict:** ${escapeMarkdown(verdictLabel)}`);
  lines.push(`- **Examiner reasoning:** ${avail(reason, (v) => escapeMarkdown(singleLine(v, 300)))}`);
  lines.push(`- **Why the proposed assertion matters:** ${avail(why, (v) => escapeMarkdown(singleLine(v, 300)))}`);
  lines.push(`- **Why the existing tests missed it:** ${data.beforeStatus === "Survived" ? `The existing suite passed on the altered code, so no assertion distinguished \`${escapeMarkdown(singleLine(s.original ?? "", 200))}\` from \`${escapeMarkdown(singleLine(s.replacement ?? "", 200))}\`.` : "Unavailable — survival was not confirmed in baseline evidence."}`);
  lines.push(`- **How the proposed test detects it:** ${data.replayValidated ? "Independent replay confirmed the witness passes on the original source and fails by assertion (`ERR_ASSERTION`) on the altered source." : "Unavailable — no validated replay confirms the original/altered contrast."}`);
  lines.push(`- **What remains unresolved:** ${data.overall === "PROVED" ? remainingText : data.overall === "HOLD" ? avail(data.decisionReason) : escapeMarkdown(data.criticalIssues[0] ?? "missing evidence")}`);
  lines.push("");

  const tirionOutcome = data.receiptCounts.completed > 0 ? `${data.receiptCounts.completed} completed receipt(s)` : data.receiptCounts.failed > 0 ? `${data.receiptCounts.failed} failed attempt(s)` : data.receiptCounts.intent > 0 ? `${data.receiptCounts.intent} uncertain intent(s)` : "Unavailable";
  const sonarOutcome = data.sonarGate !== null || data.sonarCoverage !== null ? `Gate ${avail(data.sonarGate, (v) => escapeMarkdown(singleLine(v, 80)))} · Coverage ${fmtCoverage(data.sonarCoverage)}` : "Unavailable";
  const strykerOutcome = Number.isInteger(data.detectedBefore) ? `Baseline: ${data.detectedBefore} detected, ${fmtInt(data.beforeSurvivors)} surviving (score ${fmtPct(data.beforeScore)})` : "Unavailable";
  lines.push("### 🤝 How the Agents Worked Together", "");
  lines.push("| Component | Responsibility | Actual outcome |", "| --- | --- | --- |");
  lines.push(`| SonarQube | Supply gate/coverage evidence for ranking | ${sonarOutcome} |`);
  lines.push(`| Stryker | Mutate the source and run the suite per mutant | ${strykerOutcome} |`);
  lines.push(`| Omega Scout | Identify behavior at risk and a distinguishing input | ${data.claim ? "Claim recorded in handoff" : "Unavailable — no claim evidence"} |`);
  lines.push(`| Omega Examiner | Independently check Scout's claim against source and evidence | ${escapeMarkdown(verdictLabel)} |`);
  lines.push(`| Tirion | Author the witness test in an isolated scratch copy | ${tirionOutcome} |`);
  lines.push(`| Independent verification | Replay, clean suite, and re-scan outside the worker | ${data.replayValidated ? "Replay validated" : "Unavailable — no validated replay"}${data.afterStatus === "Killed" ? " · after-scan killed the selected mutation" : ""} |`);
  lines.push("| Human review | Approve, revise, or reject the patch | Required — nothing merges automatically |");
  lines.push("");

  const augmentedValid = data.baselinePasses !== null && Array.isArray(data.augmentedPasses) && data.augmentedPasses.length === 2 && data.augmentedPasses.every((n) => Number.isInteger(n) && n === data.baselinePasses + 1);
  const examinerState = !detailed ? "unavailable" : !detailed.wellFormed ? "attention" : detailed.verdict === "ACCEPT" ? "passed" : detailed.verdict === "HOLD" ? "failed" : "attention";
  lines.push("### ✅ Verification", "");
  lines.push("| Check | Result |", "| --- | --- |");
  lines.push(`| Baseline suite | ${data.baselinePasses === null ? statusCell("unavailable") : statusCell("passed", `${fmtInt(data.baselinePasses)} passing`)} |`);
  lines.push(`| Selected mutation survived baseline | ${data.beforeStatus === "Survived" ? statusCell("confirmed", "survived the existing suite") : data.beforeStatus ? statusCell("failed", `status: ${escapeMarkdown(data.beforeStatus)}`) : statusCell("unavailable")} |`);
  lines.push(`| Examiner acceptance | ${statusCell(examinerState, examinerState === "attention" ? "malformed verdict treated as HOLD" : escapeMarkdown(verdictLabel))} |`);
  lines.push(`| Witness authoring | ${data.receiptCounts.completed > 0 ? statusCell("passed", `${data.receiptCounts.completed} completed receipt(s)`) : data.receiptCounts.failed > 0 ? statusCell("failed", `${data.receiptCounts.failed} failed attempt(s)`) : data.receiptCounts.intent > 0 ? statusCell("attention", `${data.receiptCounts.intent} uncertain intent(s)`) : statusCell("unavailable")} |`);
  lines.push(`| Witness passes on original code | ${data.replayState === "validated" ? statusCell("passed", "replay on original source") : data.replayState === "invalid" ? statusCell("failed", "replay event present but not validated") : statusCell("unavailable")} |`);
  lines.push(`| Witness fails by assertion on altered code | ${data.replayState === "validated" ? statusCell("passed", "ERR_ASSERTION on altered source") : data.replayState === "invalid" ? statusCell("failed", "replay event present but not validated") : statusCell("unavailable")} |`);
  lines.push(`| Two augmented clean-suite runs | ${augmentedValid ? statusCell("passed", `${escapeMarkdown(augmented)} passing`) : Array.isArray(data.augmentedPasses) ? statusCell("failed", "recorded runs do not match baseline + 1 twice") : statusCell("unavailable")} |`);
  lines.push(`| Identical mutation killed | ${data.afterStatus === "Killed" ? statusCell("passed", "killed in after-witness scan") : data.afterStatus ? statusCell("failed", `status: ${escapeMarkdown(data.afterStatus)}`) : statusCell("unavailable")} |`);
  lines.push(`| Verified patch available | ${data.artifacts.patch ? (data.overall === "PROVED" ? statusCell("passed", "[witness.patch](witness.patch)") : statusCell("attention", "patch file present but decision is not PROVED")) : statusCell("unavailable", "not available")} |`);
  lines.push(`| Final deterministic verification | ${data.overall === "PROVED" ? statusCell("passed", "PROVED") : data.overall === "HOLD" ? statusCell("failed", `HOLD — ${avail(data.decisionReason)}`) : statusCell("failed", "INCOMPLETE — missing or contradictory evidence")} |`);
  lines.push("");

  lines.push("### 🛟 Recovery and Reliability", "");
  const rejectedRecovery = data.rejectedEvents.filter((e) => e.action === "resume-rejected").length;
  lines.push(`- **Recovery occurred:** ${data.recoveriesCompleted > 0 ? `Yes (${fmtInt(data.recoveriesCompleted)} completed)` : data.recoveryAttempts > 0 ? "Attempted — not completed" : "No"}`);
  lines.push(`- **Rejected recovery attempts:** ${fmtInt(rejectedRecovery)}`);
  lines.push(`- **Resume attempts / completed recoveries:** ${fmtInt(data.recoveryAttempts)} / ${fmtInt(data.recoveriesCompleted)}`);
  lines.push(`- **Checkpoint phases restored:** ${data.checkpointPhases.length ? data.checkpointPhases.map((p) => escapeMarkdown(p)).join(", ") : "None recorded"}`);
  lines.push(`- **Persisted witness reuse events:** ${fmtInt(data.authoringReused)}`);
  lines.push(`- **Baseline evidence reused:** ${data.baselineReused ? "Yes" : "No"}`);
  lines.push(`- **Confirmed worker invocations:** ${fmtInt(data.workerInvocationsConfirmed)} (completed ${fmtInt(data.receiptCounts.completed)}, failed ${fmtInt(data.receiptCounts.failed)}); uncertain intents: ${fmtInt(data.receiptCounts.intent)}`);
  lines.push(`- **Completed work demonstrably reused:** ${data.authoringReused > 0 || data.baselineReused ? "Yes" : "No recorded reuse"}`);
  if (data.authoringReused > 0) lines.push("- ✅ Completed Tirion authoring was reused without repeating the worker invocation.");
  lines.push(`- **Elapsed wall-clock duration:** ${formatDurationMs(data.elapsedMs)}`);
  if (data.rejectedEvents.length) {
    lines.push("", "<details>", "<summary>Rejected attempts (secondary detail)</summary>", "");
    for (const event of data.rejectedEvents.slice(-5)) {
      lines.push(`- \`${escapeMarkdown(event.action)}\`: ${escapeMarkdown(singleLine(event.reason ?? "", 200))}`);
    }
    lines.push("</details>");
  } else {
    lines.push("- **Rejected attempts:** None recorded");
  }
  if (data.malformedEventLines > 0) {
    lines.push(`- **Malformed event lines ignored:** ${data.malformedEventLines}`);
  }
  lines.push("- Elapsed time above is wall-clock between the first and last recorded events; it does not by itself prove uninterrupted unattended execution.");
  lines.push("");

  lines.push("### 👉 Your Next Action", "");
  if (data.overall === "PROVED") {
    lines.push(data.artifacts.patch ? "Review [witness.patch](witness.patch) and the evidence above. If satisfied, apply it through your own branch/PR process and let normal review and CI decide. Night Witness never merges automatically." : "Review the evidence above. No patch artifact is available in this run — regenerate it before merging anything. Night Witness never merges automatically.");
  } else if (data.overall === "HOLD") {
    lines.push(`Resolve the recorded hold before proceeding: ${avail(data.decisionReason)}. Do not merge anything from this run until a human has reviewed the cause.`);
  } else {
    lines.push("This report is INCOMPLETE — do not treat the run as proved. Missing or contradictory evidence:");
    for (const issue of data.criticalIssues) lines.push(`- ${escapeMarkdown(issue)}`);
    lines.push("", "Regenerate the missing evidence (valid baseline/after reports, handoff, patch/TAP artifacts) or rerun the run, then regenerate this report.");
  }
  lines.push("");

  lines.push("### 📎 Evidence", "");
  const links = [];
  if (data.artifacts.patch) links.push(["witness.patch", "witness.patch"]);
  if (data.artifacts.tap) links.push(["assertion.tap", "assertion.tap"]);
  if (data.artifacts.before) links.push(["before.json (baseline mutation report)", "before.json"]);
  for (const file of data.afterFiles) links.push([`${file} (after-witness mutation report)`, file]);
  if (data.artifacts.handoff) links.push(["handoff.json", "handoff.json"]);
  if (data.artifacts.evidence) links.push(["evidence.json", "evidence.json"]);
  if (data.artifacts.recovery) links.push(["recovery.json", "recovery.json"]);
  for (const file of data.receiptFiles) links.push([file, file]);
  if (data.artifacts.events) links.push(["events.jsonl (event history)", "events.jsonl"]);
  if (links.length === 0) lines.push("- Unavailable — no evidence artifacts were found for this run.");
  else for (const [label, href] of links) lines.push(`- [${escapeMarkdown(label)}](${href})`);
  for (const limitation of data.legacyLimitations ?? []) {
    lines.push(`- **Legacy evidence limitation:** ${escapeMarkdown(limitation)}`);
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Generate `.state/<runId>/morning.md` under the run lock. Refuses when
 * another runner holds the lock; never modifies source evidence. The
 * rendered output is deterministic for unchanged evidence (atomic
 * tmp+rename write, no generation timestamp).
 */
export async function generateMorningReport({ stateDir, runId } = {}) {
  assertSafeRunId(runId);
  const dir = join(stateDir, runId);
  if (!existsSync(dir)) {
    throw new Error(`No run state found for "${runId}" under .state/; nothing to report.`);
  }
  return withRunLock(stateDir, runId, async () => {
    const loaded = loadRunArtifacts({ stateDir, runId });
    const data = computeReportData(loaded);
    const markdown = renderMorningReport(data);
    const reportPath = join(dir, "morning.md");
    const tmp = `${reportPath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(tmp, markdown);
      renameSync(tmp, reportPath);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
      throw error;
    }
    return { reportPath, markdown, data };
  });
}


