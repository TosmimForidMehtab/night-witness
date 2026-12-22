import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { resumeOnce, runOnce } from "../src/once.js";
import { claimNextWork, completeWork, createShiftQueue, reconcileInProgress } from "../src/shift/queue.js";

// Synthetic gate and scripted responses. Run the real Omega graph, validator,
// isolated Node tests, assertion replay and patch writer without network access.
const source = 'export function evaluateGate() { return { allowed: true, reason: "ok" }; }\n';
const column = source.indexOf("true") + 1;
const filename = "test/witness-1-" + column + ".test.js";
const survivor = {
  file: "src/gate.js", line: 1, column, original: "true", replacement: "false",
  startPos: { line: 1, column }, endPos: { line: 1, column: column + 4 },
  fingerprint: "fixture", mutator: "BooleanLiteral", status: "Survived",
};
const witness = [
  'import assert from "node:assert/strict";',
  'import { test } from "node:test";',
  'import { evaluateGate } from "../src/gate.js";',
  "",
  'test("fixture allows the request", () => {',
  '  assert.deepEqual(evaluateGate({}), {"allowed":true,"reason":"ok"});',
  "});",
  "",
].join("\n");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "nw-once-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(root, ".gitignore"), ".state/\n");
  git("add", ".gitignore");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Fixture");
  const provider = new EchoModelProvider();
  const replies = ["The fixture allows requests.", "VERDICT: ACCEPT\nREASON: The boolean changes."];
  provider.generate = async () => ({ content: replies.shift() });
  const services = {
    model: "echo",
    providerRegistry: new ProviderRegistry().register(provider),
    readSonar: async () => ({ gate: "OK", coverage: 100, analysisId: "fixture" }),
    prepareSnapshot(_, dir) {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, "package.json"), '{"type":"module"}');
      writeFileSync(join(dir, "src/gate.js"), source);
      writeFileSync(join(dir, "test/gate.test.js"), 'import { evaluateGate } from "../src/gate.js";\nevaluateGate();\n');
    },
    scanSnapshot(dir) {
      const after = existsSync(join(dir, filename));
      return {
        counts: { total: 1 }, survivors: after ? [] : [survivor],
        mutations: after ? [{ ...survivor, status: "Killed" }] : [survivor],
      };
    },
  };
  const dir = join(root, ".state", "fixture");
  const events = () => readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  return { root, dir, services, git, events };
}

test("once passes rejection feedback into one revision and exports only a checked patch", async t => {
  const { root, dir, services, git, events } = fixture(t);
  const tasks = [];
  services.worker = async ({ scratchDir, task }) => {
    tasks.push(task);
    writeFileSync(join(scratchDir, filename), tasks.length === 1 ? "// invalid" : witness);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
  assert.equal(await runOnce("fixture", root, services), 0);
  assert.equal(tasks.length, 2);
  assert.match(tasks[1], /does not match required template/);
  const steps = events();
  assert.deepEqual(steps.find(step => step.action === "clean").passes, [2, 2]);
  assert.equal(steps.at(-1).status, "PROVED");
  git("apply", "--check", join(dir, "witness.patch"));
  assert.equal(git("status", "--porcelain"), "");
  await assert.rejects(runOnce("fixture", root, services), /EEXIST/);
});

test("once holds after two failed attempts and never exports a patch", async t => {
  const { root, dir, services, events } = fixture(t);
  services.worker = async () => ({ status: "failed" });
  assert.equal(await runOnce("fixture", root, services), 1);
  assert.equal(events().filter(event => event.action === "attempt-held").length, 2);
  assert.equal(events().at(-1).status, "HOLD");
  assert.equal(existsSync(join(dir, "witness.patch")), false);
});

test("once refuses local changes or a failed evidence check before authoring", async t => {
  const { root, services, events } = fixture(t);
  services.readSonar = async () => { throw new Error("No matching analysis"); };
  assert.equal(await runOnce("fixture", root, services), 1);
  assert.equal(events().at(-1).reason, "No matching analysis");
  writeFileSync(join(root, "changes.txt"), "dirty");
  await assert.rejects(runOnce("another", root, services), /local changes/);
});

test("once persists a completion receipt before verification and logs authoring events without test content", async t => {
  const { root, dir, services, events } = fixture(t);
  let calls = 0;
  services.worker = async ({ scratchDir }) => {
    calls += 1;
    writeFileSync(join(scratchDir, filename), witness);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
  assert.equal(await runOnce("fixture", root, services), 0);
  assert.equal(calls, 1);
  const steps = events();
  assert.ok(steps.some(step => step.action === "authoring-started" && step.attempt === 1));
  assert.ok(steps.some(step => step.action === "authoring-completed" && step.attempt === 1));
  const receipt = JSON.parse(readFileSync(join(dir, "witness-attempt-1.json"), "utf8"));
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.sha, steps[0].sha);
  assert.equal(receipt.filename, filename);
  assert.equal(readFileSync(join(dir, "witness-attempt-1.test.js"), "utf8"), witness);
  assert.ok(!readFileSync(join(dir, "events.jsonl"), "utf8").includes("assert.deepEqual"),
    "events must not carry private test contents");
});

function assertUncertainSingleInvocation({ dir, steps, calls }) {
  assert.equal(calls, 1, "exactly one worker invocation");
  assert.equal(steps.at(-1).status, "HOLD");
  const receipt = JSON.parse(readFileSync(join(dir, "witness-attempt-1.json"), "utf8"));
  assert.equal(receipt.status, "intent", "original intent receipt remains for reconciliation");
  assert.equal(existsSync(join(dir, "witness-attempt-2.json")), false, "no second attempt receipt");
  assert.equal(existsSync(join(dir, "witness.patch")), false, "no witness patch exported");
}

test("once HOLDs with one invocation when reading the generated witness hits a filesystem error", async t => {
  const { root, dir, services, events } = fixture(t);
  let calls = 0;
  services.worker = async ({ scratchDir }) => {
    calls += 1;
    writeFileSync(join(scratchDir, filename), witness);
    // Simulate an EIO-style failure reading the output: the scratch tree
    // vanishes after the worker succeeds but before readOutput inspects it
    // (microtask queued before the awaited worker continuation runs).
    queueMicrotask(() => rmSync(scratchDir, { recursive: true, force: true }));
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
  assert.equal(await runOnce("fixture", root, services), 1);
  assertUncertainSingleInvocation({ dir, steps: events(), calls });
});

test("once HOLDs with one invocation on contradictory worker completion signals", async t => {
  const { root, dir, services, events } = fixture(t);
  let calls = 0;
  services.worker = async () => {
    calls += 1;
    return { status: "failed", tirionOutcome: "completed", exitCode: 0 };
  };
  assert.equal(await runOnce("fixture", root, services), 1);
  assertUncertainSingleInvocation({ dir, steps: events(), calls });
});

// E1 targeted selection: two survivors, A (top-ranked BooleanLiteral) and
// B (StringLiteral later in the file). Targeting B must process B exactly;
// missing/duplicate targets refuse closed with no fallback and no worker call.
const columnB = source.indexOf('"ok"') + 1;
const filenameB = "test/witness-1-" + columnB + ".test.js";
const fingerprintA = `src/gate.js:1:${column}:1:${column + 4}:BooleanLiteral:"false"`;
const fingerprintB = `src/gate.js:1:${columnB}:1:${columnB + 4}:StringLiteral:${JSON.stringify('""')}`;
const survivorA = { ...survivor, fingerprint: fingerprintA };
const survivorB = {
  ...survivor, mutator: "StringLiteral", column: columnB,
  startPos: { line: 1, column: columnB },
  original: '"ok"', replacement: '""', endPos: { line: 1, column: columnB + 4 },
  fingerprint: fingerprintB,
};

function twoSurvivorServices(services, survivors) {
  services.scanSnapshot = (dir) => {
    const after = existsSync(join(dir, filenameB)) || existsSync(join(dir, filename));
    const list = after ? survivors.map((s) => ({ ...s, status: "Killed" })) : survivors;
    return { counts: { total: list.length }, survivors: after ? [] : list, mutations: list };
  };
  return services;
}

function eventsOf(root, runId) {
  return readFileSync(join(root, ".state", runId, "events.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
}

function pinsOf(git) {
  const head = git("rev-parse", "HEAD").trim();
  return { sourceSha: head, runnerRevision: head };
}

test("targeted once processes exactly the requested fingerprint, not the top-ranked survivor", async t => {
  const { root, services, git } = fixture(t);
  twoSurvivorServices(services, [survivorA, survivorB]);
  let calls = 0;
  services.worker = async ({ scratchDir }) => {
    calls += 1;
    writeFileSync(join(scratchDir, filenameB), witness);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
  assert.equal(await runOnce("targeted-b", root, { ...services, targetWork: { fingerprint: fingerprintB, ...pinsOf(git) } }), 0);
  assert.equal(calls, 1);
  const steps = eventsOf(root, "targeted-b");
  assert.equal(steps.find((s) => s.action === "selected").fingerprint, fingerprintB);
  assert.equal(steps.at(-1).status, "PROVED");
});

test("untargeted once with multiple survivors still selects the top-ranked one", async t => {
  const { root, services } = fixture(t);
  twoSurvivorServices(services, [survivorB, survivorA]);
  services.worker = async ({ scratchDir }) => {
    writeFileSync(join(scratchDir, filename), witness);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
  assert.equal(await runOnce("untargeted-ab", root, services), 0);
  const steps = eventsOf(root, "untargeted-ab");
  assert.equal(steps.find((s) => s.action === "selected").fingerprint, fingerprintA);
  assert.equal(steps.at(-1).status, "PROVED");
});

test("targeted once refuses a missing fingerprint closed: no fallback, no model or worker call", async t => {
  const { root, services, git } = fixture(t);
  twoSurvivorServices(services, [survivorA, survivorB]);
  let calls = 0;
  services.worker = async () => { calls += 1; return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 }; };
  const missing = fingerprintB.replace("StringLiteral", "BooleanLiteral");
  assert.equal(await runOnce("targeted-missing", root, { ...services, targetWork: { fingerprint: missing, ...pinsOf(git) } }), 1);
  assert.equal(calls, 0);
  const steps = eventsOf(root, "targeted-missing");
  assert.equal(steps.at(-1).status, "HOLD");
  assert.match(steps.at(-1).reason, /was not found in the fresh mutation report/);
  assert.match(steps.at(-1).reason, /refusing to substitute another mutation/);
  assert.equal(steps.some((s) => s.action === "selected"), false, "no substitute mutation was selected");
  assert.equal(existsSync(join(root, ".state", "targeted-missing", "handoff.json")), false);
});

test("targeted once refuses a duplicate fingerprint match closed", async t => {
  const { root, services, git } = fixture(t);
  twoSurvivorServices(services, [survivorA, survivorA]);
  let calls = 0;
  services.worker = async () => { calls += 1; return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 }; };
  assert.equal(await runOnce("targeted-dupe", root, { ...services, targetWork: { fingerprint: fingerprintA, ...pinsOf(git) } }), 1);
  assert.equal(calls, 0);
  const steps = eventsOf(root, "targeted-dupe");
  assert.equal(steps.at(-1).status, "HOLD");
  assert.match(steps.at(-1).reason, /duplicate or contradictory fingerprint/);
  assert.match(steps.at(-1).reason, /refusing to substitute another mutation/);
});

test("targeted once without explicit pins is refused before any run state is created", async t => {
  const { root, services, git } = fixture(t);
  await assert.rejects(
    runOnce("targeted-nopins", root, { ...services, targetFingerprint: fingerprintA }),
    /explicit targetWork contract with expected source SHA and runner revision pins/,
  );
  await assert.rejects(
    runOnce("targeted-partialpins", root, { ...services, targetWork: { fingerprint: fingerprintA, sourceSha: pinsOf(git).sourceSha } }),
    /targetWork\.runnerRevision is required/,
  );
  assert.equal(existsSync(join(root, ".state", "targeted-nopins")), false);
  assert.equal(existsSync(join(root, ".state", "targeted-partialpins")), false);
});

test("E1.1 targeted pin drift (source or runner) refuses before Sonar, model, or worker calls", async t => {
  const { root, services, git } = fixture(t);
  twoSurvivorServices(services, [survivorA, survivorB]);
  let sonarCalls = 0, workerCalls = 0;
  const readSonar = services.readSonar;
  services.readSonar = async (sha) => { sonarCalls += 1; return readSonar(sha); };
  services.worker = async () => { workerCalls += 1; return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 }; };
  const pins = pinsOf(git);
  assert.equal(await runOnce("drift-source", root, { ...services, targetWork: { fingerprint: fingerprintA, sourceSha: "0".repeat(40), runnerRevision: pins.runnerRevision } }), 1);
  assert.equal(await runOnce("drift-runner", root, { ...services, targetWork: { fingerprint: fingerprintA, sourceSha: pins.sourceSha, runnerRevision: "0".repeat(40) } }), 1);
  assert.equal(sonarCalls, 0, "no Sonar request on pin drift");
  assert.equal(workerCalls, 0, "no Tirion invocation on pin drift");
  const sourceSteps = eventsOf(root, "drift-source");
  assert.match(sourceSteps.at(-1).reason, /source revision mismatch/);
  assert.equal(sourceSteps.some((s) => s.action === "sonar"), false);
  const runnerSteps = eventsOf(root, "drift-runner");
  assert.match(runnerSteps.at(-1).reason, /runner revision mismatch/);
  assert.equal(runnerSteps.some((s) => s.action === "sonar"), false);
});

test("E1.1 targeted matching refuses contradictory statuses across the whole report", async t => {
  const { root, services, git } = fixture(t);
  services.scanSnapshot = () => ({
    counts: { total: 2 },
    survivors: [survivorA],
    mutations: [survivorA, { ...survivorA, status: "Killed" }],
  });
  let workerCalls = 0;
  services.worker = async () => { workerCalls += 1; return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 }; };
  assert.equal(await runOnce("targeted-contradictory", root, { ...services, targetWork: { fingerprint: fingerprintA, ...pinsOf(git) } }), 1);
  assert.equal(workerCalls, 0);
  const steps = eventsOf(root, "targeted-contradictory");
  assert.match(steps.at(-1).reason, /duplicate or contradictory fingerprint/);
  assert.equal(steps.some((s) => s.action === "selected" || s.action === "omega"), false, "no agents invoked for a contradictory target");
});

test("E1.1 targeted matching refuses unsupported multiline mutations before model calls", async t => {
  const { root, services, git } = fixture(t);
  const fingerprintML = `src/gate.js:1:${columnB}:2:5:StringLiteral:${JSON.stringify('""')}`;
  const survivorML = { ...survivorB, endPos: { line: 2, column: 5 }, fingerprint: fingerprintML };
  services.scanSnapshot = () => ({ counts: { total: 1 }, survivors: [survivorML], mutations: [survivorML] });
  let workerCalls = 0;
  services.worker = async () => { workerCalls += 1; return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 }; };
  assert.equal(await runOnce("targeted-multiline", root, { ...services, targetWork: { fingerprint: fingerprintML, ...pinsOf(git) } }), 1);
  assert.equal(workerCalls, 0);
  const steps = eventsOf(root, "targeted-multiline");
  assert.match(steps.at(-1).reason, /not a supported eligible survivor/);
  assert.equal(steps.some((s) => s.action === "omega"), false);
});

test("E1.2 targeted matching rejects out-of-bounds ranges before model or worker calls", async t => {
  const { root, services, git } = fixture(t);
  const pins = pinsOf(git);
  let workerCalls = 0;
  services.worker = async () => { workerCalls += 1; return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 }; };
  // End column 999 on a short line: range length cannot equal the original.
  const fingerprint999 = `src/gate.js:1:${column}:1:999:BooleanLiteral:"false"`;
  const survivor999 = { ...survivorA, endPos: { line: 1, column: 999 }, fingerprint: fingerprint999 };
  services.scanSnapshot = () => ({ counts: { total: 1 }, survivors: [survivor999], mutations: [survivor999] });
  assert.equal(await runOnce("targeted-oob999", root, { ...services, targetWork: { fingerprint: fingerprint999, ...pins } }), 1);
  // Length-consistent range far beyond the actual short source line: only
  // the pinned-snapshot substring check can reject this one.
  const fingerprintFar = "src/gate.js:1:500:1:504:BooleanLiteral:\"false\"";
  const survivorFar = { ...survivorA, column: 500, startPos: { line: 1, column: 500 }, endPos: { line: 1, column: 504 }, fingerprint: fingerprintFar };
  services.scanSnapshot = () => ({ counts: { total: 1 }, survivors: [survivorFar], mutations: [survivorFar] });
  assert.equal(await runOnce("targeted-oobfar", root, { ...services, targetWork: { fingerprint: fingerprintFar, ...pins } }), 1);
  assert.equal(workerCalls, 0);
  assert.match(eventsOf(root, "targeted-oob999").at(-1).reason, /not a supported eligible survivor/);
  assert.match(eventsOf(root, "targeted-oobfar").at(-1).reason, /range does not match the pinned source/);
  assert.equal(eventsOf(root, "targeted-oob999").some((s) => s.action === "omega"), false);
  assert.equal(eventsOf(root, "targeted-oobfar").some((s) => s.action === "omega"), false);
});

test("E1.1 integration: queue claim, targeted child killed, resumable reconciliation, resume reuses receipt with no duplicate worker", async t => {
  const { root, services, git } = fixture(t);
  const pins = pinsOf(git);
  const stateDir = join(root, ".state");
  const queueBase = { stateDir, shiftId: "night-int", ...pins };
  createShiftQueue({ ...queueBase, survivors: [survivorA, survivorB] });
  const claim = claimNextWork(queueBase);
  assert.equal(claim.outcome, "claimed");
  assert.equal(claim.item.fingerprint, fingerprintA);

  const progressDir = mkdtempSync(join(tmpdir(), "nw-e11-progress-"));
  t.after(() => rmSync(progressDir, { recursive: true, force: true, maxRetries: 3 }));
  const progress = join(progressDir, "progress.log");
  const child = fileURLToPath(new URL("./fixtures/once-child.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [child, "interrupt-targeted", root, claim.childRunId, progress, pins.sourceSha, pins.runnerRevision, fingerprintA], { encoding: "utf8", timeout: 60000 });
  assert.ok(result.signal === "SIGKILL" || result.status === 1, `child should terminate abruptly, got status=${result.status} signal=${result.signal}`);
  const progressLines = readFileSync(progress, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(progressLines.filter((l) => l === "author-invoked").length, 1);

  const view = reconcileInProgress(queueBase);
  assert.equal(view.inProgress.length, 1);
  assert.equal(view.inProgress[0].childRunId, claim.childRunId);
  assert.equal(view.inProgress[0].phase, "resumable");
  assert.equal(view.inProgress[0].recoveryAvailable, true);

  // E1.2: tampered genuine checkpoints must classify corrupt, never resumable.
  const checkpointPath = join(stateDir, claim.childRunId, "checkpoint.json");
  const genuineCheckpoint = readFileSync(checkpointPath, "utf8");
  const tamperCases = [
    ["empty checkpoint object", () => "{}"],
    ["array checkpoint", () => "[]"],
    ["unknown phase", () => { const c = JSON.parse(genuineCheckpoint); c.checkpoint.phase = "bogus"; return JSON.stringify(c); }],
    ["missing originalWorkflowRunId", () => { const c = JSON.parse(genuineCheckpoint); delete c.originalWorkflowRunId; return JSON.stringify(c); }],
    ["changed checkpoint evidence", () => { const c = JSON.parse(genuineCheckpoint); c.checkpoint.state.input.evidence = "{}"; return JSON.stringify(c); }],
  ];
  for (const [label, tamper] of tamperCases) {
    writeFileSync(checkpointPath, tamper());
    const tampered = reconcileInProgress(queueBase);
    assert.equal(tampered.inProgress[0].phase, "corrupt", label);
    assert.equal(tampered.inProgress[0].recoveryAvailable, false, label);
  }
  writeFileSync(checkpointPath, genuineCheckpoint);
  assert.equal(reconcileInProgress(queueBase).inProgress[0].phase, "resumable", "restored genuine checkpoint is resumable again");

  twoSurvivorServices(services, [survivorA, survivorB]);
  let resumeWorkerCalls = 0;
  services.worker = async ({ scratchDir }) => {
    resumeWorkerCalls += 1;
    writeFileSync(join(scratchDir, filename), witness);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
  assert.equal(await resumeOnce(claim.childRunId, root, services), 0);
  assert.equal(resumeWorkerCalls, 0, "completed receipt reused — no duplicate Tirion invocation");

  completeWork({ ...queueBase, childRunId: claim.childRunId, outcome: "proved", reason: "resumed and verified" });
  const next = claimNextWork(queueBase);
  assert.equal(next.outcome, "claimed");
  assert.equal(next.item.fingerprint, fingerprintB, "next distinct survivor claimed after completion");
});
