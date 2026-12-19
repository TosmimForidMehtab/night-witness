import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { resumeOnce, runOnce } from "../src/once.js";
import { loadSavedCheckpoint } from "../src/omega/checkpoints.js";
import { loadAuthoringState } from "../src/omega/receipts.js";
import { acquireRunLock } from "../src/omega/run-lock.js";
import { parseMutationReport } from "../src/mutation/parse.js";

// Offline resume integration: real Omega runner + scripted echo providers +
// isolated temporary git repositories. Interruption is simulated either by
// a SIGKILLed child process (test/fixtures/once-child.mjs) or is simply
// the state left by a completed genuine run. No live model/worker calls.

// Constants must match test/fixtures/once-child.mjs.
const SOURCE = 'export function evaluateGate() { return { allowed: true, reason: "ok" }; }\n';
const COLUMN = SOURCE.indexOf("true") + 1;
const FILENAME = `test/witness-1-${COLUMN}.test.js`;
const FINGERPRINT = `src/gate.js:1:${COLUMN}:1:${COLUMN + 4}:BooleanLiteral:"false"`;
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
const SCOUT_TEXT = "BEHAVIOR: fixture allows requests";
const ACCEPT_TEXT = "VERDICT: ACCEPT\nREASON: The boolean changes.";
const CHILD = fileURLToPath(new URL("./fixtures/once-child.mjs", import.meta.url));

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), "nw-resume-"));
  dirs.push(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(root, ".gitignore"), ".state/\n");
  git("add", ".gitignore");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Fixture");
  const sha = git("rev-parse", "HEAD").trim();
  return { root, git, sha };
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

function makeServices(counters, { providerScript = {}, scanAfter = "Killed" } = {}) {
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
              id: "0",
              mutatorName: "BooleanLiteral",
              replacement: "false",
              status: after ? scanAfter : "Survived",
              location: { start: { line: 1, column: COLUMN }, end: { line: 1, column: COLUMN + 4 } },
            }],
          },
        },
      };
      writeFileSync(destination, JSON.stringify(raw));
      return parseMutationReport(raw);
    },
    worker: async ({ scratchDir }) => {
      counters.worker += 1;
      writeFileSync(join(scratchDir, FILENAME), WITNESS);
      return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
    },
  };
}

function runDirOf(root, runId) {
  return join(root, ".state", runId);
}
function eventsOf(root, runId) {
  const file = join(runDirOf(root, runId), "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
function interruptViaChild(root, runId) {
  // Progress log lives outside the fixture repo so the working tree stays
  // clean for resumeOnce's clean-tree check (child writes it by path).
  const progressDir = mkdtempSync(join(tmpdir(), "nw-resume-progress-"));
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
  assert.equal(lines.filter((l) => l === "provider:scout").length, 1);
  assert.equal(lines.filter((l) => l === "provider:examiner").length, 1);
  assert.equal(lines.filter((l) => l === "author-invoked").length, 1);
  assert.equal(lines.filter((l) => l === "scan-after-killing").length, 1);
}

test("cross-process: resume after SIGKILL during verification recovers without repeating work, then is idempotent", async () => {
  const { root, sha } = fixtureRepo();
  const runId = "cross-resume";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);

  const dir = runDirOf(root, runId);
  const recovery = JSON.parse(readFileSync(join(dir, "recovery.json"), "utf8"));
  assert.equal(recovery.sha, sha);
  assert.equal(recovery.runnerRevision, sha);
  assert.equal(recovery.baselinePasses, 1);
  assert.equal(recovery.fingerprint, FINGERPRINT);
  const saved1 = loadSavedCheckpoint(join(root, ".state"), runId);
  assert.equal(saved1.checkpoint.phase, "after_superstep");
  assert.equal(saved1.checkpoint.superstep, 2);
  const receipt = loadAuthoringState(join(root, ".state"), {
    runId, sha, fingerprint: FINGERPRINT, attempt: 1, filename: FILENAME,
  });
  assert.equal(receipt.kind, "completed");
  const eventsBefore = eventsOf(root, runId);
  assert.ok(!eventsBefore.some((e) => e.action === "decision"), "no decision recorded before interruption");

  const counters = newCounters();
  const code = await resumeOnce(runId, root, makeServices(counters, { providerScript: {} }));
  assert.equal(code, 0);
  assert.deepEqual(counters.provider, {}, "no agent calls on resume");
  assert.equal(counters.worker, 0, "persisted witness reused, author not invoked");
  assert.equal(counters.sonar, 0, "Sonar evidence reused, not re-read");
  assert.equal(counters.prepare, 1, "fresh snapshot reconstructed once");
  assert.equal(counters.scan.length, 1, "only the after-verification scan runs (baseline reused)");
  assert.match(counters.scan[0], /after-1\.json$/);

  const eventsAfter = eventsOf(root, runId);
  assert.deepEqual(eventsAfter.slice(0, eventsBefore.length), eventsBefore, "historical events preserved verbatim");
  const appended = eventsAfter.slice(eventsBefore.length).map((e) => e.action);
  for (const action of ["resume-started", "checkpoint-restored", "baseline-reused", "evidence-reused", "authoring-reused", "decision", "resume-completed"]) {
    assert.ok(appended.includes(action), `missing appended event ${action} in ${appended.join(",")}`);
  }
  assert.equal(eventsAfter.at(-1).action, "resume-completed");
  assert.equal(eventsAfter.filter((e) => e.action === "decision").at(-1).status, "PROVED");
  assert.match(readFileSync(join(dir, "witness.patch"), "utf8"), /witness-1-/);

  const saved2 = loadSavedCheckpoint(join(root, ".state"), runId);
  assert.equal(saved2.originalWorkflowRunId, saved1.originalWorkflowRunId);
  const patchBefore = readFileSync(join(dir, "witness.patch"), "utf8");

  // Repeated resume of the completed run: original decision, zero work.
  const counters2 = newCounters();
  const code2 = await resumeOnce(runId, root, makeServices(counters2, { providerScript: {} }));
  assert.equal(code2, 0);
  assert.deepEqual(counters2.provider, {});
  assert.equal(counters2.worker, 0);
  assert.equal(counters2.prepare, 0);
  assert.equal(counters2.scan.length, 0);
  assert.equal(counters2.sonar, 0);
  assert.equal(readFileSync(join(dir, "witness.patch"), "utf8"), patchBefore, "no duplicate output artifacts");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "handoff.json"), "utf8")), { claim: SCOUT_TEXT, verdict: ACCEPT_TEXT }, "recovered handoff.json carries original agent outputs");
  assert.equal(eventsOf(root, runId).filter((e) => e.action === "decision").length, 1, "decision recorded exactly once");
});

test("cross-process: recovery that cannot prove the kill HOLDs, then stays HOLD without work", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-hold";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);

  const counters = newCounters();
  const code = await resumeOnce(runId, root, makeServices(counters, { providerScript: {}, scanAfter: "Survived" }));
  assert.equal(code, 1);
  assert.deepEqual(counters.provider, {}, "agents not repeated on the HOLD recovery");
  assert.equal(counters.worker, 1, "only the revision attempt authors in the resumed process");
  const events = eventsOf(root, runId);
  assert.equal(events.at(-1).action, "resume-completed");
  assert.equal(events.filter((e) => e.action === "decision").at(-1).status, "HOLD");
  assert.equal(existsSync(join(runDirOf(root, runId), "witness.patch")), false);
  const receipt2 = loadAuthoringState(join(root, ".state"), {
    runId, sha: events[0].sha, fingerprint: FINGERPRINT, attempt: 2, filename: FILENAME,
  });
  assert.equal(receipt2.kind, "completed");

  const counters2 = newCounters();
  const code2 = await resumeOnce(runId, root, makeServices(counters2, { providerScript: {}, scanAfter: "Survived" }));
  assert.equal(code2, 1, "repeated resume returns the original HOLD");
  assert.deepEqual(counters2.provider, {});
  assert.equal(counters2.worker, 0);
  assert.equal(counters2.prepare, 0);
  assert.equal(counters2.scan.length, 0);
});

test("resume rejects a missing run directory and missing/corrupt recovery state without invocations", async () => {
  const { root } = fixtureRepo();
  const counters = newCounters();
  const services = makeServices(counters, {});
  await assert.rejects(resumeOnce("nope", root, services), /No run state found/);
  assert.deepEqual(counters.provider, {});

  // Directory exists but recovery state was never persisted.
  mkdirSync(runDirOf(root, "empty-run"), { recursive: true });
  assert.equal(await resumeOnce("empty-run", root, services), 1);
  assert.equal(eventsOf(root, "empty-run").at(-1).action, "resume-rejected");
  assert.equal(eventsOf(root, "empty-run").filter((e) => e.action === "decision").length, 0);
  assert.match(eventsOf(root, "empty-run").at(-1).reason, /Missing recovery state/);

  // Corrupt recovery state.
  mkdirSync(runDirOf(root, "bad-run"), { recursive: true });
  writeFileSync(join(runDirOf(root, "bad-run"), "recovery.json"), "{ not json");
  assert.equal(await resumeOnce("bad-run", root, services), 1);
  assert.equal(eventsOf(root, "bad-run").at(-1).action, "resume-rejected");
  assert.match(eventsOf(root, "bad-run").at(-1).reason, /Corrupt recovery state/);
  assert.deepEqual(counters.provider, {});
  assert.equal(counters.worker, 0);
  assert.equal(counters.prepare, 0);
});

async function genuineProvedRun(t) {
  const { root, git, sha } = fixtureRepo();
  const counters = newCounters();
  const services = makeServices(counters, {
    providerScript: { scout: [{ text: SCOUT_TEXT }], examiner: [{ text: ACCEPT_TEXT }] },
  });
  assert.equal(await runOnce("genuine", root, services), 0);
  return { root, git, sha, dir: runDirOf(root, "genuine") };
}

test("resume rejects a changed source revision before any invocation", async () => {
  const { root, git, dir } = await genuineProvedRun();
  writeFileSync(join(root, "change.txt"), "changed\n");
  git("add", "change.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Change");
  const counters = newCounters();
  assert.equal(await resumeOnce("genuine", root, makeServices(counters, {})), 1);
  assert.deepEqual(counters.provider, {});
  assert.equal(counters.worker, 0);
  assert.equal(counters.prepare, 0);
  assert.equal(counters.scan.length, 0);
  assert.match(eventsOf(root, "genuine").at(-1).reason, /Source revision changed/);
  assert.ok(dir);
});

test("resume rejects an incompatible runner revision before any invocation", async () => {
  const { root, dir } = await genuineProvedRun();
  const recovery = JSON.parse(readFileSync(join(dir, "recovery.json"), "utf8"));
  recovery.runnerRevision = "0".repeat(40);
  writeFileSync(join(dir, "recovery.json"), JSON.stringify(recovery, null, 2));
  const counters = newCounters();
  assert.equal(await resumeOnce("genuine", root, makeServices(counters, {})), 1);
  assert.deepEqual(counters.provider, {});
  assert.equal(counters.worker, 0);
  assert.equal(counters.prepare, 0);
  assert.equal(counters.scan.length, 0);
  assert.match(eventsOf(root, "genuine").at(-1).reason, /Runner revision changed/);
});

test("resume HOLDs when a regenerated baseline contradicts the selected mutation", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-baseline";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const dir = runDirOf(root, runId);
  rmSync(join(dir, "before.json"), { force: true });

  const counters = newCounters();
  const services = makeServices(counters, { providerScript: {} });
  services.scanSnapshot = (snapshotDir, destination) => {
    counters.scan.push(String(destination));
    const raw = {
      files: {
        "src/gate.js": {
          language: "javascript",
          source: SOURCE,
          mutants: [{
            id: "0", mutatorName: "BooleanLiteral", replacement: "false", status: "Killed",
            location: { start: { line: 1, column: COLUMN }, end: { line: 1, column: COLUMN + 4 } },
          }],
        },
      },
    };
    writeFileSync(destination, JSON.stringify(raw));
    return parseMutationReport(raw);
  };
  const code = await resumeOnce(runId, root, services);
  assert.equal(code, 1);
  assert.deepEqual(counters.provider, {});
  assert.equal(counters.worker, 0, "no authoring after contradictory baseline");
  assert.equal(counters.scan.length, 1, "only the regenerated baseline scan ran");
  assert.match(counters.scan[0], /before\.json$/);
  assert.equal(existsSync(join(dir, "witness.patch")), false, "never export a patch on contradictory baseline");
  assert.equal(existsSync(join(dir, "handoff.json")), false);
  const events = eventsOf(root, runId);
  assert.equal(events.at(-1).action, "resume-rejected", "retryable baseline rejection is not a terminal decision");
  assert.equal(events.filter((e) => e.action === "decision").length, 0);
  assert.match(events.at(-1).reason, /Regenerated baseline/);
});

test("resume rejects a corrupted baselinePasses against saved evidence with zero invocations", async () => {
  const { root, dir } = await genuineProvedRun();
  const recovery = JSON.parse(readFileSync(join(dir, "recovery.json"), "utf8"));
  recovery.baselinePasses = 999;
  writeFileSync(join(dir, "recovery.json"), JSON.stringify(recovery, null, 2));
  const counters = newCounters();
  const code = await resumeOnce("genuine", root, makeServices(counters, {}));
  assert.equal(code, 1);
  assert.deepEqual(counters.provider, {});
  assert.equal(counters.worker, 0, "no unnecessary second worker invocation");
  assert.equal(counters.prepare, 0);
  assert.equal(counters.scan.length, 0);
  const events = eventsOf(root, "genuine");
  assert.equal(events.filter((e) => e.action === "decision").length, 1, "original PROVED decision preserved");
  assert.equal(events.at(-1).action, "resume-rejected");
  assert.match(events.at(-1).reason, /Baseline pass count mismatch/);
});

test("resume restores a missing handoff.json from a finished checkpoint without work", async () => {
  const { root, dir } = await genuineProvedRun();
  rmSync(join(dir, "handoff.json"), { force: true });
  const counters = newCounters();
  const code = await resumeOnce("genuine", root, makeServices(counters, {}));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "handoff.json"), "utf8")), { claim: SCOUT_TEXT, verdict: ACCEPT_TEXT });
  assert.deepEqual(counters.provider, {});
  assert.equal(counters.worker, 0);
  assert.equal(counters.prepare, 0);
  assert.equal(counters.scan.length, 0);
});

test("a rejected resume against a completed PROVED run preserves its single terminal decision", async () => {
  const { root, dir } = await genuineProvedRun();
  const patchBefore = readFileSync(join(dir, "witness.patch"), "utf8");
  const recoveryPath = join(dir, "recovery.json");
  const genuineRecovery = readFileSync(recoveryPath, "utf8");
  const recovery = JSON.parse(genuineRecovery);
  recovery.runnerRevision = "0".repeat(40);
  writeFileSync(recoveryPath, JSON.stringify(recovery, null, 2));

  const rejected = newCounters();
  assert.equal(await resumeOnce("genuine", root, makeServices(rejected, {})), 1);
  assert.deepEqual(rejected.provider, {});
  assert.equal(rejected.worker, 0);
  let events = eventsOf(root, "genuine");
  assert.equal(events.filter((e) => e.action === "decision").length, 1, "exactly one terminal decision after rejection");
  assert.equal(events.filter((e) => e.action === "decision")[0].status, "PROVED");
  assert.equal(events.at(-1).action, "resume-rejected");
  assert.match(events.at(-1).reason, /Runner revision changed/);

  writeFileSync(recoveryPath, genuineRecovery);
  const restored = newCounters();
  assert.equal(await resumeOnce("genuine", root, makeServices(restored, {})), 0, "subsequent resume returns the original PROVED");
  assert.deepEqual(restored.provider, {});
  assert.equal(restored.worker, 0);
  events = eventsOf(root, "genuine");
  assert.equal(events.filter((e) => e.action === "decision").length, 1, "still exactly one terminal decision");
  assert.equal(events.at(-1).action, "resume-completed");
  assert.equal(readFileSync(join(dir, "witness.patch"), "utf8"), patchBefore);
});

function contradictoryScanServices(counters) {
  const services = makeServices(counters, { providerScript: {} });
  services.scanSnapshot = (snapshotDir, destination) => {
    counters.scan.push(String(destination));
    const mutant = (status) => ({
      id: status, mutatorName: "BooleanLiteral", replacement: "false", status,
      location: { start: { line: 1, column: COLUMN }, end: { line: 1, column: COLUMN + 4 } },
    });
    const raw = {
      files: {
        "src/gate.js": {
          language: "javascript",
          source: SOURCE,
          mutants: [mutant("Survived"), mutant("Killed")],
        },
      },
    };
    writeFileSync(destination, JSON.stringify(raw));
    return parseMutationReport(raw);
  };
  return services;
}

test("duplicate contradictory fingerprints are rejected on consecutive resume attempts", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-duplicate-baseline";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const dir = runDirOf(root, runId);
  rmSync(join(dir, "before.json"), { force: true });

  for (let attempt = 1; attempt <= 2; attempt++) {
    const counters = newCounters();
    const code = await resumeOnce(runId, root, contradictoryScanServices(counters));
    assert.equal(code, 1, `attempt ${attempt} must HOLD/reject`);
    assert.deepEqual(counters.provider, {});
    assert.equal(counters.worker, 0);
    assert.equal(counters.scan.length, 1, "only the regenerated baseline scan ran");
    assert.match(counters.scan[0], /before\.json$/);
    const events = eventsOf(root, runId);
    assert.equal(events.filter((e) => e.action === "decision").length, 0, "no terminal decision from rejected attempts");
    assert.equal(events.at(-1).action, "resume-rejected");
    assert.match(events.at(-1).reason, /exactly once/);
    const preserved = JSON.parse(readFileSync(join(dir, "before.json"), "utf8"));
    assert.deepEqual(preserved.files["src/gate.js"].mutants.map((m) => m.status).sort(), ["Killed", "Survived"],
      "contradictory baseline evidence is preserved for inspection");
  }
  assert.equal(eventsOf(root, runId).filter((e) => e.action === "resume-rejected").length, 2);
});

test("dirty working tree rejection is retryable and leaves exactly one terminal decision", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-dirty";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const eventsBefore = eventsOf(root, runId);

  writeFileSync(join(root, "changes.txt"), "dirty\n");
  const dirtyCounters = newCounters();
  assert.equal(await resumeOnce(runId, root, makeServices(dirtyCounters, { providerScript: {} })), 1);
  assert.deepEqual(dirtyCounters.provider, {});
  assert.equal(dirtyCounters.worker, 0);
  assert.equal(dirtyCounters.prepare, 0);
  assert.equal(dirtyCounters.scan.length, 0);
  let events = eventsOf(root, runId);
  assert.deepEqual(events.slice(0, eventsBefore.length), eventsBefore, "history preserved across rejection");
  assert.equal(events.at(-1).action, "resume-rejected");
  assert.match(events.at(-1).reason, /local changes/);
  assert.equal(events.filter((e) => e.action === "decision").length, 0);

  rmSync(join(root, "changes.txt"));
  const counters = newCounters();
  assert.equal(await resumeOnce(runId, root, makeServices(counters, { providerScript: {} })), 0, "successful retry after cleanup");
  assert.deepEqual(counters.provider, {});
  assert.equal(counters.worker, 0, "persisted witness reused on retry");
  events = eventsOf(root, runId);
  assert.equal(events.filter((e) => e.action === "decision").length, 1, "exactly one terminal decision after recovery");
  assert.equal(events.filter((e) => e.action === "decision")[0].status, "PROVED");
  assert.equal(events.at(-1).action, "resume-completed");
  assert.ok(existsSync(join(runDirOf(root, runId), "witness.patch")));
});

test("a held run lock rejects resume and once before any invocation, then releases", async () => {
  const { root, dir } = await genuineProvedRun();
  const stateDir = join(root, ".state");
  const lock = acquireRunLock(stateDir, "genuine");
  const eventsBefore = readFileSync(join(dir, "events.jsonl"), "utf8");
  try {
    const resumeCounters = newCounters();
    await assert.rejects(resumeOnce("genuine", root, makeServices(resumeCounters, {})), /locked by pid/);
    assert.deepEqual(resumeCounters.provider, {});
    assert.equal(resumeCounters.worker, 0);
    assert.equal(resumeCounters.prepare, 0);
    assert.equal(resumeCounters.scan.length, 0);
    assert.equal(resumeCounters.sonar, 0);

    const onceCounters = newCounters();
    await assert.rejects(runOnce("genuine", root, makeServices(onceCounters, {})), /locked by pid/);
    assert.deepEqual(onceCounters.provider, {});
    assert.equal(onceCounters.worker, 0);
    assert.equal(onceCounters.prepare, 0);
  } finally {
    lock.release();
  }
  assert.equal(readFileSync(join(dir, "events.jsonl"), "utf8"), eventsBefore, "rejected attempts append no events");

  const counters = newCounters();
  assert.equal(await resumeOnce("genuine", root, makeServices(counters, {})), 0, "resume works again after release");
  assert.deepEqual(counters.provider, {});
});

test("invalid persisted baseline is archived byte-for-byte before a different valid regeneration", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-archive-baseline";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const dir = runDirOf(root, runId);

  // Uniquely identifiable invalid persisted report: duplicate fingerprints
  // with contradictory statuses plus a marker that must survive verbatim.
  const mutant = (status) => ({
    id: status, mutatorName: "BooleanLiteral", replacement: "false", status,
    location: { start: { line: 1, column: COLUMN }, end: { line: 1, column: COLUMN + 4 } },
  });
  const invalidBytes = JSON.stringify({
    _marker: "UNIQUE-INVALID-BASELINE-123",
    files: { "src/gate.js": { language: "javascript", source: SOURCE, mutants: [mutant("Survived"), mutant("Killed")] } },
  }, null, 2) + "\n";
  writeFileSync(join(dir, "before.json"), invalidBytes);

  const counters = newCounters();
  const code = await resumeOnce(runId, root, makeServices(counters, { providerScript: {} }));
  assert.equal(code, 0, "recovery proceeds with the regenerated valid baseline");
  assert.deepEqual(counters.provider, {});
  assert.equal(counters.worker, 0, "persisted witness reused");

  const archives = readdirSync(dir).filter((name) => name.startsWith("before.invalid-"));
  assert.equal(archives.length, 1, `expected exactly one archived invalid report, dir has ${readdirSync(dir).join(",")}`);
  assert.equal(readFileSync(join(dir, archives[0]), "utf8"), invalidBytes, "archived report is byte-for-byte the original invalid bytes");
  const regenerated = readFileSync(join(dir, "before.json"), "utf8");
  assert.notEqual(regenerated, invalidBytes);
  const regeneratedMutants = JSON.parse(regenerated).files["src/gate.js"].mutants;
  assert.equal(regeneratedMutants.length, 1);
  assert.equal(regeneratedMutants[0].status, "Survived", "new report is the validated regenerated baseline");

  const events = eventsOf(root, runId);
  const rejected = events.find((e) => e.action === "baseline-rejected");
  assert.ok(rejected, "baseline-rejected event recorded");
  assert.equal(rejected.archive, archives[0], "event names the relative archive filename");
  assert.match(rejected.reason, /exactly once/);
  assert.ok(!rejected.reason.includes("UNIQUE-INVALID"), "event carries no report contents");
  assert.equal(events.filter((e) => e.action === "decision").length, 1);
  assert.equal(events.filter((e) => e.action === "decision")[0].status, "PROVED");
});

test("failure to preserve an invalid baseline rejects recovery without regenerating", async () => {
  const { root } = fixtureRepo();
  const runId = "cross-archive-failure";
  const { result, progress } = interruptViaChild(root, runId);
  assertAbruptChild(result, progress);
  const dir = runDirOf(root, runId);
  // Replace before.json with a directory: reading it fails, and preserving
  // it byte-for-byte therefore fails too (EISDIR on read).
  rmSync(join(dir, "before.json"), { force: true });
  mkdirSync(join(dir, "before.json"));

  const counters = newCounters();
  const code = await resumeOnce(runId, root, makeServices(counters, { providerScript: {} }));
  assert.equal(code, 1);
  assert.deepEqual(counters.provider, {});
  assert.equal(counters.worker, 0);
  assert.equal(counters.scan.length, 0, "regeneration never runs when preservation fails");
  const events = eventsOf(root, runId);
  assert.equal(events.at(-1).action, "resume-rejected");
  assert.match(events.at(-1).reason, /Could not preserve invalid baseline report/);
  assert.equal(events.filter((e) => e.action === "decision").length, 0);
});
