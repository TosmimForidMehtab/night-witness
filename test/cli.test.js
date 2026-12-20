import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { cmdScan, cmdSmoke, cmdTirionSmoke, main, truncate } from "../src/cli.js";

// Offline CLI tests with injected dependencies: no model calls, no Stryker
// subprocess, no Tirion child. Live behavior is exercised via the npm
// smoke/doctor/scan commands, never from npm test.

function captureLog() {
  const lines = [];
  return { lines, log: (line) => lines.push(String(line)), text: () => lines.join("\n") };
}

function smokeResult({ status = "succeeded", examinerContent = "VERDICT: ACCEPT\nREASON: source matches", hasKey = true } = {}) {
  return {
    result: {
      workflowId: "night-witness-smoke",
      status,
      supersteps: 5,
      output: examinerContent,
      steps: [
        { nodeId: "scout", status: "succeeded", content: "BEHAVIOR: x" },
        { nodeId: "examiner", status: "succeeded", content: { id: "r1", agentId: "examiner", content: examinerContent } },
      ],
    },
    runId: "run-1",
    provider: { id: "nvidia:test/model", keyEnv: "NVIDIA_API_KEY", hasKey },
    stateDir: "/state",
  };
}

const smokeDeps = (result, cap) => ({
  log: cap.log,
  env: { NVIDIA_API_KEY: "fake-key-value-123" },
  requireModel: () => "nvidia:test/model",
  runSmokeWorkflow: async () => result,
});

test("truncate caps long text", () => {
  assert.equal(truncate("abc", 10), "abc");
  assert.match(truncate("x".repeat(50), 10), /…$/);
  assert.equal(truncate(undefined), "");
});

test("cmdSmoke prints steps/verdict and exits 0 on a well-formed ACCEPT", async () => {
  const cap = captureLog();
  const code = await cmdSmoke(smokeDeps(smokeResult(), cap));
  assert.equal(code, 0);
  assert.match(cap.text(), /verdict: ACCEPT/);
  assert.match(cap.text(), /checkpoint:/);
  assert.match(cap.text(), /run-1/);
});

test("cmdSmoke defaults malformed verdicts to HOLD and exits 1", async () => {
  const cap = captureLog();
  const code = await cmdSmoke(smokeDeps(smokeResult({ examinerContent: "VERDICT: ACCEPTED\nREASON: x" }), cap));
  assert.equal(code, 1);
  assert.match(cap.text(), /verdict: HOLD \(malformed — defaulted to HOLD/);
});

test("cmdSmoke exits 1 when the workflow itself failed, even with a well-formed HOLD", async () => {
  const cap = captureLog();
  const code = await cmdSmoke(smokeDeps(smokeResult({ status: "failed", examinerContent: "VERDICT: HOLD\nREASON: claimed behavior absent" }), cap));
  assert.equal(code, 1);
  assert.match(cap.text(), /verdict: HOLD$/m);
});

test("cmdSmoke reports a missing provider key by variable name only", async () => {
  const cap = captureLog();
  const code = await cmdSmoke(smokeDeps(smokeResult({ hasKey: false }), cap));
  assert.equal(code, 0);
  assert.match(cap.text(), /NVIDIA_API_KEY NOT set|provider key env: NVIDIA_API_KEY NOT set/);
});

const tirionOk = {
  status: "succeeded", exitCode: 0, durationMs: 12, timedOut: false,
  tirionOutcome: "completed", sessionId: "sess_1", finalText: "created", stderr: "", error: undefined,
};

test("cmdTirionSmoke passes when the worker succeeds and the file content matches", async () => {
  const cap = captureLog();
  const code = await cmdTirionSmoke({
    log: cap.log, now: () => 123, cwd: "/work",
    runTirionTask: async () => tirionOk,
    existsSync: () => true,
    readFileSync: () => "night witness\n",
  });
  assert.equal(code, 0);
  assert.match(cap.text(), /file check: PASS/);
  assert.match(cap.text(), /tirion-smoke-123/);
});

test("cmdTirionSmoke fails on a missing or wrong-content file", async () => {
  const missing = captureLog();
  assert.equal(await cmdTirionSmoke({
    log: missing.log, now: () => 1, cwd: "/work",
    runTirionTask: async () => tirionOk, existsSync: () => false, readFileSync: () => "",
  }), 1);
  assert.match(missing.text(), /hello\.txt: MISSING/);

  const wrong = captureLog();
  assert.equal(await cmdTirionSmoke({
    log: wrong.log, now: () => 2, cwd: "/work",
    runTirionTask: async () => tirionOk, existsSync: () => true, readFileSync: () => "other\n",
  }), 1);
  assert.match(wrong.text(), /file check: FAIL/);
});

test("cmdTirionSmoke fails on a non-success worker result and surfaces its error", async () => {
  const cap = captureLog();
  const code = await cmdTirionSmoke({
    log: cap.log, now: () => 3, cwd: "/work",
    runTirionTask: async () => ({ ...tirionOk, status: "failed", exitCode: 1, tirionOutcome: null, finalText: null, error: "boom" }),
    existsSync: () => true, readFileSync: () => "night witness\n",
  });
  assert.equal(code, 1);
  assert.match(cap.text(), /tirion outcome: \(unparsed\)/);
  assert.match(cap.text(), /tirion error: boom/);
});

function fakeReport(mutants) {
  return JSON.stringify({
    files: {
      "src/gate.js": {
        language: "javascript",
        source: "false\n",
        mutants,
      },
    },
  });
}
const killedMutant = { id: "0", mutatorName: "BooleanLiteral", replacement: "true", status: "Killed", location: { start: { line: 1, column: 1 }, end: { line: 1, column: 6 } } };
const survivedMutant = { id: "1", mutatorName: "BooleanLiteral", replacement: "true", status: "Survived", location: { start: { line: 1, column: 1 }, end: { line: 1, column: 6 } } };

function scanDeps({ cap, events, spawnStatus = 0, reportAfter = true, reportText }) {
  return {
    log: cap.log,
    errorLog: (line) => cap.lines.push(`ERROR: ${line}`),
    rootDir: "/work",
    strykerBin: "/work/node_modules/@stryker-mutator/core/bin/stryker.js",
    reportPath: "/work/reports/mutation/mutation.json",
    existsSync: (p) => (String(p).endsWith("stryker.js") ? true : reportAfter),
    rmSync: (p) => { events.push(`rm:${p}`); },
    spawnSync: () => { events.push("spawn"); return { status: spawnStatus }; },
    readFileSync: () => reportText,
  };
}

test("cmdScan deletes any stale report before spawning, then summarizes the fresh one", async () => {
  const cap = captureLog();
  const events = [];
  const code = await cmdScan(scanDeps({ cap, events, reportText: fakeReport([killedMutant, survivedMutant]) }));
  assert.equal(code, 0);
  assert.deepEqual(events[0].startsWith("rm:"), true);
  assert.equal(events[1], "spawn");
  assert.match(cap.text(), /total: 2 killed: 1 survived: 1/);
  assert.match(cap.text(), /mutation score: 50\.00%/);
  assert.match(cap.text(), /top survivor: src\/gate\.js:1 BooleanLiteral/);
});

test("cmdScan refuses to present a stale/absent report after a failed scan", async () => {
  const cap = captureLog();
  const events = [];
  const code = await cmdScan(scanDeps({ cap, events, spawnStatus: 1, reportAfter: false, reportText: "" }));
  assert.equal(code, 1);
  assert.match(cap.text(), /refusing to use any stale report/);
  assert.doesNotMatch(cap.text(), /mutation score:/);
});

test("cmdScan fails cleanly when Stryker is not installed and on invalid JSON", async () => {
  const missing = captureLog();
  const codeMissing = await cmdScan({
    log: missing.log, errorLog: (l) => missing.lines.push(String(l)),
    rootDir: "/work", strykerBin: "/work/nope.js",
    existsSync: () => false, rmSync: () => {}, spawnSync: () => ({ status: 0 }),
  });
  assert.equal(codeMissing, 1);
  assert.match(missing.text(), /npm ci/);

  const invalid = captureLog();
  const events = [];
  const codeInvalid = await cmdScan(scanDeps({ cap: invalid, events, reportText: "not json" }));
  assert.equal(codeInvalid, 1);
  assert.match(invalid.text(), /is invalid/);
});

test("cmdScan reports no-valid-mutants honestly and propagates the Stryker exit code", async () => {
  const cap = captureLog();
  const events = [];
  const ignoredOnly = fakeReport([{ ...killedMutant, status: "Ignored" }]);
  const code = await cmdScan(scanDeps({ cap, events, spawnStatus: 1, reportText: ignoredOnly }));
  assert.equal(code, 1); // Stryker's exit code is propagated after reporting
  assert.match(cap.text(), /survivors: none/);
  assert.match(cap.text(), /n\/a \(no valid mutants\)/);
});

test("main dispatches doctor (with --live), passes deps through, and rejects unknown commands", async () => {
  const cap = captureLog();
  let doctorArgs = null;
  const code = await main(["doctor", "--live"], {
    log: cap.log,
    loadEnvFileIfExists: () => true,
    runDoctor: async (opts) => { doctorArgs = opts; return { exitCode: 7 }; },
  });
  assert.equal(code, 7);
  assert.equal(doctorArgs.live, true);

  assert.equal(await main(["bogus"], { log: cap.log, loadEnvFileIfExists: () => true }), 2);
  assert.match(cap.text(), /Night Witness commands:/);

  let resumeArgs = null;
  const resumeCode = await main(["resume", "--id", "run-9"], {
    log: cap.log,
    loadEnvFileIfExists: () => true,
    cwd: "/work",
    resumeOnce: async (...args) => { resumeArgs = args; return 9; },
  });
  assert.equal(resumeCode, 9);
  assert.equal(resumeArgs[0], "run-9");
  const resumeInline = await main(["resume", "--id=run-10"], {
    log: cap.log,
    loadEnvFileIfExists: () => true,
    resumeOnce: async (...args) => { resumeArgs = args; return 0; },
  });
  assert.equal(resumeInline, 0);
  assert.equal(resumeArgs[0], "run-10");
  assert.equal(await main(["resume"], { log: cap.log, loadEnvFileIfExists: () => true, resumeOnce: async () => 0 }), 2);
  void join;
});
