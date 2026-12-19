import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { buildCaseWorkflow, runCase } from "../src/omega/case.js";
import { loadSavedCheckpoint } from "../src/omega/checkpoints.js";
import { examinerTextOf, parseVerdict, stepById } from "../src/omega/workflow.js";

// Offline only: the echo provider makes no model/network call. A live
// ACCEPT (and therefore a generate call) cannot occur here because echo
// replies are not well-formed verdicts, so the tool step must HOLD without
// invoking generate.

function fixtureEvidence() {
  return {
    sha: "0123456789abcdef0123456789abcdef01234567",
    sonar: {
      gate: "ERROR",
      coverage: 62.5,
      complexity: 4,
      uncoveredConditions: 1,
      issues: 3,
    },
    survivor: {
      file: "src/gate.js",
      line: 19,
      column: 15,
      mutator: "EqualityOperator",
      original: "actual !== expected",
      replacement: "actual === expected",
      weight: 4,
      fingerprint: "src/gate.js:19:15:EqualityOperator",
    },
    source: readFileSync(new URL("../src/gate.js", import.meta.url), "utf8"),
    tests: "evaluateGate({status:'OK', expectedSha:'a', actualSha:'b'}) -> {allowed:false, reason:'stale-sha'}",
  };
}

test("case workflow has distinct Scout/Examiner prompts and a generate tool step", () => {
  const { workflow, agents } = buildCaseWorkflow("echo");
  assert.deepEqual(agents.map((a) => a.id), ["scout", "examiner"]);
  assert.match(agents[0].instructions, /observable behavior/);
  assert.match(agents[0].instructions, /distinguishing test input/);
  assert.match(agents[0].instructions, /Sonar/);
  assert.match(agents[0].instructions, /do not fabricate/);
  assert.match(agents[1].instructions, /VERDICT: ACCEPT or VERDICT: HOLD/);
  assert.notEqual(agents[0].instructions, agents[1].instructions);
  assert.match(JSON.stringify(workflow), /"generate"/);
});

test("runCase completes offline with echo, HOLDs without calling generate, checkpoints, and awaits onEvent", async () => {
  const registry = new ProviderRegistry().register(new EchoModelProvider());
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-"));
  const events = [];
  let generateCalls = 0;

  const out = await runCase({
    model: "echo",
    providerRegistry: registry,
    stateDir,
    runId: "case-echo-test",
    evidence: fixtureEvidence(),
    generate: async () => {
      generateCalls += 1;
      return { status: "PROVED", reason: "unexpected in echo test" };
    },
    onEvent: async (event) => {
      events.push(event?.kind ?? null);
    },
  });

  assert.equal(out.result.status, "succeeded");
  assert.ok(stepById(out.result, "scout"), "scout step present");
  assert.ok(stepById(out.result, "examiner"), "examiner step present");
  assert.ok(stepById(out.result, "generate"), "generate tool step present");
  assert.equal(typeof out.claim, "string");
  assert.ok(out.claim.trim() !== "", "scout claim is non-empty");
  assert.equal(out.verdictText, examinerTextOf(out.result));
  assert.equal(parseVerdict(out.verdictText), "HOLD");
  assert.equal(out.decision.status, "HOLD");
  assert.equal(typeof out.decision.reason, "string");
  assert.ok(out.decision.reason.trim() !== "");
  assert.equal(generateCalls, 0, "generate must not run without a well-formed ACCEPT");
  assert.ok(events.length > 0, "onEvent observed Omega events");
  assert.ok(events.includes("workflow.checkpointed"));

  const saved = loadSavedCheckpoint(stateDir, "case-echo-test");
  assert.equal(saved.workflowRunId, out.result.id);
  assert.ok(saved.checkpoint?.state, "checkpoint carries workflow state");
});

test("runCase rejects non-object evidence without a model call", async () => {
  await assert.rejects(
    runCase({
      model: "echo",
      providerRegistry: new ProviderRegistry().register(new EchoModelProvider()),
      stateDir: mkdtempSync(join(tmpdir(), "nw-case-")),
      runId: "case-bad-evidence",
      evidence: null,
      generate: async () => ({ status: "PROVED", reason: "unused" }),
    }),
    /evidence must be a plain JSON object/,
  );
});
