import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { runOnce, resumeOnce } from "../src/once.js";
import { main } from "../src/cli.js";
import { acquireRunLock } from "../src/omega/run-lock.js";
import { parseMutationReport } from "../src/mutation/parse.js";
import {
  compareAfterFiles,
  escapeMarkdown,
  formatDurationMs,
  generateMorningReport,
  loadRunArtifacts,
  computeReportData,
  renderMorningReport,
} from "../src/report/morning.js";

// Offline report tests: genuine runOnce/resumeOnce fixtures produce the
// persisted artifacts; generation itself is pure file reading + rendering.

const SOURCE = 'export function evaluateGate() { return { allowed: true, reason: "ok" }; }\n';
const COLUMN = SOURCE.indexOf("true") + 1;
const FILENAME = `test/witness-1-${COLUMN}.test.js`;
const SCOUT_TEXT = "BEHAVIOR: fixture allows requests";
const ACCEPT_TEXT = "VERDICT: ACCEPT\nREASON: The boolean changes.";
const CHILD = fileURLToPath(new URL("./fixtures/once-child.mjs", import.meta.url));

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), "nw-report-"));
  dirs.push(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(root, ".gitignore"), ".state/\n");
  git("add", ".gitignore");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Fixture");
  return { root, git, sha: git("rev-parse", "HEAD").trim() };
}

function newCounters() {
  return { provider: {}, worker: 0, scan: [], prepare: 0, sonar: 0 };
}

function scriptedRegistry(scriptByAgent, counters) {
  const provider = new EchoModelProvider();
  provider.generate = async (request) => {
    const agentId = request?.agent?.id;
    counters.provider[agentId] = (counters.provider[agentId] ?? 0) + 1;
    const item = (scriptByAgent[agentId] ?? []).shift();
    if (!item) throw new Error(`unexpected provider call for agent ${JSON.stringify(agentId)}`);
    return { content: item.text };
  };
  return new ProviderRegistry().register(provider);
}

const WITNESS = [
  'import assert from "node:assert/strict";',
  'import { test } from "node:test";',
  'import { evaluateGate } from "../src/gate.js";',
  "",
  'test("fixture allows the request", () => {',
  '  assert.deepEqual(evaluateGate({}), {"allowed":true,"reason":"ok"});',
  "});",
  "",
].join("\n");

function makeServices(counters, { providerScript = {}, workerImpl } = {}) {
  return {
    model: "echo",
    providerRegistry: scriptedRegistry(providerScript, counters),
    readSonar: async () => { counters.sonar += 1; return { gate: "OK", coverage: 100, analysisId: "fixture" }; },
    prepareSnapshot(_root, dir) {
      counters.prepare += 1;
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, "package.json"), '{"type":"module"}');
      writeFileSync(join(dir, "src/gate.js"), SOURCE);
      writeFileSync(join(dir, "test", "gate.test.js"), 'import { evaluateGate } from "../src/gate.js";\nevaluateGate();\n');
    },
    scanSnapshot(dir, destination) {
      counters.scan.push(String(destination));
      const after = existsSync(join(dir, FILENAME));
      const raw = {
        files: {
          "src/gate.js": {
            language: "javascript",
            source: SOURCE,
            mutants: [{
              id: "0", mutatorName: "BooleanLiteral", replacement: "false",
              status: after ? "Killed" : "Survived",
              location: { start: { line: 1, column: COLUMN }, end: { line: 1, column: COLUMN + 4 } },
            }],
          },
        },
      };
      writeFileSync(destination, JSON.stringify(raw));
      return parseMutationReport(raw);
    },
    worker: workerImpl ?? (async ({ scratchDir }) => {
      counters.worker += 1;
      writeFileSync(join(scratchDir, FILENAME), WITNESS);
      return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
    }),
  };
}

async function genuineProvedRun() {
  const { root, sha } = fixtureRepo();
  const counters = newCounters();
  const services = makeServices(counters, {
    providerScript: { scout: [{ text: SCOUT_TEXT }], examiner: [{ text: ACCEPT_TEXT }] },
  });
  assert.equal(await runOnce("genuine", root, services), 0);
  return { root, sha, counters, dir: join(root, ".state", "genuine") };
}

function interruptViaChild(root, runId) {
  const progressDir = mkdtempSync(join(tmpdir(), "nw-report-progress-"));
  dirs.push(progressDir);
  const progress = join(progressDir, "progress.log");
  const result = spawnSync(process.execPath, [CHILD, "interrupt", root, runId, progress], {
    encoding: "utf8",
    timeout: 60000,
  });
  return { result, progress };
}

function assertAbruptChild(result, progress) {
  assert.ok(result.signal === "SIGKILL" || (result.signal === null && result.status === 1),
    `child should terminate abruptly, got status=${result.status} signal=${result.signal} stderr=${result.stderr}`);
  const lines = readFileSync(progress, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(lines.filter((l) => l === "author-invoked").length, 1);
}

function snapshotRunFiles(dir) {
  const snapshot = {};
  for (const name of ["evidence.json", "recovery.json", "handoff.json", "before.json", "after-1.json", "witness.patch", "assertion.tap", "events.jsonl", "checkpoint.json", "witness-attempt-1.json", "witness-attempt-1.test.js"]) {
    const file = join(dir, name);
    if (existsSync(file)) snapshot[name] = readFileSync(file, "utf8");
  }
  return snapshot;
}

test("PROVED report: sections, metrics, determinism, and evidence preservation", async () => {
  const { root, sha, dir } = await genuineProvedRun();
  const before = snapshotRunFiles(dir);
  const stateDir = join(root, ".state");

  const { reportPath, markdown, data } = await generateMorningReport({ stateDir, runId: "genuine" });
  assert.equal(reportPath, join(dir, "morning.md"));
  assert.equal(data.overall, "PROVED");
  assert.equal(data.beforeScore, 0);
  assert.equal(data.afterScore, 1);
  assert.equal(data.improvementPp, 100);
  assert.equal(data.baselinePasses, 1);
  assert.deepEqual(data.augmentedPasses, [2, 2]);

  for (const heading of ["# 🌙 Night Witness", "## Morning Report", "### ⚡ Before / After Impact", "### 🔍 What Your Tests Missed", "### 🤝 How the Agents Worked Together", "### ✅ Verification", "### 🛟 Recovery and Reliability", "### 👉 Your Next Action", "### 📎 Evidence"]) {
    assert.ok(markdown.includes(heading), `missing heading ${heading}`);
  }
  assert.match(markdown, /\*\*Verified decision:\*\* PROVED/);
  assert.match(markdown, new RegExp(sha.slice(0, 12)));
  assert.match(markdown, /\| Mutation score \| 0\.00% \| 100\.00% \| \+100\.00 pp \|/);
  assert.match(markdown, /\[witness\.patch\]\(witness\.patch\)/);
  assert.ok(!markdown.includes(join(root, ".state")), "no absolute private paths in report");
  assert.ok(!markdown.includes("checkpoint.json]"), "raw checkpoint is not linked");

  // Deterministic repeated generation.
  const again = await generateMorningReport({ stateDir, runId: "genuine" });
  assert.equal(again.markdown, markdown);

  // Original evidence untouched (morning.md is the only new file).
  assert.deepEqual(snapshotRunFiles(dir), before);
});

test("HOLD report carries actionable reasons and no patch", async () => {
  const { root } = fixtureRepo();
  const counters = newCounters();
  const services = makeServices(counters, {
    providerScript: { scout: [{ text: SCOUT_TEXT }], examiner: [{ text: ACCEPT_TEXT }] },
    workerImpl: async () => { counters.worker += 1; return { status: "failed" }; },
  });
  assert.equal(await runOnce("held-run", root, services), 1);
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "held-run" });
  assert.equal(data.overall, "HOLD");
  assert.match(markdown, /\*\*Verified decision:\*\* HOLD/);
  assert.match(markdown, /worker failed/);
  assert.match(markdown, /Reviewable patch:\*\* Not available/);
  assert.ok(!markdown.includes("[witness.patch]"));
  assert.match(markdown, /Your Next Action/);
});

test("interrupted run without a decision reports INCOMPLETE with recovery facts", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-incomplete";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId });
  assert.equal(data.overall, "INCOMPLETE");
  assert.match(markdown, /no terminal decision recorded/);
  assert.match(markdown, /Recovery occurred:\*\* No/);
  assert.match(markdown, /Confirmed worker invocations:\*\* 1/, "completed receipt proves one authoring invocation");
  assert.match(markdown, /Tirion authoring attempts:\*\* 1/);
});

test("successful recovery report shows reuse and exactly one authoring invocation", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-recovered";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const counters = newCounters();
  assert.equal(await resumeOnce(runId, root, makeServices(counters, { providerScript: {} })), 0);
  assert.equal(counters.worker, 0, "author reused from receipt, not re-invoked");

  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId });
  assert.equal(data.overall, "PROVED");
  assert.match(markdown, /Recovery occurred:\*\* Yes/);
  assert.match(markdown, /Persisted witness reuse events:\*\* 1/);
  assert.match(markdown, /Completed work demonstrably reused:\*\* Yes/);
  assert.match(markdown, /Confirmed worker invocations:\*\* 1/);
  assert.match(markdown, /Completed Tirion authoring was reused without repeating the worker invocation/);
  assert.match(markdown, /Resume attempts \/ completed recoveries:\*\* \d+ \/ \d+/);
});

test("successful second authoring attempt is the verification attempt in the report", async () => {
  const { root } = fixtureRepo();
  const counters = newCounters();
  let workerCalls = 0;
  const services = makeServices(counters, {
    providerScript: { scout: [{ text: SCOUT_TEXT }], examiner: [{ text: ACCEPT_TEXT }] },
    workerImpl: async ({ scratchDir }) => {
      workerCalls += 1;
      writeFileSync(join(scratchDir, FILENAME), workerCalls === 1 ? "// invalid" : WITNESS);
      return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
    },
  });
  assert.equal(await runOnce("second-try", root, services), 0);
  assert.equal(workerCalls, 2);
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "second-try" });
  assert.equal(data.overall, "PROVED");
  assert.equal(data.successfulAttempt, 2);
  assert.equal(data.tirionAttempts, 2);
  assert.deepEqual(data.receiptCounts, { completed: 1, failed: 1, intent: 0, corrupt: 0 });
  assert.match(markdown, /after-2\.json/);
  assert.match(markdown, /\| Passing tests \| 1 \| 2, then 2 \|/);
});

test("missing optional Sonar metrics render as Unavailable without blocking PROVED", async () => {
  const { root, dir } = await genuineProvedRun();
  const evidence = JSON.parse(readFileSync(join(dir, "evidence.json"), "utf8"));
  delete evidence.sonar.coverage;
  delete evidence.sonar.complexity;
  writeFileSync(join(dir, "evidence.json"), JSON.stringify(evidence, null, 2));
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "PROVED");
  assert.match(markdown, /SonarQube coverage \(single snapshot\) \| Unavailable/);
  assert.match(markdown, /SonarQube gate:\*\* OK/);
});

test("missing or contradictory critical evidence prevents an unsupported PROVED", async () => {
  // Missing evidence.json entirely.
  const missing = await genuineProvedRun();
  rmSync(join(missing.dir, "evidence.json"), { force: true });
  const missingReport = await generateMorningReport({ stateDir: join(missing.root, ".state"), runId: "genuine" });
  assert.equal(missingReport.data.overall, "INCOMPLETE");
  assert.match(missingReport.markdown, /evidence\.json missing/);

  // Contradictory after-report: selected mutation flips back to Survived.
  const tampered = await genuineProvedRun();
  const afterPath = join(tampered.dir, "after-1.json");
  const after = JSON.parse(readFileSync(afterPath, "utf8"));
  after.files["src/gate.js"].mutants[0].status = "Survived";
  writeFileSync(afterPath, JSON.stringify(after));
  const tamperedReport = await generateMorningReport({ stateDir: join(tampered.root, ".state"), runId: "genuine" });
  assert.equal(tamperedReport.data.overall, "INCOMPLETE");
  assert.match(tamperedReport.markdown, /no after-report confirms/);
});

test("duration formatting and elapsed computation are deterministic", async () => {
  assert.equal(formatDurationMs(3723000), "1h 02m 03s");
  assert.equal(formatDurationMs(65000), "1m 05s");
  assert.equal(formatDurationMs(4000), "4s");
  assert.equal(formatDurationMs(null), "Unavailable");
  assert.equal(formatDurationMs(-5), "Unavailable");

  const { root, dir } = await genuineProvedRun();
  const eventsPath = join(dir, "events.jsonl");
  const lines = readFileSync(eventsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const start = new Date("2026-12-20T22:00:00.000Z");
  lines[0].ts = start.toISOString();
  lines.at(-1).ts = new Date(start.getTime() + 3723000).toISOString();
  writeFileSync(eventsPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.elapsedMs, 3723000);
  assert.match(markdown, /Elapsed wall-clock:\*\* 1h 02m 03s/);
  assert.match(markdown, /does not by itself prove uninterrupted unattended execution/);
});

test("unsafe run IDs and missing runs never reach generation", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-report-state-"));
  dirs.push(stateDir);
  await assert.rejects(generateMorningReport({ stateDir, runId: "../evil" }), /Unsafe or invalid run id/);
  await assert.rejects(generateMorningReport({ stateDir, runId: "no-such-run" }), /No run state found/);
  assert.equal(existsSync(join(stateDir, "..", "evil", "morning.md")), false);
});

test("an active run lock blocks report generation until released", async () => {
  const { root, dir } = await genuineProvedRun();
  const stateDir = join(root, ".state");
  const lock = acquireRunLock(stateDir, "genuine");
  try {
    await assert.rejects(generateMorningReport({ stateDir, runId: "genuine" }), /locked by pid/);
    assert.equal(existsSync(join(dir, "morning.md")), false);
  } finally {
    lock.release();
  }
  const { markdown } = await generateMorningReport({ stateDir, runId: "genuine" });
  assert.match(markdown, /Morning Report/);
});

test("untrusted persisted text is Markdown-escaped in the report", async () => {
  const { root, dir } = await genuineProvedRun();
  writeFileSync(join(dir, "handoff.json"), JSON.stringify({
    claim: "BEHAVIOR: <script>alert(1)</script> | pipe [x](http://evil.example) `tick`\nINPUT: y\nEXPECTED: z\nWHY: w",
    verdict: "VERDICT: ACCEPT\nREASON: ok | <script>x</script> [y](z)",
  }, null, 2));
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "PROVED");
  assert.ok(!markdown.includes("<script>"), "no raw HTML injection");
  assert.ok(markdown.includes("&lt;script&gt;"), "angle brackets escaped");
  assert.ok(!markdown.includes("[x](http://evil.example)"), "no injected link");
  assert.ok(markdown.includes("\\[x\\]"), "brackets escaped");
});

test("compute+render are deterministic pure functions of loaded artifacts", async () => {
  const { root } = await genuineProvedRun();
  const loaded = loadRunArtifacts({ stateDir: join(root, ".state"), runId: "genuine" });
  const data = computeReportData(loaded);
  const md1 = renderMorningReport(data);
  const md2 = renderMorningReport(computeReportData(loaded));
  assert.equal(md2, md1);
  assert.equal(data.overall, "PROVED");
});

test("CLI report dispatches with --id parsing and exit behavior", async () => {
  const lines = [];
  const errors = [];
  let captured;
  const code = await main(["report", "--id", "run-9"], {
    log: (l) => lines.push(String(l)),
    errorLog: (l) => errors.push(String(l)),
    loadEnvFileIfExists: () => true,
    cwd: "/work",
    generateMorningReport: async (args) => {
      captured = args;
      return { reportPath: "/work/.state/run-9/morning.md", data: { overall: "PROVED", beforeScore: 0, afterScore: 1, improvementPp: 100 } };
    },
  });
  assert.equal(code, 0);
  assert.equal(captured.runId, "run-9");
  assert.equal(captured.stateDir, join("/work", ".state"));
  assert.ok(lines.some((l) => l.includes(".state/run-9/morning.md")), "prints the report path");
  assert.ok(lines.some((l) => l.startsWith("decision: PROVED")));
  assert.ok(lines.some((l) => l.includes("100.00%")), "prints mutation score movement");

  assert.equal(await main(["report"], { log: (l) => lines.push(String(l)), loadEnvFileIfExists: () => true }), 2, "missing --id is a usage error");
  const failed = await main(["report", "--id=run-x"], {
    log: (l) => lines.push(String(l)),
    errorLog: (l) => errors.push(String(l)),
    loadEnvFileIfExists: () => true,
    cwd: "/work",
    generateMorningReport: async () => { throw new Error("Run \"run-x\" is locked by pid 123"); },
  });
  assert.equal(failed, 1);
  assert.ok(errors.some((l) => l.includes("locked by pid")));
});

// --- D.5.1.1 evidence-correctness regressions ---
// Each tamper starts from a fresh genuine PROVED run in a temp repo and
// modifies individual persisted fields, proving the report refuses to
// claim PROVED on inconsistent evidence.

function rewriteEvents(dir, transform) {
  const file = join(dir, "events.jsonl");
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  writeFileSync(file, transform(lines).map((l) => JSON.stringify(l)).join("\n") + "\n");
}

function rewriteJson(file, transform) {
  const value = JSON.parse(readFileSync(file, "utf8"));
  transform(value);
  writeFileSync(file, JSON.stringify(value, null, 2));
}

test("tampered witness.patch prevents PROVED", async () => {
  const { root, dir } = await genuineProvedRun();
  const patchPath = join(dir, "witness.patch");
  writeFileSync(patchPath, readFileSync(patchPath, "utf8").replace("fixture allows", "tampered title"));
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "INCOMPLETE");
  assert.ok(data.criticalIssues.some((i) => /witness\.patch does not match/.test(i)));
  assert.match(markdown, /\*\*Verified decision:\*\* INCOMPLETE/);
});

test("assertion.tap without exactly one ERR_ASSERTION failure prevents PROVED", async () => {
  const { root, dir } = await genuineProvedRun();
  writeFileSync(join(dir, "assertion.tap"), "# fail 2\nnot a failure\n");
  const { data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "INCOMPLETE");
  assert.ok(data.criticalIssues.some((i) => /assertion\.tap does not show exactly one/.test(i)));
});

test("missing or contradictory replay evidence for the successful attempt prevents PROVED", async () => {
  const { root, dir } = await genuineProvedRun();
  const original = readFileSync(join(dir, "events.jsonl"), "utf8");
  rewriteEvents(dir, (lines) => lines.filter((e) => e.action !== "replay"));
  let report = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.ok(report.data.criticalIssues.some((i) => /replay event/.test(i)));

  writeFileSync(join(dir, "events.jsonl"), original);
  rewriteEvents(dir, (lines) => lines.map((e) => e.action === "replay" ? { ...e, altered: "pass" } : e));
  report = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.ok(report.data.criticalIssues.some((i) => /replay event/.test(i)));
});

test("augmented clean passes must be exactly two results", async () => {
  const { root, dir } = await genuineProvedRun();
  const original = readFileSync(join(dir, "events.jsonl"), "utf8");
  for (const passes of [[2], []]) {
    writeFileSync(join(dir, "events.jsonl"), original);
    rewriteEvents(dir, (lines) => lines.map((e) => e.action === "clean" ? { ...e, passes } : e));
    const { data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
    assert.equal(data.overall, "INCOMPLETE", `passes=${JSON.stringify(passes)}`);
    assert.ok(data.criticalIssues.some((i) => /exactly two/.test(i)));
  }
});

test("before/after reports must correspond to evidence source, original text, and status", async () => {
  const { root, dir } = await genuineProvedRun();
  const beforePath = join(dir, "before.json");
  const afterPath = join(dir, "after-1.json");
  const beforeBytes = readFileSync(beforePath, "utf8");
  const afterBytes = readFileSync(afterPath, "utf8");

  // Before-report source drift.
  rewriteJson(beforePath, (v) => { v.files["src/gate.js"].source = `${SOURCE}// tampered\n`; });
  let report = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.ok(report.data.criticalIssues.some((i) => /before report source does not match/.test(i)));
  assert.match(report.markdown, /\| Selected mutation \| Unavailable \|/);
  writeFileSync(beforePath, beforeBytes);

  // Before-report original-text drift (location shift changes extraction).
  rewriteJson(beforePath, (v) => { v.files["src/gate.js"].mutants[0].location.start.column += 1; });
  report = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  writeFileSync(beforePath, beforeBytes);

  // After-report source drift: no valid killing candidate remains.
  rewriteJson(afterPath, (v) => { v.files["src/gate.js"].source = `${SOURCE}// tampered\n`; });
  report = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.match(report.markdown, /\| Unavailable \|$/m);
  writeFileSync(afterPath, afterBytes);
});

test("malformed event entries are tolerated and reported explicitly", async () => {
  const { root, dir } = await genuineProvedRun();
  const eventsPath = join(dir, "events.jsonl");
  writeFileSync(eventsPath, `${readFileSync(eventsPath, "utf8")}{bad json\n42\n"text"\n`);
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "PROVED", "tolerated malformed lines do not block a supported PROVED");
  assert.equal(data.malformedEventLines, 3);
  assert.match(markdown, /Malformed event lines ignored:\*\* 3/);
});

test("legacy Milestone C evidence (tirion events, no receipts) is capped at INCOMPLETE with limitation noted", async () => {
  const { root, dir } = await genuineProvedRun();
  // Simulate pre-D.1 evidence: no receipts, no recovery.json, authoring
  // events in the legacy `tirion` shape (one per attempt, before authoring).
  rmSync(join(dir, "witness-attempt-1.json"), { force: true });
  rmSync(join(dir, "witness-attempt-1.test.js"), { force: true });
  rmSync(join(dir, "recovery.json"), { force: true });
  rewriteEvents(dir, (lines) => lines
    .filter((e) => e.action !== "authoring-completed")
    .map((e) => e.action === "authoring-started" ? { ...e, action: "tirion" } : e));

  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  // Legacy runs keep their historical metrics but cannot receive an
  // independently verified PROVED: no durable receipts exist to verify.
  assert.equal(data.overall, "INCOMPLETE");
  assert.equal(data.recordedDecision, "PROVED");
  assert.ok(data.criticalIssues.some((i) => /legacy evidence limitation/.test(i)));
  assert.equal(data.legacy, true);
  assert.equal(data.tirionAttempts, 1);
  assert.equal(data.workerInvocationsConfirmed, 1);
  assert.match(markdown, /\*\*Verified decision:\*\* INCOMPLETE/);
  assert.match(markdown, /Recorded decision:\*\* PROVED/);
  assert.match(markdown, /> \[!CAUTION\]/);
  assert.ok(!markdown.includes("[!IMPORTANT]"), "legacy recorded PROVED is never presented as the verified decision");
  assert.match(markdown, /Legacy evidence limitation:\*\* no durable witness receipts/);
});

test("legacy evidence with an invalid patch is not PROVED", async () => {
  const { root, dir } = await genuineProvedRun();
  rmSync(join(dir, "witness-attempt-1.json"), { force: true });
  rmSync(join(dir, "witness-attempt-1.test.js"), { force: true });
  rmSync(join(dir, "recovery.json"), { force: true });
  rewriteEvents(dir, (lines) => lines.map((e) => e.action === "authoring-started" ? { ...e, action: "tirion" } : e));
  const patchPath = join(dir, "witness.patch");
  writeFileSync(patchPath, readFileSync(patchPath, "utf8").replace("assert.deepEqual", "assert.equal"));
  const { data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "INCOMPLETE");
  assert.ok(data.criticalIssues.some((i) => /witness\.patch content is invalid/.test(i)));
});

test("tampered survivor replacement/operator prevents PROVED despite retained fingerprint", async () => {
  const { root, dir } = await genuineProvedRun();
  const evidencePath = join(dir, "evidence.json");
  const genuineEvidence = readFileSync(evidencePath, "utf8");
  const stateDir = join(root, ".state");

  const byReplacement = JSON.parse(genuineEvidence);
  byReplacement.survivor.replacement = "tampered-replacement";
  writeFileSync(evidencePath, JSON.stringify(byReplacement, null, 2));
  let report = await generateMorningReport({ stateDir, runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.ok(report.data.criticalIssues.some((i) => /before report does not confirm/.test(i)), report.data.criticalIssues.join("; "));

  writeFileSync(evidencePath, genuineEvidence);
  const byOperator = JSON.parse(genuineEvidence);
  byOperator.survivor.mutator = "TamperedMutator";
  writeFileSync(evidencePath, JSON.stringify(byOperator, null, 2));
  report = await generateMorningReport({ stateDir, runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.ok(report.data.criticalIssues.some((i) => /before report does not confirm/.test(i)));
});

test("baseline pass count contradictions between recovery and events prevent PROVED", async () => {
  const { root, dir } = await genuineProvedRun();
  const stateDir = join(root, ".state");
  const recoveryPath = join(dir, "recovery.json");
  const genuineRecovery = readFileSync(recoveryPath, "utf8");
  const eventsPath = join(dir, "events.jsonl");
  const genuineEvents = readFileSync(eventsPath, "utf8");

  const byRecovery = JSON.parse(genuineRecovery);
  byRecovery.baselinePasses = 999;
  writeFileSync(recoveryPath, JSON.stringify(byRecovery, null, 2));
  let report = await generateMorningReport({ stateDir, runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.ok(report.data.criticalIssues.some((i) => /Baseline pass count mismatch/.test(i)));
  writeFileSync(recoveryPath, genuineRecovery);

  rewriteEvents(dir, (lines) => lines.map((e) => e.action === "baseline" ? { ...e, passes: 5 } : e));
  report = await generateMorningReport({ stateDir, runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.ok(report.data.criticalIssues.some((i) => /Baseline pass count mismatch/.test(i)));
  writeFileSync(eventsPath, genuineEvents);
});

test("a failed or contradictory Sonar gate prevents a review-ready PROVED", async () => {
  const { root, dir } = await genuineProvedRun();
  const stateDir = join(root, ".state");
  const evidencePath = join(dir, "evidence.json");
  const genuineEvidence = readFileSync(evidencePath, "utf8");
  const eventsPath = join(dir, "events.jsonl");
  const genuineEvents = readFileSync(eventsPath, "utf8");

  const failedGate = JSON.parse(genuineEvidence);
  failedGate.sonar.gate = "ERROR";
  writeFileSync(evidencePath, JSON.stringify(failedGate, null, 2));
  let report = await generateMorningReport({ stateDir, runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.ok(report.data.criticalIssues.some((i) => /SonarQube gate is ERROR/.test(i)));
  assert.ok(!report.markdown.includes("**Review the witness patch"), "no review-ready recommendation on a failed gate");
  writeFileSync(evidencePath, genuineEvidence);

  rewriteEvents(dir, (lines) => lines.map((e) => e.action === "sonar" ? { ...e, gate: "ERROR" } : e));
  report = await generateMorningReport({ stateDir, runId: "genuine" });
  assert.equal(report.data.overall, "INCOMPLETE");
  assert.ok(report.data.criticalIssues.some((i) => /contradicts the recorded sonar event/.test(i)));
  writeFileSync(eventsPath, genuineEvents);
});

test("Morning Brief never claims survival the baseline does not confirm", async () => {
  const { root, dir } = await genuineProvedRun();
  rewriteJson(join(dir, "before.json"), (v) => { v.files["src/gate.js"].mutants[0].status = "Killed"; });
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "INCOMPLETE");
  assert.equal(data.beforeStatus, null);
  assert.ok(!markdown.includes("survived the existing suite"), "no unconfirmed survival claim");
  assert.match(markdown, /survival not confirmed in baseline evidence/);
});

test("D5.3 PROVED presentation: alert, impact, agents, and checklist are decision-first", async () => {
  const { root } = await genuineProvedRun();
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "PROVED");
  assert.match(markdown, /> \[!IMPORTANT\]\n> \*\*Verified: a regression test is ready for human review\.\*\*/);
  assert.match(markdown, /\*\*Verified decision:\*\* PROVED/);
  assert.ok(!markdown.includes("Overall decision"), "no duplicate primary-decision label");
  assert.match(markdown, /\| Passing tests \| 1 \| 2, then 2 \| \+1 test \(both runs\) \|/);
  assert.match(markdown, /\| Selected mutation \| Survived \| Killed \| Survived → Killed \|/);
  assert.match(markdown, /Coverage measures lines exercised; mutation testing measures whether assertions would catch a change/);
  assert.match(markdown, /not an overnight run/);
  assert.ok(!markdown.includes("Overnight Impact"), "a single-case run is not presented as an overnight run");
  assert.match(markdown, /\| Human review \| Approve, revise, or reject the patch \| Required — nothing merges automatically \|/);
  assert.match(markdown, /\| Baseline suite \| ✅ Passed \(1 passing\) \|/);
  assert.match(markdown, /\| Identical mutation killed \| ✅ Passed/);
  assert.match(markdown, /\| Final deterministic verification \| ✅ Passed \(PROVED\) \|/);
  assert.ok(!markdown.includes("without repeating the worker invocation"), "reuse highlight appears only with reuse evidence");
});

test("D5.3 HOLD presentation: warning alert and failed checklist, never a success claim", async () => {
  const { root } = fixtureRepo();
  const counters = newCounters();
  const services = makeServices(counters, {
    providerScript: { scout: [{ text: SCOUT_TEXT }], examiner: [{ text: ACCEPT_TEXT }] },
    workerImpl: async () => { counters.worker += 1; return { status: "failed" }; },
  });
  assert.equal(await runOnce("held-presentation", root, services), 1);
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "held-presentation" });
  assert.equal(data.overall, "HOLD");
  assert.match(markdown, /> \[!WARNING\]/);
  assert.ok(!markdown.includes("[!IMPORTANT]"));
  assert.ok(!markdown.includes("Verified: a regression test is ready"));
  assert.match(markdown, /\| Final deterministic verification \| ❌ Failed \(HOLD/);
  assert.match(markdown, /### 👉 Your Next Action[\s\S]*worker failed/);
});

test("D5.3 INCOMPLETE presentation: caution alert, unavailable rows, no success language", async () => {
  const { root, dir } = await genuineProvedRun();
  rmSync(join(dir, "witness.patch"), { force: true });
  const { markdown, data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "INCOMPLETE");
  assert.match(markdown, /> \[!CAUTION\]/);
  assert.ok(!markdown.includes("[!IMPORTANT]"));
  assert.ok(!markdown.includes("Verified: a regression test is ready"));
  assert.match(markdown, /\| Verified patch available \| — Unavailable \(not available\) \|/);
  assert.match(markdown, /missing or contradictory evidence/);
});

test("D5.3.1 presentation accuracy: survivors, recovery states, dedupe, patch and Scout gating", async () => {
  const { root } = await genuineProvedRun();
  const { data } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.equal(data.overall, "PROVED");
  const base = renderMorningReport(data);
  assert.ok(!base.includes("Recorded decision"), "identical recorded decision is not duplicated");
  assert.match(base, /No surviving mutations remain in the after-witness scan/);
  const survivors = renderMorningReport({ ...data, remainingSurvivors: 3 });
  assert.match(survivors, /3 mutation\(s\) still survive in the after-witness scan/);
  assert.match(survivors, /not complete mutation coverage/);
  assert.ok(!survivors.includes("Nothing known"));
  const attempted = renderMorningReport({ ...data, recoveryAttempts: 2, recoveriesCompleted: 0, rejectedEvents: [{ action: "resume-rejected", reason: "stale" }] });
  assert.match(attempted, /Recovery occurred:\*\* Attempted — not completed/);
  assert.match(attempted, /Rejected recovery attempts:\*\* 1/);
  assert.ok(!attempted.includes("Recovery occurred:** Yes"), "resume-started alone is never successful recovery");
  const differ = renderMorningReport({ ...data, recordedDecision: "HOLD" });
  assert.match(differ, /Recorded decision:\*\* HOLD/);
  assert.match(differ, /Verified decision:\*\* PROVED/);
  const noPatch = renderMorningReport({ ...data, artifacts: { ...data.artifacts, patch: false } });
  assert.match(noPatch, /Reviewable patch:\*\* Not available/);
  assert.match(noPatch, /Verified patch available \| — Unavailable \(not available\)/);
  assert.ok(!noPatch.includes("[witness.patch](witness.patch)"), "no patch link is implied when no patch exists");
  assert.ok(!noPatch.includes("Review the witness patch"));
  const noScout = renderMorningReport({ ...data, claim: null });
  assert.match(noScout, /\| Omega Scout \|[^|]*\| Unavailable — no claim evidence \|/);
  assert.match(noScout, /Behavior at risk \(Scout\):\*\* Unavailable/);
  const failedAuthoring = renderMorningReport({ ...data, receiptCounts: { completed: 0, failed: 1, intent: 0, corrupt: 0 } });
  assert.match(failedAuthoring, /\| Witness authoring \| ❌ Failed \(1 failed attempt\(s\)\) \|/);
});

test("S2871 after-N.json ordering is numeric and deterministic", () => {
  assert.deepEqual(
    ["after-10.json", "after-2.json", "after-1.json", "after-20.json"].sort(compareAfterFiles),
    ["after-1.json", "after-2.json", "after-10.json", "after-20.json"],
  );
  assert.equal(compareAfterFiles("after-2.json", "after-10.json") < 0, true);
  assert.equal(compareAfterFiles("after-10.json", "after-2.json") > 0, true);
  assert.equal(compareAfterFiles("after-2.json", "after-2.json"), 0);
  assert.deepEqual(
    ["b.json", "after-2.json", "a.json"].sort(compareAfterFiles),
    ["a.json", "after-2.json", "b.json"],
    "non-matching names fall back to deterministic code-unit order",
  );
});

test("S8786 reason extraction tolerates whitespace and skips empty REASON lines", async () => {
  const { root, dir } = await genuineProvedRun();
  rewriteJson(join(dir, "handoff.json"), (v) => {
    v.verdict = "VERDICT: ACCEPT\r\nREASON:   \r\n  REASON:   spaced reason here  \r\n";
  });
  const { markdown } = await generateMorningReport({ stateDir: join(root, ".state"), runId: "genuine" });
  assert.match(markdown, /Examiner reasoning:\*\* spaced reason here/);
});
