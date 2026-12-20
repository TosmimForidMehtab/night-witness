import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import { loadSavedCheckpoint } from "../src/omega/checkpoints.js";
import { loadAuthoringState } from "../src/omega/receipts.js";

// Cross-process recovery (Milestone D.2.1): a real child Node process runs
// the Omega case workflow, persists a witness receipt, and is SIGKILLed
// mid-generation. A fresh process resumes from the genuine checkpoint.
// Throwing a catchable exception would let Omega write a failed checkpoint
// instead, so abrupt termination is essential to the scenario.

const CHILD = fileURLToPath(new URL("./fixtures/resume-child.mjs", import.meta.url));
const RUN_ID = "cross-process-1";
// Must match test/fixtures/resume-child.mjs.
const IDENTITY = {
  runId: RUN_ID,
  sha: "0123456789abcdef0123456789abcdef01234567",
  fingerprint: "src/gate.js:19:15:EqualityOperator",
  attempt: 1,
  filename: "test/witness-19-15.test.js",
};

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runChild(mode, stateDir, progressPath, resultPath) {
  return spawnSync(process.execPath, [CHILD, mode, stateDir, RUN_ID, progressPath, resultPath], {
    encoding: "utf8",
    timeout: 60000,
  });
}

function progressLines(progressPath) {
  return readFileSync(progressPath, "utf8").trim().split("\n").filter(Boolean);
}

test("cross-process SIGKILL recovery resumes once, preserves identity, and is idempotent", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-cross-"));
  dirs.push(stateDir);
  const progressPath = join(stateDir, "progress.log");
  const result2Path = join(stateDir, "result-phase2.json");
  const result3Path = join(stateDir, "result-phase3.json");

  // Phase 1: child authors + persists, then is abruptly terminated.
  const phase1 = runChild("phase1", stateDir, progressPath, result2Path);
  // Windows reports a self-SIGKILL as exit code 1 with no signal; POSIX
  // reports signal SIGKILL. Either way the child must die abruptly after
  // persisting the receipt, without writing a result or an error stack.
  assert.ok(phase1.signal === "SIGKILL" || (phase1.signal === null && phase1.status === 1),
    `phase1 should terminate abruptly, got status=${phase1.status} signal=${phase1.signal} stderr=${phase1.stderr}`);
  assert.deepEqual(progressLines(progressPath), ["generate-entered", "author-invoked", "generate-reused:false"]);
  assert.equal(existsSync(result2Path), false, "killed child wrote no result");

  // Genuine intermediate checkpoint + completed receipt survived the kill.
  const saved1 = loadSavedCheckpoint(stateDir, RUN_ID);
  assert.equal(saved1.nightWitnessRunId, RUN_ID);
  assert.equal(saved1.checkpoint.phase, "after_superstep");
  assert.equal(saved1.checkpoint.superstep, 2);
  assert.deepEqual(saved1.checkpoint.nextNodeIds, ["generate"]);
  const receiptState = loadAuthoringState(stateDir, IDENTITY);
  assert.equal(receiptState.kind, "completed");
  const originalWorkflowRunId = saved1.originalWorkflowRunId;
  assert.equal(typeof originalWorkflowRunId, "string");

  // Phase 2 (fresh process): resume; no agent or author invocation repeats.
  const phase2 = runChild("phase2", stateDir, progressPath, result2Path);
  assert.equal(phase2.status, 0, `phase2 failed: ${phase2.stderr}`);
  const result2 = JSON.parse(readFileSync(result2Path, "utf8"));
  assert.equal(result2.decision.status, "PROVED");
  assert.match(result2.decision.reason, /recovered persisted witness/);
  assert.deepEqual(result2.providerCounts, {}, "no provider calls in the resumed process");
  assert.equal(result2.generateCalls, 1);
  assert.equal(result2.originalWorkflowRunId, originalWorkflowRunId);
  assert.notEqual(result2.workflowRunId, originalWorkflowRunId, "native resume mints a fresh workflow id");
  assert.equal(result2.workflowRunId, result2.resultId);

  const saved2 = loadSavedCheckpoint(stateDir, RUN_ID);
  assert.equal(saved2.originalWorkflowRunId, originalWorkflowRunId, "original identity preserved in persisted checkpoint");
  assert.equal(saved2.workflowRunId, result2.resultId);
  assert.equal(saved2.nightWitnessRunId, RUN_ID);
  assert.equal(progressLines(progressPath).filter((l) => l === "author-invoked").length, 1, "author executed exactly once across both processes");
  assert.equal(progressLines(progressPath).filter((l) => l === "generate-entered").length, 2, "generate entered once per process so far");

  // Phase 3: resume the finished checkpoint again — no additional work.
  const phase3 = runChild("phase2", stateDir, progressPath, result3Path);
  assert.equal(phase3.status, 0, `phase3 failed: ${phase3.stderr}`);
  const result3 = JSON.parse(readFileSync(result3Path, "utf8"));
  assert.equal(result3.decision.status, "PROVED");
  assert.deepEqual(result3.providerCounts, {});
  assert.equal(result3.generateCalls, 0, "finished resume invokes no generation");
  assert.equal(result3.originalWorkflowRunId, originalWorkflowRunId);
  assert.equal(progressLines(progressPath).filter((l) => l === "author-invoked").length, 1);
  assert.equal(progressLines(progressPath).filter((l) => l === "generate-entered").length, 2, "no additional generate invocation on idempotent resume");
  assert.ok(existsSync(result3Path));
});
