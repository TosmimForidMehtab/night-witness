import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { resumeOnce, runOnce } from "../src/once.js";
import { main } from "../src/cli.js";
import { acquireRunLock } from "../src/omega/run-lock.js";
import { parseMutationReport } from "../src/mutation/parse.js";
import { generatePublicExport, recoverInterruptedPublication, renderPublicMorning, sanitizeEvents } from "../src/report/export.js";

// Offline export tests: genuine runOnce/resumeOnce fixtures produce the
// private evidence; export itself is pure reading + rendering + writing
// under runs/. No live calls anywhere.

const SOURCE = 'export function evaluateGate() { return { allowed: true, reason: "ok" }; }\n';
const COLUMN = SOURCE.indexOf("true") + 1;
const FILENAME = `test/witness-1-${COLUMN}.test.js`;
const SCOUT_TEXT = "BEHAVIOR: fixture allows requests";
const ACCEPT_TEXT = "VERDICT: ACCEPT\nREASON: The boolean changes.";
const CHILD = fileURLToPath(new URL("./fixtures/once-child.mjs", import.meta.url));
const ALLOWED_EVENT_KEYS = new Set([
  "ts", "runId", "action", "sourceSha", "runnerRevision", "gate", "coverage",
  "passes", "counts", "file", "line", "column", "mutator", "mutationId", "step", "original", "altered",
  "nextNodeIds", "attempt", "filename", "witnessBytes", "reasonCode", "archive", "archived",
  "phase", "status", "reused", "originalOutcome", "altered",
]);

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), "nw-export-"));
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
  const progressDir = mkdtempSync(join(tmpdir(), "nw-export-progress-"));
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

function readExport(root, runId) {
  const base = join(root, "runs", runId);
  return {
    base,
    eventsText: readFileSync(join(base, "events.jsonl"), "utf8"),
    summary: JSON.parse(readFileSync(join(base, "summary.json"), "utf8")),
    morning: readFileSync(join(base, "morning.md"), "utf8"),
  };
}

function exportArgs(root, runId) {
  return { stateDir: join(root, ".state"), runsDir: join(root, "runs"), runId };
}

test("PROVED export: allowlisted events, summary metrics, public links only", async () => {
  const { root, sha, dir } = await genuineProvedRun();
  const privateBefore = snapshotRunFiles(dir);
  const { summary, data } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(data.overall, "PROVED");
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.verifiedDecision, "PROVED");
  assert.equal(summary.recordedDecision, "PROVED");
  assert.equal(summary.sourceSha, sha);
  assert.equal(summary.tests.baselinePasses, 1);
  assert.deepEqual(summary.tests.augmentedPasses, [2, 2]);
  assert.equal(summary.mutation.beforeScore, 0);
  assert.equal(summary.mutation.afterScore, 1);
  assert.equal(summary.mutation.improvementPp, 100);
  assert.equal(summary.mutation.remainingSurvivors, 0);
  assert.deepEqual(Object.keys(summary.mutation.selected).sort(), ["column", "file", "line", "mutationId", "mutator"]);
  assert.equal(summary.mutation.selected.mutationId, `src/gate.js:1:${COLUMN}:BooleanLiteral`);
  assert.equal(summary.authoring.attempts, 1);
  assert.equal(summary.authoring.confirmedInvocations, 1);

  const { eventsText, morning } = readExport(root, "genuine");
  const events = eventsText.trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(events.length > 0);
  for (const event of events) {
    for (const key of Object.keys(event)) assert.ok(ALLOWED_EVENT_KEYS.has(key), `unexpected public field ${key} on ${event.action}`);
    assert.equal(event.runId, "genuine");
    assert.ok(!Number.isNaN(Date.parse(event.ts)));
  }
  assert.ok(events.some((e) => e.action === "decision" && e.status === "PROVED" && e.reasonCode === "recorded"));
  assert.ok(events.some((e) => e.action === "authoring-completed"));
  assert.ok(events.some((e) => e.action === "selected"));

  const hrefs = [...morning.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(hrefs.length >= 2);
  for (const href of hrefs) assert.ok(["events.jsonl", "summary.json"].includes(href), `unexpected public link ${href}`);
  assert.ok(!morning.includes(root), "no absolute private paths");
  assert.ok(!morning.includes(".state/"), "no private state paths");
  assert.ok(!morning.includes("assertion.tap"), "private TAP not linked");
  assert.deepEqual(snapshotRunFiles(dir), privateBefore, "private evidence unchanged by export");
  assert.equal(existsSync(join(dir, "morning.md")), false, "export does not write the private report");
});

const SNAPSHOT_NAMES = ["evidence.json", "recovery.json", "handoff.json", "before.json", "after-1.json", "witness.patch", "assertion.tap", "events.jsonl", "checkpoint.json", "witness-attempt-1.json", "witness-attempt-1.test.js"];
function snapshotRunFiles(dir) {
  const snapshot = {};
  for (const name of SNAPSHOT_NAMES) {
    const file = join(dir, name);
    if (existsSync(file)) snapshot[name] = readFileSync(file, "utf8");
  }
  return snapshot;
}

test("HOLD export carries reason codes, never raw failure messages", async () => {
  const { root } = fixtureRepo();
  const counters = newCounters();
  const services = makeServices(counters, {
    providerScript: { scout: [{ text: SCOUT_TEXT }], examiner: [{ text: ACCEPT_TEXT }] },
    workerImpl: async () => { counters.worker += 1; return { status: "failed" }; },
  });
  assert.equal(await runOnce("held-run", root, services), 1);
  const { summary } = await generatePublicExport(exportArgs(root, "held-run"));
  assert.equal(summary.verifiedDecision, "HOLD");
  assert.equal(summary.recordedDecision, "HOLD");
  const { eventsText, morning } = readExport(root, "held-run");
  const decision = eventsText.trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.action === "decision");
  assert.equal(decision.status, "HOLD");
  assert.equal(decision.reasonCode, "worker_failed");
  assert.ok(!eventsText.includes("authorWitness"));
  assert.ok(!morning.includes("authorWitness"));
  assert.match(morning, /reason code: worker_failed/);
});

test("interrupted run exports INCOMPLETE with no recorded decision", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-export-incomplete";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const { summary } = await generatePublicExport(exportArgs(root, runId));
  assert.equal(summary.verifiedDecision, "INCOMPLETE");
  assert.equal(summary.recordedDecision, null);
  assert.ok(summary.limitations.some((l) => l.code === "missing_terminal_decision"));
  const { eventsText } = readExport(root, runId);
  assert.ok(!eventsText.includes('"decision"') || !/"status":"(PROVED|HOLD)"/.test(eventsText.split("\n").filter((l) => l.includes('"decision"')).join("\n")));
});

test("legacy Milestone C evidence exports as INCOMPLETE with recorded PROVED shown separately", async () => {
  const { root, dir } = await genuineProvedRun();
  rmSync(join(dir, "witness-attempt-1.json"), { force: true });
  rmSync(join(dir, "witness-attempt-1.test.js"), { force: true });
  rmSync(join(dir, "recovery.json"), { force: true });
  const eventsPath = join(dir, "events.jsonl");
  const lines = readFileSync(eventsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    .filter((e) => e.action !== "authoring-completed")
    .map((e) => e.action === "authoring-started" ? { ...e, action: "tirion" } : e);
  writeFileSync(eventsPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "INCOMPLETE");
  assert.equal(summary.recordedDecision, "PROVED");
  assert.ok(summary.limitations.some((l) => l.code === "legacy_no_receipts"));
  assert.equal(summary.authoring.attempts, 1, "legacy tirion events counted as attempts");
  const { eventsText, morning } = readExport(root, "genuine");
  assert.ok(eventsText.includes('"action":"tirion"'));
  assert.match(morning, /Recorded decision:\*\* PROVED/);
  assert.match(morning, /Verified decision:\*\* INCOMPLETE/);
});

test("successfully resumed run exports recovery facts and reuse", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-export-recovered";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const counters = newCounters();
  assert.equal(await resumeOnce(runId, root, makeServices(counters, { providerScript: {} })), 0);
  const { summary } = await generatePublicExport(exportArgs(root, runId));
  assert.equal(summary.verifiedDecision, "PROVED");
  assert.ok(summary.recovery.attempts >= 1);
  assert.ok(summary.recovery.completedRecoveries >= 1);
  const { eventsText } = readExport(root, runId);
  for (const action of ["resume-started", "checkpoint-restored", "authoring-reused", "resume-completed"]) {
    assert.ok(eventsText.includes(`"action":"${action}"`), `missing ${action}`);
  }
});

test("missing optional Sonar metrics export as null without blocking PROVED", async () => {
  const { root, dir } = await genuineProvedRun();
  const evidencePath = join(dir, "evidence.json");
  const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
  delete evidence.sonar.coverage;
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "PROVED");
  assert.equal(summary.sonar.coverage, null);
  assert.equal(summary.sonar.gate, "OK");
});

test("malformed, unknown, and nested-sensitive events are excluded transparently", async () => {
  const { root, dir } = await genuineProvedRun();
  const eventsPath = join(dir, "events.jsonl");
  const genuineLines = readFileSync(eventsPath, "utf8").trim().split("\n");
  const genuineCount = genuineLines.length;
  const firstTs = JSON.parse(genuineLines[0]).ts;
  const lines = genuineLines.map((line) => {
    const entry = JSON.parse(line);
    // Nest secrets inside an otherwise legitimate sonar event.
    return entry.action === "sonar"
      ? JSON.stringify({ ...entry, nested: { token: "nvapi-secret123456", path: "C:\\\\Users\\\\alice\\\\secret.txt" } })
      : line;
  });
  lines.push("{bad json");
  lines.push('"text"');
  lines.push(JSON.stringify({ ts: firstTs, runId: "genuine", sha: "0".repeat(40), action: "evil-action", apiKey: "nvapi-secret123456" }));
  lines.push(JSON.stringify({ ts: "not-a-date", runId: "genuine", action: "decision", status: "PROVED" }));
  writeFileSync(eventsPath, lines.join("\n") + "\n");

  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.events.exported, genuineCount);
  assert.equal(summary.events.malformed, 2);
  assert.equal(summary.events.excluded, 2);
  assert.equal(summary.events.totalLines, genuineCount + 4);
  assert.ok(summary.limitations.some((l) => l.code === "events_excluded" && l.count === 4));
  const { eventsText, morning } = readExport(root, "genuine");
  const combined = `${eventsText}\n${morning}\n${JSON.stringify(summary)}`;
  assert.ok(!combined.includes("nvapi-"), "synthetic credential never exported");
  assert.ok(!combined.includes("alice"), "absolute private path never exported");
  assert.ok(!combined.includes("evil-action"), "unknown action never exported");
});

test("credential-bearing claim text is excluded entirely and exports stay byte-identical", async () => {
  const { root, dir } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const before = {
    events: readFileSync(join(root, "runs/genuine/events.jsonl"), "utf8"),
    summary: readFileSync(join(root, "runs/genuine/summary.json"), "utf8"),
    morning: readFileSync(join(root, "runs/genuine/morning.md"), "utf8"),
  };
  const handoffPath = join(dir, "handoff.json");
  const handoff = JSON.parse(readFileSync(handoffPath, "utf8"));
  handoff.claim = "BEHAVIOR: tok nvapi-abcdefghij123\nINPUT: y\nEXPECTED: z\nWHY: w";
  writeFileSync(handoffPath, JSON.stringify(handoff, null, 2));

  // Raw Scout prose is never rendered publicly (template text only), so
  // the credential cannot reach any output; regeneration is identical.
  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "PROVED");
  assert.equal(readFileSync(join(root, "runs/genuine/events.jsonl"), "utf8"), before.events);
  assert.equal(readFileSync(join(root, "runs/genuine/summary.json"), "utf8"), before.summary);
  assert.equal(readFileSync(join(root, "runs/genuine/morning.md"), "utf8"), before.morning);
});

test("Markdown injection in persisted text is escaped in the public report", async () => {
  const { root, dir } = await genuineProvedRun();
  writeFileSync(join(dir, "handoff.json"), JSON.stringify({
    claim: "BEHAVIOR: <script>alert(1)</script> | pipe [x](http://evil.example) `tick`\nINPUT: y\nEXPECTED: z\nWHY: w",
    verdict: "VERDICT: ACCEPT\nREASON: ok | <script>x</script> [y](z)",
  }, null, 2));
  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "PROVED");
  const md = readFileSync(join(root, "runs/genuine/morning.md"), "utf8");
  assert.ok(!md.includes("<script>"));
  assert.ok(!md.includes("alert(1)"), "raw Scout prose is excluded, not escaped into the report");
  assert.ok(!md.includes("[x](http://evil.example)"));
  assert.match(md, /survived the existing suite without a failing assertion/);
});

test("unsafe run IDs, missing runs, active lock, and repeated-export determinism", async () => {
  const { root, dir } = await genuineProvedRun();
  const stateDir = join(root, ".state");
  await assert.rejects(generatePublicExport({ stateDir, runsDir: join(root, "runs"), runId: "../evil" }), /Unsafe or invalid run id/);
  await assert.rejects(generatePublicExport(exportArgs(root, "no-such-run")), /No run state found/);

  const privateBefore = snapshotRunFiles(dir);
  const lock = acquireRunLock(stateDir, "genuine");
  try {
    await assert.rejects(generatePublicExport(exportArgs(root, "genuine")), /locked by pid/);
    assert.equal(existsSync(join(root, "runs/genuine/morning.md")), false);
  } finally {
    lock.release();
  }

  await generatePublicExport(exportArgs(root, "genuine"));
  const first = {
    events: readFileSync(join(root, "runs/genuine/events.jsonl"), "utf8"),
    summary: readFileSync(join(root, "runs/genuine/summary.json"), "utf8"),
    morning: readFileSync(join(root, "runs/genuine/morning.md"), "utf8"),
  };
  await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(readFileSync(join(root, "runs/genuine/events.jsonl"), "utf8"), first.events, "events byte-identical on repeat");
  assert.equal(readFileSync(join(root, "runs/genuine/summary.json"), "utf8"), first.summary, "summary byte-identical on repeat");
  assert.equal(readFileSync(join(root, "runs/genuine/morning.md"), "utf8"), first.morning, "morning byte-identical on repeat");
  assert.deepEqual(snapshotRunFiles(dir), privateBefore, "private evidence unchanged by exports");
});

test("CLI export dispatches with --id parsing and exit behavior", async () => {
  const lines = [];
  const errors = [];
  let captured;
  const code = await main(["export", "--id", "run-9"], {
    log: (l) => lines.push(String(l)),
    errorLog: (l) => errors.push(String(l)),
    loadEnvFileIfExists: () => true,
    cwd: "/work",
    generatePublicExport: async (args) => { captured = args; return { data: { overall: "PROVED" } }; },
  });
  assert.equal(code, 0);
  assert.equal(captured.runId, "run-9");
  assert.equal(captured.runsDir, join("/work", "runs"));
  assert.ok(lines.some((l) => l.includes("runs/run-9/")));
  assert.ok(lines.some((l) => l.startsWith("verified decision: PROVED")));
  assert.equal(await main(["export"], { log: (l) => lines.push(String(l)), loadEnvFileIfExists: () => true }), 2);
  const failed = await main(["export", "--id=run-x"], {
    log: (l) => lines.push(String(l)),
    errorLog: (l) => errors.push(String(l)),
    loadEnvFileIfExists: () => true,
    cwd: "/work",
    generatePublicExport: async () => { throw new Error("locked by pid 4242"); },
  });
  assert.equal(failed, 1);
  assert.ok(errors.some((l) => l.includes("locked by pid")));
});

// --- D.5.2.2 recoverable publication failure injection ---

function exportBytes(root, runId) {
  const base = join(root, "runs", runId);
  return {
    events: readFileSync(join(base, "events.jsonl"), "utf8"),
    summary: readFileSync(join(base, "summary.json"), "utf8"),
    morning: readFileSync(join(base, "morning.md"), "utf8"),
  };
}

function runsEntries(root) {
  const runsDir = join(root, "runs");
  return existsSync(runsDir) ? readdirSync(runsDir).sort() : [];
}

function assertNoLeftovers(root) {
  assert.deepEqual(runsEntries(root).filter((n) => n.startsWith(".export-")), [], `leftover publication artifacts in ${runsEntries(root).join(",")}`);
}

const realWriteFileSync = writeFileSync;
const realRenameSync = renameSync;

test("successful replacement publishes a complete new bundle with no leftovers", async () => {
  const { root, dir } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const v1 = exportBytes(root, "genuine");
  // Append one eligible wide event to private evidence so v2 differs.
  const eventsPath = join(dir, "events.jsonl");
  const lines = readFileSync(eventsPath, "utf8").trim().split("\n");
  const lastTs = JSON.parse(lines.at(-1)).ts;
  lines.push(JSON.stringify({ ts: lastTs, runId: "genuine", sha: "0".repeat(40), action: "clean", passes: [2, 2] }));
  writeFileSync(eventsPath, lines.join("\n") + "\n");
  await generatePublicExport(exportArgs(root, "genuine"));
  const v2 = exportBytes(root, "genuine");
  assert.notEqual(v2.summary, v1.summary, "replacement bundle differs (event counts)");
  assert.equal(JSON.parse(v2.summary).events.exported, JSON.parse(v1.summary).events.exported + 1);
  assert.equal(JSON.parse(v2.summary).verifiedDecision, "PROVED");
  assertNoLeftovers(root);
});

test("failure during staging preserves the previous valid bundle byte-for-byte", async () => {
  const { root, dir } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const before = exportBytes(root, "genuine");
  const publishDeps = {
    writeFileSync: (path, data, opts) => {
      if (String(path).endsWith("morning.md")) throw new Error("injected staging failure");
      return realWriteFileSync(path, data, opts);
    },
  };
  await assert.rejects(generatePublicExport({ ...exportArgs(root, "genuine"), publishDeps }), /injected staging failure/);
  assert.deepEqual(exportBytes(root, "genuine"), before);
  assertNoLeftovers(root);
  void dir;
});

test("failure before replacement preserves the previous valid bundle", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const before = exportBytes(root, "genuine");
  let renameCalls = 0;
  const publishDeps = {
    renameSync: (from, to) => { renameCalls += 1; throw new Error("injected pre-replacement failure"); },
  };
  await assert.rejects(generatePublicExport({ ...exportArgs(root, "genuine"), publishDeps }), /injected pre-replacement failure/);
  assert.ok(renameCalls >= 1);
  assert.deepEqual(exportBytes(root, "genuine"), before);
  assertNoLeftovers(root);
});

test("failure during replacement rolls back to the previous valid bundle", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const before = exportBytes(root, "genuine");
  let renameCalls = 0;
  const publishDeps = {
    renameSync: (from, to) => {
      renameCalls += 1;
      if (renameCalls === 2) throw new Error("injected swap failure");
      return realRenameSync(from, to);
    },
  };
  await assert.rejects(generatePublicExport({ ...exportArgs(root, "genuine"), publishDeps }), /injected swap failure/);
  assert.equal(renameCalls, 3, "dest->backup, failed swap, rollback rename");
  assert.deepEqual(exportBytes(root, "genuine"), before, "previous bundle restored byte-for-byte");
  assertNoLeftovers(root);
});

test("failed first publication leaves no partially published bundle", async () => {
  const { root } = await genuineProvedRun();
  const publishDeps = {
    writeFileSync: (path, data, opts) => {
      if (String(path).endsWith("summary.json")) throw new Error("injected staging failure");
      return realWriteFileSync(path, data, opts);
    },
  };
  await assert.rejects(generatePublicExport({ ...exportArgs(root, "genuine"), publishDeps }), /injected staging failure/);
  assert.equal(existsSync(join(root, "runs/genuine")), false);
  assertNoLeftovers(root);
});

test("interrupted publication recovers: backup restored, staging cleaned, then export succeeds", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const v1 = exportBytes(root, "genuine");
  // Simulate a crash between dest->backup and staging->dest renames:
  // destination missing, complete backup present, partial staging present.
  const runsDir = join(root, "runs");
  const backupName = ".export-genuine-backup-123e4567-e89b-12d3-a456-426614174000";
  renameSync(join(runsDir, "genuine"), join(runsDir, backupName));
  const stagingName = ".export-genuine-tmp-123e4567-e89b-12d3-a456-426614174001";
  mkdirSync(join(runsDir, stagingName), { recursive: true });
  writeFileSync(join(runsDir, stagingName, "events.jsonl"), "partial\n");

  const recovered = recoverInterruptedPublication({ runsDir, runId: "genuine" });
  assert.equal(recovered.action, "restored-backup");
  assert.deepEqual(exportBytes(root, "genuine"), v1, "previous valid bundle restored byte-for-byte");
  assertNoLeftovers(root);

  // And a subsequent export publishes cleanly over the restored bundle.
  await generatePublicExport(exportArgs(root, "genuine"));
  assert.deepEqual(exportBytes(root, "genuine"), v1);
  assertNoLeftovers(root);
});

test("recorded PROVED stays recorded when public verification is INCOMPLETE", async () => {
  const { root, dir } = await genuineProvedRun();
  const eventsPath = join(dir, "events.jsonl");
  const lines = readFileSync(eventsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    .map((e) => e.action === "replay" ? { ...e, ts: "bogus" } : e);
  writeFileSync(eventsPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const { summary, data } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(data.overall, "INCOMPLETE");
  assert.equal(summary.verifiedDecision, "INCOMPLETE");
  assert.equal(summary.recordedDecision, "PROVED", "genuine historical decision preserved in sanitized events/summary");
  const { eventsText, morning } = readExport(root, "genuine");
  const decisionEvent = eventsText.trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.action === "decision");
  assert.equal(decisionEvent.status, "PROVED");
  assert.equal(decisionEvent.reasonCode, "recorded", "recorded event is never labeled publicly verified");
  assert.ok(!eventsText.includes('"reasonCode":"verified"'));
  assert.match(morning, /Verified decision:\*\* INCOMPLETE/);
  assert.match(morning, /Recorded decision:\*\* PROVED/);
});

// --- D.5.2.2 publication-cleanup safety regressions ---

const CANONICAL_GENUINE = /^\.export-genuine-(tmp|backup)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function canonicalLeftovers(root) {
  const runsDir = join(root, "runs");
  return existsSync(runsDir) ? readdirSync(runsDir).filter((n) => CANONICAL_GENUINE.test(n)) : [];
}

test("similarly named run directories are never touched by recovery or export", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const runsDir = join(root, "runs");
  const decoys = [
    ".export-genuine-tmp-team-backup-123e4567-e89b-12d3-a456-426614174002",
    ".export-genuine-tmp-team-tmp-123e4567-e89b-12d3-a456-426614174003",
    ".export-genuine-backup-not-a-uuid",
  ];
  for (const name of decoys) {
    mkdirSync(join(runsDir, name), { recursive: true });
    writeFileSync(join(runsDir, name, "keep.txt"), `decoy:${name}\n`);
  }
  const recovered = recoverInterruptedPublication({ runsDir, runId: "genuine" });
  assert.equal(recovered.action, "none");
  await generatePublicExport(exportArgs(root, "genuine"));
  for (const name of decoys) {
    assert.equal(readFileSync(join(runsDir, name, "keep.txt"), "utf8"), `decoy:${name}\n`, `decoy ${name} untouched`);
  }
  assert.deepEqual(canonicalLeftovers(root), []);
});

test("unexpected files in the destination refuse replacement and are preserved", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const before = exportBytes(root, "genuine");
  writeFileSync(join(root, "runs/genuine/review-notes.txt"), "mine\n");
  await assert.rejects(generatePublicExport(exportArgs(root, "genuine")), /Refusing to replace export.*review-notes\.txt/);
  assert.deepEqual(exportBytes(root, "genuine"), before);
  assert.equal(readFileSync(join(root, "runs/genuine/review-notes.txt"), "utf8"), "mine\n");
  assert.deepEqual(canonicalLeftovers(root), []);
  rmSync(join(root, "runs/genuine/review-notes.txt"));
  await generatePublicExport(exportArgs(root, "genuine"));
  assert.deepEqual(exportBytes(root, "genuine"), before);
});

test("unexpected subdirectories in the destination refuse replacement and are preserved", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const before = exportBytes(root, "genuine");
  mkdirSync(join(root, "runs/genuine/notes.d"), { recursive: true });
  writeFileSync(join(root, "runs/genuine/notes.d/inside.txt"), "inside\n");
  await assert.rejects(generatePublicExport(exportArgs(root, "genuine")), /unexpected directory "notes\.d"/);
  assert.deepEqual(exportBytes(root, "genuine"), before);
  assert.equal(readFileSync(join(root, "runs/genuine/notes.d/inside.txt"), "utf8"), "inside\n");
  assert.deepEqual(canonicalLeftovers(root), []);
});

test("backup cleanup failure is reported as cleanup-pending and retried next invocation", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const before = exportBytes(root, "genuine");
  const publishDeps = {
    rmSync: (path, opts) => {
      if (String(path).includes("-backup-")) throw new Error("injected backup deletion failure");
      return rmSync(path, opts);
    },
  };
  const pending = await generatePublicExport({ ...exportArgs(root, "genuine"), publishDeps });
  assert.equal(pending.cleanupPending, true, "publication succeeded; cleanup is pending, not a failure");
  assert.equal(pending.summary.verifiedDecision, "PROVED");
  assert.deepEqual(exportBytes(root, "genuine"), before, "new bundle is live and valid");
  assert.equal(canonicalLeftovers(root).length, 1, "backup retained for next invocation");

  const cleaned = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(cleaned.cleanupPending, false);
  assert.deepEqual(exportBytes(root, "genuine"), before);
  assert.deepEqual(canonicalLeftovers(root), []);
});

test("when rollback itself fails, the backup remains and the next invocation recovers it", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const before = exportBytes(root, "genuine");
  let renameCalls = 0;
  const publishDeps = {
    renameSync: (from, to) => {
      renameCalls += 1;
      if (renameCalls === 2 || renameCalls === 3) throw new Error("injected rename failure");
      return renameSync(from, to);
    },
  };
  await assert.rejects(generatePublicExport({ ...exportArgs(root, "genuine"), publishDeps }), /injected rename failure/);
  assert.equal(existsSync(join(root, "runs/genuine")), false, "destination absent after failed swap + failed rollback");
  assert.equal(canonicalLeftovers(root).length, 1, "canonical backup retained");

  const recovered = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(recovered.summary.verifiedDecision, "PROVED");
  assert.deepEqual(exportBytes(root, "genuine"), before);
  assert.deepEqual(canonicalLeftovers(root), []);
});

test("recovery refuses a backup containing unexpected files and preserves everything", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const before = exportBytes(root, "genuine");
  const runsDir = join(root, "runs");
  const backupName = ".export-genuine-backup-123e4567-e89b-12d3-a456-426614174000";
  renameSync(join(runsDir, "genuine"), join(runsDir, backupName));
  writeFileSync(join(runsDir, backupName, "extra.txt"), "extra\n");
  assert.throws(() => recoverInterruptedPublication({ runsDir, runId: "genuine" }), /Refusing to clean backup.*extra\.txt/);
  assert.equal(existsSync(join(runsDir, "genuine")), false, "destination still absent");
  assert.equal(readFileSync(join(runsDir, backupName, "extra.txt"), "utf8"), "extra\n");
  rmSync(join(runsDir, backupName, "extra.txt"));
  const recovered = recoverInterruptedPublication({ runsDir, runId: "genuine" });
  assert.equal(recovered.action, "restored-backup");
  assert.deepEqual(exportBytes(root, "genuine"), before);
});

// --- D.5.2.1 strict-sanitization regressions ---

function rewriteExportEvents(dir, transform) {
  const file = join(dir, "events.jsonl");
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  writeFileSync(file, transform(lines).map((l) => JSON.stringify(l)).join("\n") + "\n");
}

test("invalid-timestamp replay event is excluded and downgrades the public verified decision", async () => {
  const { root, dir } = await genuineProvedRun();
  rewriteExportEvents(dir, (lines) => lines.map((e) => e.action === "replay" ? { ...e, ts: "bogus" } : e));
  const { summary, data } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.recordedDecision, "PROVED");
  assert.equal(summary.verifiedDecision, "INCOMPLETE", "excluded replay cannot support a public PROVED");
  assert.equal(data.overall, "INCOMPLETE");
  assert.ok(summary.limitations.some((l) => l.code === "replay_evidence_missing"));
  assert.ok(!readFileSync(join(root, "runs/genuine/events.jsonl"), "utf8").includes('"action":"replay"'));
});

test("invalid-timestamp clean event is excluded and downgrades the public verified decision", async () => {
  const { root, dir } = await genuineProvedRun();
  rewriteExportEvents(dir, (lines) => lines.map((e) => e.action === "clean" ? { ...e, ts: "bogus" } : e));
  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "INCOMPLETE");
  assert.equal(summary.tests.augmentedPasses, null);
  assert.ok(summary.limitations.some((l) => l.code === "clean_suite_inconsistent"));
});

test("invalid-timestamp resume-completed/reused events do not inflate recovery counts", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-resume-counts";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const counters = newCounters();
  assert.equal(await resumeOnce(runId, root, makeServices(counters, { providerScript: {} })), 0);
  const dir = join(root, ".state", runId);

  rewriteExportEvents(dir, (lines) => lines.map((e) => e.action === "resume-completed" ? { ...e, ts: "bogus" } : e));
  let exported = await generatePublicExport(exportArgs(root, runId));
  assert.equal(exported.summary.recovery.attempts, 1);
  assert.equal(exported.summary.recovery.completedRecoveries, 0, "excluded resume-completed cannot count");
  assert.equal(exported.summary.verifiedDecision, "PROVED");

  const genuineEvents = readFileSync(join(dir, "events.jsonl"), "utf8");
  rewriteExportEvents(dir, (lines) => lines.map((e) => e.action === "authoring-reused" ? { ...e, ts: "bogus" } : e));
  exported = await generatePublicExport(exportArgs(root, runId));
  assert.equal(exported.summary.authoring.reusedEvents, 0, "excluded reuse event cannot count");
  assert.ok(genuineEvents.includes("authoring-reused"));
});

test("marker filenames are dropped; archive names become a boolean indicator only", async () => {
  const { root, dir } = await genuineProvedRun();
  const eventsPath = join(dir, "events.jsonl");
  const lines = readFileSync(eventsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const firstTs = lines[0].ts;
  const tampered = lines.map((e) => {
    if (e.action === "authoring-started") return { ...e, filename: "test/witness-SECRET-MARKER.test.js" };
    if (e.action === "authoring-completed") return { ...e, filename: "C:\\\\Users\\\\alice\\\\secret.txt" };
    return e;
  });
  tampered.push({ ts: firstTs, runId: "genuine", sha: lines[0].sha, action: "baseline-rejected", reason: "x", archive: "before.invalid-SECRET-MARKER.json" });
  writeFileSync(eventsPath, tampered.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "PROVED");
  const combined = allExportText(root, "genuine");
  for (const marker of ["SECRET-MARKER", "alice", "secret.txt"]) {
    assert.ok(!combined.includes(marker), `marker leaked: ${marker}`);
  }
  const exported = readFileSync(join(root, "runs/genuine/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const started = exported.find((e) => e.action === "authoring-started");
  assert.ok(started && !("filename" in started), "non-constructed witness filename omitted");
  const rejected = exported.find((e) => e.action === "baseline-rejected");
  assert.equal(rejected?.archived, true);
  assert.ok(!("archive" in (rejected ?? {})), "raw archive filename never exported");
});

test("a survivor file other than src/gate.js yields no selected mutation and no marker leak", async () => {
  const { root, dir } = await genuineProvedRun();
  const evidencePath = join(dir, "evidence.json");
  const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
  evidence.survivor.file = "src/SECRET-MARKER.js";
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "INCOMPLETE");
  assert.equal(summary.mutation.selected, null);
  assert.ok(!allExportText(root, "genuine").includes("SECRET-MARKER"));
});

// --- D.5.2.1 strict-sanitization regressions ---
// Synthetic private markers are planted in individual persisted fields;
// none may appear in any exported file (events/summary/morning).

function allExportText(root, runId) {
  const base = join(root, "runs", runId);
  return ["events.jsonl", "summary.json", "morning.md"]
    .map((name) => readFileSync(join(base, name), "utf8"))
    .join("\n");
}

test("survivor original/replacement/fingerprint markers never reach public output", async () => {
  const { root, dir } = await genuineProvedRun();
  const evidencePath = join(dir, "evidence.json");
  const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
  evidence.survivor.original = "ORIGINAL-SECRET-MARKER";
  evidence.survivor.replacement = "REPLACEMENT-SECRET-MARKER";
  evidence.survivor.fingerprint = "FINGERPRINT-SECRET-MARKER";
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));

  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "INCOMPLETE", "tampered survivor identity cannot verify");
  assert.equal(summary.mutation.selected.mutationId, `src/gate.js:1:${COLUMN}:BooleanLiteral`);
  assert.deepEqual(Object.keys(summary.mutation.selected).sort(), ["column", "file", "line", "mutationId", "mutator"]);
  const combined = allExportText(root, "genuine");
  for (const marker of ["ORIGINAL-SECRET-MARKER", "REPLACEMENT-SECRET-MARKER", "FINGERPRINT-SECRET-MARKER"]) {
    assert.ok(!combined.includes(marker), `marker leaked: ${marker}`);
  }
});

test("Scout BEHAVIOR/WHY prose and planted paths never reach public output", async () => {
  const { root, dir } = await genuineProvedRun();
  writeFileSync(join(dir, "handoff.json"), JSON.stringify({
    claim: "BEHAVIOR: BEHAVIOR-SECRET-MARKER C:\\\\Users\\\\alice\\\\secret.txt /home/alice/secret.txt\nINPUT: y\nEXPECTED: z\nWHY: WHY-SECRET-MARKER",
    verdict: ACCEPT_TEXT,
  }, null, 2));
  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "PROVED", "template prose does not depend on raw claim text");
  const combined = allExportText(root, "genuine");
  for (const marker of ["BEHAVIOR-SECRET-MARKER", "WHY-SECRET-MARKER", "alice", "secret.txt"]) {
    assert.ok(!combined.includes(marker), `marker leaked: ${marker}`);
  }
  assert.match(combined, /survived the existing suite without a failing assertion/);
  assert.match(combined, /passes on the original code and fails by assertion on the altered code, so it detects this specific mutation/);
});

test("nested augmentedPasses and object baselinePasses never spread into the summary", async () => {
  const { root, dir } = await genuineProvedRun();
  const eventsPath = join(dir, "events.jsonl");
  const genuineEvents = readFileSync(eventsPath, "utf8");
  const lines = genuineEvents.trim().split("\n").map((l) => JSON.parse(l))
    .map((e) => e.action === "clean" ? { ...e, passes: [2, { secret: "NESTED-SECRET-MARKER" }] } : e);
  writeFileSync(eventsPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  let exportOut = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(exportOut.summary.tests.augmentedPasses, null);
  assert.equal(exportOut.summary.verifiedDecision, "INCOMPLETE");
  assert.ok(!allExportText(root, "genuine").includes("NESTED-SECRET-MARKER"));

  writeFileSync(eventsPath, genuineEvents);
  const recoveryPath = join(dir, "recovery.json");
  const recovery = JSON.parse(readFileSync(recoveryPath, "utf8"));
  recovery.baselinePasses = { secret: "NESTED2-SECRET-MARKER" };
  writeFileSync(recoveryPath, JSON.stringify(recovery, null, 2));
  exportOut = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(exportOut.summary.tests.baselinePasses, 1, "falls back to the validated baseline event count");
  assert.ok(!allExportText(root, "genuine").includes("NESTED2-SECRET-MARKER"));
});

test("bogus checkpoint phases, invalid timestamps, and arbitrary decisions are excluded consistently", async () => {
  const { root, dir } = await genuineProvedRun();
  const eventsPath = join(dir, "events.jsonl");
  const genuineLines = readFileSync(eventsPath, "utf8").trim().split("\n");
  const genuineParsed = genuineLines.map((l) => JSON.parse(l));
  const firstTs = genuineParsed[0].ts;
  const appended = [
    JSON.stringify({ ts: firstTs, runId: "genuine", sha: "0".repeat(40), action: "checkpoint-restored", phase: "bogus-phase" }),
    JSON.stringify({ ts: "not-a-date", runId: "genuine", sha: "0".repeat(40), action: "decision", status: "HOLD" }),
    JSON.stringify({ ts: firstTs, runId: "genuine", sha: "0".repeat(40), action: "decision", status: "MAYBE" }),
  ];
  writeFileSync(eventsPath, [...genuineLines, ...appended].join("\n") + "\n");

  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.deepEqual(summary.recovery.checkpointPhases, [], "bogus phase never enters the summary");
  assert.equal(summary.recordedDecision, "PROVED", "recorded decision comes from sanitized events only");
  assert.equal(summary.verifiedDecision, "PROVED", "invalid appended events cannot downgrade or upgrade");
  const exported = readFileSync(join(root, "runs/genuine/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(summary.startedAt, exported[0].ts);
  assert.equal(summary.endedAt, exported.at(-1).ts);
  const combined = allExportText(root, "genuine");
  assert.ok(!combined.includes("bogus-phase"));
  assert.ok(!combined.includes("MAYBE"));
  assert.ok(summary.limitations.some((l) => l.code === "events_excluded" && l.count === 2));
});

test("parser errors surface only as structured limitation codes", async () => {
  const { root, dir } = await genuineProvedRun();
  writeFileSync(join(dir, "before.json"), "{ not json");
  const { summary } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(summary.verifiedDecision, "INCOMPLETE");
  assert.ok(summary.limitations.every((l) => /^[a-z_]+$/.test(l.code)), `limitations must be codes: ${JSON.stringify(summary.limitations)}`);
  assert.ok(summary.limitations.some((l) => l.code === "baseline_evidence_inconsistent"));
  const combined = allExportText(root, "genuine");
  assert.ok(!combined.includes("Unexpected token"), "raw parser errors never exported");
});

// --- D.5.2.2 ambiguous-recovery regressions ---

test("complete backup beside an empty destination is preserved and refused, then restorable", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const v1 = exportBytes(root, "genuine");
  const runsDir = join(root, "runs");
  const backupName = ".export-genuine-backup-123e4567-e89b-12d3-a456-426614174000";
  renameSync(join(runsDir, "genuine"), join(runsDir, backupName));
  mkdirSync(join(runsDir, "genuine"), { recursive: true });

  assert.throws(() => recoverInterruptedPublication({ runsDir, runId: "genuine" }), /complete backup exists alongside an incomplete destination/);
  assert.deepEqual(readdirSync(join(runsDir, "genuine")), [], "empty destination preserved");
  assert.equal(readFileSync(join(runsDir, backupName, "summary.json"), "utf8"), v1.summary, "backup preserved");

  rmSync(join(runsDir, "genuine"), { recursive: true });
  const recovered = recoverInterruptedPublication({ runsDir, runId: "genuine" });
  assert.equal(recovered.action, "restored-backup");
  assert.deepEqual(exportBytes(root, "genuine"), v1);
  assert.deepEqual(canonicalLeftovers(root), []);
});

test("complete backup beside a partially populated destination is preserved and refused", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const v1 = exportBytes(root, "genuine");
  const runsDir = join(root, "runs");
  const backupName = ".export-genuine-backup-123e4567-e89b-12d3-a456-426614174000";
  cpSync(join(runsDir, "genuine"), join(runsDir, backupName), { recursive: true });
  rmSync(join(runsDir, "genuine/summary.json"));
  rmSync(join(runsDir, "genuine/morning.md"));

  assert.throws(() => recoverInterruptedPublication({ runsDir, runId: "genuine" }), /incomplete destination/);
  assert.equal(readFileSync(join(runsDir, "genuine/events.jsonl"), "utf8"), v1.events, "partial destination preserved");
  assert.equal(readFileSync(join(runsDir, backupName, "summary.json"), "utf8"), v1.summary, "complete backup preserved");

  rmSync(join(runsDir, "genuine"), { recursive: true });
  assert.equal(recoverInterruptedPublication({ runsDir, runId: "genuine" }).action, "restored-backup");
  assert.deepEqual(exportBytes(root, "genuine"), v1);
});

test("multiple complete backups are ambiguous: all preserved, none chosen by name ordering", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const v1 = exportBytes(root, "genuine");
  const runsDir = join(root, "runs");
  const backupA = ".export-genuine-backup-00000000-0000-4000-8000-00000000000a";
  const backupB = ".export-genuine-backup-ffffffff-ffff-4fff-bfff-ffffffffffff";
  cpSync(join(runsDir, "genuine"), join(runsDir, backupA), { recursive: true });
  cpSync(join(runsDir, "genuine"), join(runsDir, backupB), { recursive: true });
  writeFileSync(join(runsDir, backupB, "summary.json"), "different backup content\n");

  assert.throws(() => recoverInterruptedPublication({ runsDir, runId: "genuine" }), /Ambiguous recovery state/);
  assert.equal(readFileSync(join(runsDir, backupA, "summary.json"), "utf8"), v1.summary, "backup A preserved");
  assert.equal(readFileSync(join(runsDir, backupB, "summary.json"), "utf8"), "different backup content\n", "backup B preserved");
  assert.deepEqual(exportBytes(root, "genuine"), v1, "destination untouched");
});

test("staging with unrelated contents is preserved and refuses cleanup", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const v1 = exportBytes(root, "genuine");
  const runsDir = join(root, "runs");
  const stagingName = ".export-genuine-tmp-123e4567-e89b-12d3-a456-426614174001";
  mkdirSync(join(runsDir, stagingName), { recursive: true });
  writeFileSync(join(runsDir, stagingName, "notes.txt"), "keep me\n");
  assert.throws(() => recoverInterruptedPublication({ runsDir, runId: "genuine" }), /staging directory.*notes\.txt/s);
  assert.equal(readFileSync(join(runsDir, stagingName, "notes.txt"), "utf8"), "keep me\n", "unrelated staging content preserved");
  assert.deepEqual(exportBytes(root, "genuine"), v1);

  rmSync(join(runsDir, stagingName, "notes.txt"));
  mkdirSync(join(runsDir, stagingName, "subdir"), { recursive: true });
  writeFileSync(join(runsDir, stagingName, "subdir", "inside.txt"), "inside\n");
  assert.throws(() => recoverInterruptedPublication({ runsDir, runId: "genuine" }), /unexpected directory "subdir"/);
  assert.equal(readFileSync(join(runsDir, stagingName, "subdir/inside.txt"), "utf8"), "inside\n");

  rmSync(join(runsDir, stagingName, "subdir"), { recursive: true });
  const recovered = recoverInterruptedPublication({ runsDir, runId: "genuine" });
  assert.equal(recovered.stagingRemoved, 1, "partial managed staging bundle is cleanable");
  assert.equal(existsSync(join(runsDir, stagingName)), false);
  assert.deepEqual(exportBytes(root, "genuine"), v1);
});

test("D5.3 public PROVED presentation mirrors the private layout without private links", async () => {
  const { root } = await genuineProvedRun();
  await generatePublicExport(exportArgs(root, "genuine"));
  const { morning } = readExport(root, "genuine");
  assert.match(morning, /^# 🌙 Night Witness/m);
  assert.match(morning, /> \[!IMPORTANT\]\n> \*\*Verified: a regression test is ready for human review\.\*\*/);
  assert.match(morning, /### ⚡ Before \/ After Impact[\s\S]*\| Mutation score \| 0\.00% \| 100\.00% \| \+100\.00 pp \|/);
  assert.match(morning, /not an overnight run/);
  assert.ok(!morning.includes("Overnight Impact"));
  assert.match(morning, /\| Human review \| Approve, revise, or reject the patch \| Required — nothing merges automatically \|/);
  assert.match(morning, /\| Verified patch available \| ✅ Passed \(in private run, not exported\) \|/);
  assert.match(morning, /### 📎 Evidence — Limitations/);
  const hrefs = [...morning.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(hrefs.length >= 2);
  for (const href of hrefs) assert.ok(["events.jsonl", "summary.json"].includes(href), `unexpected public link ${href}`);
  assert.ok(!morning.includes("witness.patch]("), "no private patch link in the public report");
  assert.ok(!morning.includes("assertion.tap"), "no private TAP reference in the public report");
});

test("D5.3.1 public presentation accuracy: receipts, Scout, replay, patch, survivors, recovery, dedupe", async () => {
  const { root } = await genuineProvedRun();
  const { summary, data } = await generatePublicExport(exportArgs(root, "genuine"));
  assert.equal(data.overall, "PROVED");
  const base = renderPublicMorning({ data, summary });
  assert.ok(!base.includes("Recorded decision"), "identical recorded decision is not duplicated");
  assert.match(base, /No surviving mutations remain in the after-witness scan/);
  assert.match(base, /so it detects this specific mutation/);
  const failed = renderPublicMorning({ data: { ...data, receiptCounts: { completed: 0, failed: 2, intent: 0, corrupt: 0 } }, summary });
  assert.match(failed, /\| Witness authoring \| ❌ Failed \(2 failed attempt\(s\)\) \|/);
  assert.match(failed, /\| Tirion \|[^|]*\| 2 failed attempt\(s\) \|/);
  assert.ok(!failed.includes("attempt(s) recorded"), "recorded attempts alone never read as success");
  const uncertain = renderPublicMorning({ data: { ...data, receiptCounts: { completed: 0, failed: 0, intent: 1, corrupt: 0 } }, summary });
  assert.match(uncertain, /\| Witness authoring \| ⚠️ Requires attention \(1 uncertain intent\(s\)\) \|/);
  const absent = renderPublicMorning({ data: { ...data, receiptCounts: { completed: 0, failed: 0, intent: 0, corrupt: 0 } }, summary });
  assert.match(absent, /\| Witness authoring \| — Unavailable \|/);
  const noClaim = renderPublicMorning({ data: { ...data, claim: "" }, summary });
  assert.match(noClaim, /\| Omega Scout \|[^|]*\| Unavailable — no claim evidence \|/);
  assert.match(noClaim, /Behavior at risk \(Scout\):\*\* Unavailable/);
  assert.ok(!noClaim.includes("identified in validated evidence"));
  const noReplay = renderPublicMorning({ data: { ...data, replayValidated: false, replayState: "missing" }, summary });
  assert.match(noReplay, /Why the proposed assertion matters:\*\* Unavailable/);
  assert.ok(!noReplay.includes("proves this behavior is now covered"));
  const noPatch = renderPublicMorning({ data: { ...data, artifacts: { ...data.artifacts, patch: false } }, summary });
  assert.match(noPatch, /Reviewable patch:\*\* Not available — no patch artifact is present/);
  assert.match(noPatch, /Verified patch available \| — Unavailable \(not available\) \|/);
  const survivors = renderPublicMorning({ data, summary: { ...summary, mutation: { ...summary.mutation, remainingSurvivors: 4 } } });
  assert.match(survivors, /4 mutation\(s\) still survive in the after-witness scan/);
  assert.match(survivors, /not complete mutation coverage/);
  const attemptedSummary = { ...summary, recovery: { ...summary.recovery, attempts: 2, completedRecoveries: 0 } };
  const attempted = renderPublicMorning({ data: { ...data, rejectedRecoveryAttempts: 1 }, summary: attemptedSummary });
  assert.match(attempted, /Recovery occurred:\*\* Attempted — not completed/);
  assert.match(attempted, /Rejected recovery attempts:\*\* 1/);
  assert.ok(!attempted.includes("Recovery occurred:** Yes"));
  const differ = renderPublicMorning({ data: { ...data, recordedDecision: "HOLD" }, summary });
  assert.match(differ, /Recorded decision:\*\* HOLD/);
  assert.match(differ, /Verified decision:\*\* PROVED/);
});
