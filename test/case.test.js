import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { buildCaseWorkflow, resumeCase, runCase } from "../src/omega/case.js";
import { obtainPersistedWitness } from "../src/omega/receipts.js";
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

// --- Native checkpoint resume (Milestone D.2) ---
// All checkpoints below are produced by real Omega runs in this file;
// nothing fabricates checkpoint structures or mocks resume().

const SCOUT_TEXT = "BEHAVIOR: stale SHA rejected\nINPUT: status=OK expectedSha=new actualSha=old\nEXPECTED: allowed=false stale-sha\nWHY: Sonar uncoveredConditions on the gate branch";
const ACCEPT_TEXT = "VERDICT: ACCEPT\nREASON: source implements stale-sha rejection";
const HOLD_TEXT = "VERDICT: HOLD\nREASON: claim unsupported by source";

function scriptedRegistry(scriptByAgent, counts) {
  const provider = new EchoModelProvider();
  provider.generate = async (request) => {
    // Count by the requested agent identity (ModelRequest.agent.id), not
    // by scripted response labels.
    const agentId = request?.agent?.id;
    counts[agentId] = (counts[agentId] ?? 0) + 1;
    const item = (scriptByAgent[agentId] ?? []).shift();
    if (!item) throw new Error(`unexpected provider call for agent ${JSON.stringify(agentId)}`);
    if (item.throw) throw new Error(item.throw);
    return { content: item.text };
  };
  return new ProviderRegistry().register(provider);
}

function resumeArgs(stateDir, runId, counts, script, generate) {
  return {
    model: "echo",
    providerRegistry: scriptedRegistry(script, counts),
    stateDir,
    runId,
    evidence: fixtureEvidence(),
    generate,
  };
}

test("resume after Scout does not repeat Scout", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-resume-"));
  const runId = "case-resume-scout";
  const counts = {};
  let generateCalls = 0;
  const generate = async () => { generateCalls += 1; return { status: "PROVED", reason: "caught" }; };

  await assert.rejects(
    runCase(resumeArgs(stateDir, runId, counts, {
      scout: [{ text: SCOUT_TEXT }],
      examiner: [{ throw: "simulated crash during examiner" }],
    }, generate)),
    /generate decision/,
  );
  assert.equal(counts.scout, 1);
  assert.equal(generateCalls, 0);

  const out = await resumeCase(resumeArgs(stateDir, runId, counts, { examiner: [{ text: ACCEPT_TEXT }] }, generate));
  assert.equal(counts.scout, 1, "Scout must not be repeated on resume");
  assert.equal(out.claim, SCOUT_TEXT);
  assert.equal(out.verdictText, ACCEPT_TEXT);
  assert.equal(out.decision.status, "PROVED");
  assert.equal(generateCalls, 1);
});

test("resume after Examiner repeats neither agent and reaches the final decision", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-resume-"));
  const runId = "case-resume-examiner";
  const counts = {};
  let generateCalls = 0;
  const crashingGenerate = async () => { generateCalls += 1; throw new Error("simulated crash during generation"); };

  await assert.rejects(
    runCase(resumeArgs(stateDir, runId, counts, {
      scout: [{ text: SCOUT_TEXT }],
      examiner: [{ text: ACCEPT_TEXT }],
    }, crashingGenerate)),
    /generate decision/,
  );
  assert.deepEqual({ ...counts }, { scout: 1, examiner: 1 });
  const savedBefore = loadSavedCheckpoint(stateDir, runId);
  assert.equal(savedBefore.nightWitnessRunId, runId);
  assert.equal(typeof savedBefore.originalWorkflowRunId, "string");

  const out = await resumeCase(resumeArgs(stateDir, runId, counts, {}, async () => {
    generateCalls += 1;
    return { status: "PROVED", reason: "caught after resume" };
  }));
  assert.deepEqual({ ...counts }, { scout: 1, examiner: 1 }, "neither agent is repeated on resume");
  assert.equal(generateCalls, 2, "only the interrupted generate step re-enters");
  assert.equal(out.claim, SCOUT_TEXT);
  assert.equal(out.verdictText, ACCEPT_TEXT);
  assert.equal(out.decision.status, "PROVED");
  // Original Omega workflow identity is preserved separately while the
  // resumed run carries its own fresh native id.
  assert.equal(out.originalWorkflowRunId, savedBefore.originalWorkflowRunId);
  assert.equal(out.workflowRunId, out.result.id);
  assert.notEqual(out.result.id, savedBefore.originalWorkflowRunId);
  const savedAfter = loadSavedCheckpoint(stateDir, runId);
  assert.equal(savedAfter.originalWorkflowRunId, savedBefore.originalWorkflowRunId);
  assert.equal(savedAfter.workflowRunId, out.result.id);
  assert.equal(savedAfter.nightWitnessRunId, runId);
});

test("resume of an interrupted generation reuses the persisted witness without invoking its author again", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-resume-"));
  const runId = "case-resume-receipt";
  const evidence = fixtureEvidence();
  const counts = {};
  let authorCalls = 0;
  let crash = true;
  const generate = async () => {
    const resolved = await obtainPersistedWitness({
      stateDir,
      runId,
      sha: evidence.sha,
      fingerprint: evidence.survivor.fingerprint,
      attempt: 1,
      filename: "test/witness-19-15.test.js",
      author: async () => { authorCalls += 1; return "test(\"x\", () => {});\n"; },
    });
    assert.equal(resolved.status, "completed");
    if (crash) { crash = false; throw new Error("simulated crash during verification"); }
    return { status: "PROVED", reason: resolved.reused ? "recovered persisted witness" : "fresh witness" };
  };

  await assert.rejects(
    runCase(resumeArgs(stateDir, runId, counts, {
      scout: [{ text: SCOUT_TEXT }],
      examiner: [{ text: ACCEPT_TEXT }],
    }, generate)),
    /generate decision/,
  );
  assert.equal(authorCalls, 1);

  const out = await resumeCase(resumeArgs(stateDir, runId, counts, {}, generate));
  assert.equal(authorCalls, 1, "author must not be invoked again after receipt recovery");
  assert.deepEqual({ ...counts }, { scout: 1, examiner: 1 });
  assert.equal(out.decision.status, "PROVED");
  assert.match(out.decision.reason, /recovered persisted witness/);
});

test("resume rejects missing, corrupt, and evidence-mismatched checkpoints before any invocation", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-resume-"));
  const evidence = fixtureEvidence();
  let generateCalls = 0;
  const generate = async () => { generateCalls += 1; return { status: "PROVED", reason: "unused" }; };

  // Missing checkpoint.
  const missingCounts = {};
  await assert.rejects(
    resumeCase(resumeArgs(stateDir, "case-missing", missingCounts, [], generate)),
    /No readable checkpoint/,
  );
  assert.deepEqual({ ...missingCounts }, {});

  // Genuine completed run to produce a real checkpoint, then corrupt it.
  const runId = "case-corrupt";
  const firstCounts = {};
  await runCase(resumeArgs(stateDir, runId, firstCounts, {
    scout: [{ text: SCOUT_TEXT }],
    examiner: [{ text: HOLD_TEXT }],
  }, generate));
  const checkpointFile = join(stateDir, runId, "checkpoint.json");
  const genuine = readFileSync(checkpointFile, "utf8");
  writeFileSync(checkpointFile, "{ not json");
  const corruptCounts = {};
  await assert.rejects(
    resumeCase(resumeArgs(stateDir, runId, corruptCounts, [], generate)),
    /No readable checkpoint|Corrupt checkpoint/,
  );
  assert.deepEqual({ ...corruptCounts }, {});

  // Restored genuine checkpoint, but mismatched evidence.
  writeFileSync(checkpointFile, genuine);
  const mismatchCounts = {};
  await assert.rejects(
    resumeCase({
      ...resumeArgs(stateDir, runId, mismatchCounts, [], generate),
      evidence: { ...evidence, sha: "ffffffffffffffffffffffffffffffffffffffff" },
    }),
    /evidence does not match/,
  );
  assert.deepEqual({ ...mismatchCounts }, {});
  assert.equal(generateCalls, 0, "generate never runs for rejected resumes");
});

test("resuming a finished checkpoint returns the original decision without provider calls", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-resume-"));
  const runId = "case-resume-finished";
  const counts = {};
  let generateCalls = 0;
  const generate = async () => { generateCalls += 1; return { status: "PROVED", reason: "unused" }; };

  const first = await runCase(resumeArgs(stateDir, runId, counts, {
      scout: [{ text: SCOUT_TEXT }],
      examiner: [{ text: HOLD_TEXT }],
    }, generate));
  assert.equal(first.decision.status, "HOLD");
  const countsAfterFirst = { ...counts };

  const resumed = await resumeCase(resumeArgs(stateDir, runId, counts, {}, generate));
  assert.deepEqual({ ...counts }, countsAfterFirst, "no provider calls on a finished resume");
  assert.equal(generateCalls, 0);
  assert.equal(resumed.claim, SCOUT_TEXT);
  assert.equal(resumed.decision.status, "HOLD");
});

// --- Checkpoint tamper regression tests (D.2 hardening) ---
// Every checkpoint starts genuine (produced by a real run above); each
// sub-case then mutates individual fields on disk. Rejected resumes must
// make zero provider and zero generate calls.

function checkpointFile(stateDir, runId) {
  return join(stateDir, runId, "checkpoint.json");
}
function readSavedJson(stateDir, runId) {
  return JSON.parse(readFileSync(checkpointFile(stateDir, runId), "utf8"));
}
function writeSavedJson(stateDir, runId, value) {
  writeFileSync(checkpointFile(stateDir, runId), JSON.stringify(value));
}
function setExaminerNodeText(saved, text) {
  const nodes = saved.checkpoint.state.nodes;
  const node = nodes.examiner;
  if (typeof node === "string") nodes.examiner = text;
  else if (node && typeof node.content === "string") node.content = text;
  else if (node && typeof node.text === "string") node.text = text;
  else throw new Error(`unexpected examiner node shape: ${JSON.stringify(node)?.slice(0, 100)}`);
}
async function genuineFinishedRun(stateDir, runId, counts, generate) {
  return runCase(resumeArgs(stateDir, runId, counts, {
    scout: [{ text: SCOUT_TEXT }],
    examiner: [{ text: HOLD_TEXT }],
  }, generate));
}

test("resume rejects a checkpoint copied into another logical run directory", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-resume-"));
  const counts = {};
  let generateCalls = 0;
  const generate = async () => { generateCalls += 1; return { status: "PROVED", reason: "unused" }; };
  await genuineFinishedRun(stateDir, "case-copy-src", counts, generate);
  const raw = readFileSync(checkpointFile(stateDir, "case-copy-src"), "utf8");
  mkdirSync(join(stateDir, "case-copy-dst"), { recursive: true });
  writeFileSync(checkpointFile(stateDir, "case-copy-dst"), raw);

  const before = { ...counts };
  await assert.rejects(
    resumeCase(resumeArgs(stateDir, "case-copy-dst", counts, {}, generate)),
    /belongs to run "case-copy-src"/,
  );
  assert.deepEqual({ ...counts }, before);
  assert.equal(generateCalls, 0);
});

test("resume rejects progression tampering that would repeat or skip a completed step", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-resume-"));
  const runId = "case-progression";
  const counts = {};
  let generateCalls = 0;
  // Genuine interrupted run: generate crashes after Examiner completed.
  await assert.rejects(runCase(resumeArgs(stateDir, runId, counts, {
    scout: [{ text: SCOUT_TEXT }],
    examiner: [{ text: ACCEPT_TEXT }],
  }, async () => { generateCalls += 1; throw new Error("simulated crash during generation"); })), /generate decision/);
  const genuineText = readFileSync(checkpointFile(stateDir, runId), "utf8");
  const before = { ...counts };
  const generateAfter = generateCalls;

  const tampers = [
    (saved) => { saved.checkpoint.nextNodeIds = ["scout"]; },
    (saved) => { saved.checkpoint.completedNodeIds = saved.checkpoint.completedNodeIds.filter((id) => id !== "examiner"); },
    (saved) => { saved.checkpoint.scheduledNodeIds = ["input", "scout"]; },
  ];
  for (const tamper of tampers) {
    const saved = JSON.parse(genuineText);
    tamper(saved);
    writeSavedJson(stateDir, runId, saved);
    await assert.rejects(
      resumeCase(resumeArgs(stateDir, runId, counts, {}, async () => { generateCalls += 1; return { status: "PROVED", reason: "unused" }; })),
      /progression is inconsistent/,
    );
    assert.deepEqual({ ...counts }, before);
    assert.equal(generateCalls, generateAfter);
  }
  writeFileSync(checkpointFile(stateDir, runId), genuineText);
});

test("resume rejects missing restored outputs and missing step history", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-resume-"));
  const runId = "case-missing-outputs";
  const counts = {};
  let generateCalls = 0;
  const generate = async () => { generateCalls += 1; return { status: "PROVED", reason: "unused" }; };
  await genuineFinishedRun(stateDir, runId, counts, generate);
  const genuineText = readFileSync(checkpointFile(stateDir, runId), "utf8");
  const before = { ...counts };

  const noNode = JSON.parse(genuineText);
  delete noNode.checkpoint.state.nodes.examiner;
  writeSavedJson(stateDir, runId, noNode);
  await assert.rejects(
    resumeCase(resumeArgs(stateDir, runId, counts, {}, generate)),
    /missing restored output state\.nodes\.examiner/,
  );
  assert.deepEqual({ ...counts }, before);

  const noSteps = JSON.parse(genuineText);
  noSteps.checkpoint.state.steps = noSteps.checkpoint.state.steps.filter((s) => s.nodeId !== "examiner");
  writeSavedJson(stateDir, runId, noSteps);
  await assert.rejects(
    resumeCase(resumeArgs(stateDir, runId, counts, {}, generate)),
    /successful step record for completed node "examiner"/,
  );
  assert.deepEqual({ ...counts }, before);
  assert.equal(generateCalls, 0);
  writeFileSync(checkpointFile(stateDir, runId), genuineText);
});

test("resume rejects a conflicting Examiner verdict in state.nodes vs the step record", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-case-resume-"));
  const runId = "case-conflicting-verdict";
  const counts = {};
  let generateCalls = 0;
  const generate = async () => { generateCalls += 1; return { status: "PROVED", reason: "unused" }; };
  // Genuine finished run whose Examiner verdict is HOLD (steps record HOLD).
  await genuineFinishedRun(stateDir, runId, counts, generate);
  const before = { ...counts };

  // Independent-review reproduction: edit only state.nodes.examiner to
  // ACCEPT, leaving the step record at HOLD. Must reject before generation.
  const tampered = readSavedJson(stateDir, runId);
  setExaminerNodeText(tampered, ACCEPT_TEXT);
  writeSavedJson(stateDir, runId, tampered);

  await assert.rejects(
    resumeCase(resumeArgs(stateDir, runId, counts, {}, generate)),
    /state\.nodes\.examiner does not agree/,
  );
  assert.deepEqual({ ...counts }, before);
  assert.equal(generateCalls, 0, "generation must not run on a conflicting verdict");
});

// --- Genuine intermediate after_superstep checkpoints (D.2.1 regression) ---
// Capture the exact checkpoint bytes Omega emits at each superstep during
// a full genuine run, restore them into the same run directory, and resume.
// SDK semantics pinned here: at an after_superstep boundary scheduled
// equals completed (the next node is admitted only after the checkpoint
// persists), while nextNodeIds names the single pending node.

test("genuine intermediate after_superstep checkpoints resume at every stage", async () => {
  const stages = [
    { superstep: 0, script: { scout: [{ text: SCOUT_TEXT }], examiner: [{ text: ACCEPT_TEXT }] }, expectCounts: { scout: 2, examiner: 2 }, expectGenerate: 2 },
    { superstep: 1, script: { examiner: [{ text: ACCEPT_TEXT }] }, expectCounts: { scout: 1, examiner: 2 }, expectGenerate: 2 },
    { superstep: 2, script: {}, expectCounts: { scout: 1, examiner: 1 }, expectGenerate: 2 },
    { superstep: 3, script: {}, expectCounts: { scout: 1, examiner: 1 }, expectGenerate: 1 },
  ];
  for (const stage of stages) {
    const stateDir = mkdtempSync(join(tmpdir(), "nw-case-intermediate-"));
    const runId = `case-intermediate-${stage.superstep}`;
    const counts = {};
    const gen = { calls: 0 };
    const generate = async () => { gen.calls += 1; return { status: "PROVED", reason: "caught" }; };
    let captured = null;
    const full = await runCase({
      model: "echo",
      providerRegistry: scriptedRegistry({ scout: [{ text: SCOUT_TEXT }], examiner: [{ text: ACCEPT_TEXT }] }, counts),
      stateDir,
      runId,
      evidence: fixtureEvidence(),
      generate,
      onEvent: async (event) => {
        if (event?.kind === "workflow.checkpointed" && event.checkpoint?.phase === "after_superstep" && event.checkpoint.superstep === stage.superstep) {
          captured = readFileSync(checkpointFile(stateDir, runId), "utf8");
        }
      },
    });
    assert.equal(full.decision.status, "PROVED");
    assert.ok(captured, `no genuine after_superstep checkpoint captured at superstep ${stage.superstep}`);
    const capturedJson = JSON.parse(captured);
    assert.equal(capturedJson.checkpoint.phase, "after_superstep");
    assert.equal(capturedJson.checkpoint.superstep, stage.superstep);
    assert.deepEqual(capturedJson.checkpoint.scheduledNodeIds, capturedJson.checkpoint.completedNodeIds,
      "genuine after_superstep scheduled equals completed (next is admitted after persisting)");

    // Restore the genuine intermediate checkpoint into the same run and resume.
    writeFileSync(checkpointFile(stateDir, runId), captured);
    const out = await resumeCase(resumeArgs(stateDir, runId, counts, stage.script, generate));
    assert.equal(out.decision.status, "PROVED", `stage ${stage.superstep} resumed decision`);
    assert.equal(out.claim, SCOUT_TEXT);
    assert.deepEqual({ ...counts }, stage.expectCounts, `stage ${stage.superstep} provider counts by agent identity`);
    assert.equal(gen.calls, stage.expectGenerate, `stage ${stage.superstep} generate calls`);
  }
});
