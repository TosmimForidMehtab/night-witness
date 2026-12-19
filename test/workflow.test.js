import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import {
  WORKFLOW_ID,
  buildNightWitnessWorkflow,
  examinerTextOf,
  parseVerdict,
  parseVerdictDetailed,
  stepById,
  stepText,
  workflowGraph,
} from "../src/omega/workflow.js";
import { scoutSpec } from "../src/omega/scout.js";
import { examinerSpec } from "../src/omega/examiner.js";
import { loadSavedCheckpoint } from "../src/omega/checkpoints.js";
import { runSmokeWorkflow } from "../src/omega/workflow.js";

// Offline shape tests only: building the graph makes no model call.
// The live handoff is exercised by `npm run smoke`, never by this file.

test("Scout and Examiner specs are distinct live agents with no tools in Milestone A", () => {
  const scout = scoutSpec("nvidia:meta/llama-3.3-70b-instruct");
  const examiner = examinerSpec("nvidia:meta/llama-3.3-70b-instruct");
  assert.equal(scout.id, "scout");
  assert.equal(examiner.id, "examiner");
  assert.equal(scout.model, "nvidia:meta/llama-3.3-70b-instruct");
  assert.equal(examiner.model, scout.model);
  assert.deepEqual(scout.tools, []);
  assert.deepEqual(examiner.tools, []);
  assert.match(scout.instructions, /BEHAVIOR:/);
  assert.match(examiner.instructions, /VERDICT: ACCEPT or VERDICT: HOLD/);
});

test("workflow graph contains input, both read steps, Scout, Examiner, and final output in order", () => {
  const { workflow, agents } = buildNightWitnessWorkflow("nvidia:some/model");
  assert.deepEqual(agents.map((a) => a.id), ["scout", "examiner"]);
  const graph = workflowGraph(workflow);
  assert.equal(graph.id, WORKFLOW_ID);
  const rawNodes = graph.nodes ?? graph.steps ?? [];
  const nodeIds = rawNodes.map((n) => n.id);
  const effectiveIds =
    nodeIds.length > 0
      ? nodeIds
      : [...JSON.stringify(graph).matchAll(/"id"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
  for (const id of ["read_case", "read_subject", "scout", "examiner"]) {
    assert.ok(effectiveIds.includes(id), `graph is missing node ${id}; has ${effectiveIds.join(",")}`);
  }
  // Sequential edges: scout after reads, examiner after scout.
  const edges = graph.edges ?? [];
  const edgePairs = edges.map((e) => `${e.source}->${e.target}`);
  assert.ok(edgePairs.some((p) => p.endsWith("scout") || p.includes("->scout")), edgePairs.join(","));
  assert.ok(edgePairs.some((p) => p.includes("scout->examiner")), edgePairs.join(","));
});

test("parseVerdict accepts only the exact well-formed ACCEPT/HOLD shapes", () => {
  assert.equal(parseVerdict("VERDICT: ACCEPT\nREASON: matches src/gate.js"), "ACCEPT");
  assert.equal(parseVerdict("VERDICT: HOLD\nREASON: ambiguous SHA handling"), "HOLD");
  // CRLF and surrounding blank lines are tolerated.
  assert.equal(parseVerdict("\r\nVERDICT: ACCEPT\r\nREASON: ok\r\n"), "ACCEPT");
  assert.equal(parseVerdictDetailed("VERDICT: ACCEPT\nREASON: x").wellFormed, true);
});

test("parseVerdict defaults to HOLD on ambiguous, duplicate, contradictory, or malformed output", () => {
  const malformed = [
    // duplicate verdict lines
    "VERDICT: ACCEPT\nVERDICT: ACCEPT\nREASON: x",
    // contradictory verdicts
    "VERDICT: ACCEPT\nVERDICT: HOLD\nREASON: x",
    // malformed verdict values / tokens
    "VERDICT: ACCEPTED\nREASON: x",
    "VERDICT: maybe\nREASON: x",
    "VERDICT: ACCEPT because the code looks fine\nREASON: x",
    "verdict: hold\nreason: ambiguous",
    "VERDICT: accept\nREASON: x",
    // missing verdict or reason
    "REASON: x",
    "VERDICT: ACCEPT",
    "VERDICT: ACCEPT\nREASON:",
    "VERDICT: ACCEPT\nREASON:   ",
    // wrong order, extra prose, buried verdict
    "REASON: x\nVERDICT: ACCEPT",
    "Here is my decision:\nVERDICT: ACCEPT\nREASON: x",
    "VERDICT: ACCEPT\nREASON: x\nThanks!",
    '{"content":"VERDICT: ACCEPT\\nREASON: x"}',
    "no verdict here",
    "",
  ];
  for (const text of malformed) {
    assert.equal(parseVerdict(text), "HOLD", `expected default HOLD for: ${JSON.stringify(text)}`);
    assert.equal(parseVerdictDetailed(text).wellFormed, false, `expected malformed for: ${JSON.stringify(text)}`);
  }
  for (const notText of [undefined, null, 42, {}, ["VERDICT: ACCEPT"]]) {
    assert.equal(parseVerdict(notText), "HOLD");
    assert.equal(parseVerdictDetailed(notText).wellFormed, false);
  }
});

test("examinerTextOf extracts nested step content and falls back to workflow output", () => {
  const nested = {
    steps: [{ nodeId: "examiner", content: { id: "r1", agentId: "examiner", content: "VERDICT: ACCEPT\nREASON: ok" } }],
    output: "VERDICT: ACCEPT\nREASON: ok",
  };
  assert.equal(parseVerdict(examinerTextOf(nested)), "ACCEPT");
  const plain = { steps: [{ nodeId: "examiner", content: "VERDICT: HOLD\nREASON: no" }], output: "VERDICT: ACCEPT\nREASON: ok" };
  assert.equal(parseVerdict(examinerTextOf(plain)), "HOLD");
  assert.equal(examinerTextOf({ steps: [], output: "VERDICT: HOLD\nREASON: from output" }), "VERDICT: HOLD\nREASON: from output");
  assert.equal(examinerTextOf({ steps: [], output: 42 }), "");
  assert.equal(parseVerdict(examinerTextOf({ steps: [] })), "HOLD");
});

test("stepById/stepText tolerate finished-step shapes", () => {
  const result = {
    steps: [
      { nodeId: "scout", status: "succeeded", content: "BEHAVIOR: x" },
      { id: "examiner", status: "succeeded", content: { text: "VERDICT: HOLD" } },
    ],
  };
  assert.equal(stepText(stepById(result, "scout")), "BEHAVIOR: x");
  assert.equal(parseVerdict(stepText(stepById(result, "examiner"))), "HOLD"); // JSON-stringified step is malformed as verdict text -> default HOLD
  assert.match(stepText(stepById(result, "examiner")), /VERDICT: HOLD/);
  assert.equal(stepById(result, "missing"), null);
  assert.equal(stepText(null), "");
  // A resumed node appears twice (restored failure + new invocation):
  // the latest invocation wins for extraction/parsing.
  result.steps.push({ nodeId: "examiner", status: "succeeded", content: "VERDICT: ACCEPT\nREASON: resumed" });
  assert.equal(stepById(result, "examiner").content, "VERDICT: ACCEPT\nREASON: resumed");
  assert.equal(parseVerdict(examinerTextOf(result)), "ACCEPT");
});

// Offline fixture run through Omega's built-in echo provider (no network,
// no key). This proves the workflow/checkpoint wiring only; the live
// Scout/Examiner demonstration is `npm run smoke`, never this test.
test("runSmokeWorkflow completes offline with the echo provider and saves checkpoints", async () => {
  const registry = new ProviderRegistry().register(new EchoModelProvider());
  const stateDir = mkdtempSync(join(tmpdir(), "nw-echo-"));
  const out = await runSmokeWorkflow({
    model: "echo",
    providerRegistry: registry,
    stateDir,
    runId: "echo-test",
  });
  assert.equal(out.result.status, "succeeded");
  assert.ok(stepById(out.result, "scout"), "scout step present");
  assert.ok(stepById(out.result, "examiner"), "examiner step present");
  // Echo replies are not well-formed verdicts: strict parsing defaults to HOLD.
  assert.equal(parseVerdict(examinerTextOf(out.result)), "HOLD");
  const saved = loadSavedCheckpoint(stateDir, "echo-test");
  assert.equal(saved.workflowRunId, out.result.id);
  assert.ok(saved.checkpoint?.state, "checkpoint carries workflow state");
});
