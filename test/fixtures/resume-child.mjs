// Child-process fixture for test/cross-process.test.js (Milestone D.2.1).
// Not a test file: node --test discovery only runs *.test.js.
//
// Usage: node resume-child.mjs <phase1|phase2> <stateDir> <runId> <progressPath> <resultPath>
// phase1: run the real case workflow with scripted echo providers; inside
//   generate, persist a witness receipt via obtainPersistedWitness, then
//   terminate abruptly with SIGKILL before verification completes.
// phase2: resumeCase with an empty provider script (any agent call throws);
//   generate reuses the persisted receipt and returns PROVED. Writes the
//   outcome JSON to resultPath. Running phase2 again resumes the finished
//   checkpoint with no provider or generate invocation.

import { appendFileSync, writeFileSync } from "node:fs";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { resumeCase, runCase } from "../../src/omega/case.js";
import { obtainPersistedWitness } from "../../src/omega/receipts.js";

const [mode, stateDir, runId, progressPath, resultPath] = process.argv.slice(2);
// `node --test` discovery also executes any JS under test/; when run as a
// test file (no mode argument) exit cleanly instead of throwing.
if (mode === undefined) process.exit(0);
const SCOUT_TEXT = "BEHAVIOR: stale SHA rejected\nINPUT: status=OK expectedSha=new actualSha=old\nEXPECTED: allowed=false stale-sha\nWHY: cross-process fixture";
const ACCEPT_TEXT = "VERDICT: ACCEPT\nREASON: source implements stale-sha rejection";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const FINGERPRINT = "src/gate.js:19:15:EqualityOperator";

const evidence = {
  sha: SHA,
  sonar: { gate: "OK", coverage: 100, complexity: 4, uncoveredConditions: 1, issues: 0 },
  survivor: {
    file: "src/gate.js",
    line: 19,
    column: 15,
    mutator: "EqualityOperator",
    original: "actual !== expected",
    replacement: "actual === expected",
    fingerprint: FINGERPRINT,
  },
  source: "export function evaluateGate() {} // cross-process fixture source",
  tests: "// cross-process fixture tests",
};

function mark(line) {
  appendFileSync(progressPath, `${line}\n`);
}

const counts = {};
function scriptedRegistry(scriptByAgent) {
  const provider = new EchoModelProvider();
  provider.generate = async (request) => {
    const agentId = request?.agent?.id;
    counts[agentId] = (counts[agentId] ?? 0) + 1;
    const item = (scriptByAgent[agentId] ?? []).shift();
    if (!item) throw new Error(`unexpected provider call for agent ${JSON.stringify(agentId)}`);
    return { content: item.text };
  };
  return new ProviderRegistry().register(provider);
}

let generateCalls = 0;
async function generate() {
  generateCalls += 1;
  mark("generate-entered");
  const resolved = await obtainPersistedWitness({
    stateDir,
    runId,
    sha: SHA,
    fingerprint: FINGERPRINT,
    attempt: 1,
    filename: "test/witness-19-15.test.js",
    author: async () => {
      mark("author-invoked");
      return 'test("x", () => {});\n';
    },
  });
  if (resolved.status !== "completed") {
    throw new Error(`unexpected receipt status ${resolved.status}: ${resolved.reason}`);
  }
  mark(`generate-reused:${resolved.reused}`);
  if (mode === "phase1") {
    // Abrupt termination mid-generation: no catchable exception, no
    // finally-based cleanup — the last durable checkpoint is the genuine
    // after_superstep checkpoint taken after Examiner (next: generate).
    process.kill(process.pid, "SIGKILL");
  }
  return { status: "PROVED", reason: resolved.reused ? "recovered persisted witness" : "fresh witness" };
}

if (mode === "phase1") {
  await runCase({
    model: "echo",
    providerRegistry: scriptedRegistry({ scout: [{ text: SCOUT_TEXT }], examiner: [{ text: ACCEPT_TEXT }] }),
    stateDir,
    runId,
    evidence,
    generate,
  });
} else if (mode === "phase2") {
  const out = await resumeCase({
    model: "echo",
    providerRegistry: scriptedRegistry({}),
    stateDir,
    runId,
    evidence,
    generate,
  });
  writeFileSync(resultPath, JSON.stringify({
    decision: out.decision,
    claim: out.claim,
    verdictText: out.verdictText,
    originalWorkflowRunId: out.originalWorkflowRunId,
    workflowRunId: out.workflowRunId,
    resultId: out.result.id,
    providerCounts: counts,
    generateCalls,
  }, null, 2));
} else {
  throw new Error(`unknown mode ${JSON.stringify(mode)}`);
}
