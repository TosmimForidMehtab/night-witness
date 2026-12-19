import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createCheckpointSaver,
  loadSavedCheckpoint,
  saveCheckpoint,
} from "../src/omega/checkpoints.js";

function tempStateDir() {
  return mkdtempSync(join(tmpdir(), "nw-state-"));
}

test("checkpoint save/load round-trips and the latest save wins", () => {
  const dir = tempStateDir();
  saveCheckpoint(dir, "run-1", { workflowRunId: "w1", checkpoint: { step: 1 } });
  saveCheckpoint(dir, "run-1", { workflowRunId: "w2", checkpoint: { step: 2 } });
  assert.deepEqual(loadSavedCheckpoint(dir, "run-1"), {
    workflowRunId: "w2",
    checkpoint: { step: 2 },
  });
});

test("atomic save leaves no temp file behind", () => {
  const dir = tempStateDir();
  const file = saveCheckpoint(dir, "run-1", { workflowRunId: "w1", checkpoint: {} });
  assert.equal(existsSync(file), true);
  assert.equal(existsSync(`${file}.tmp-${process.pid}`), false);
  assert.match(readFileSync(file, "utf8"), /workflowRunId/);
});

test("saver persists only workflow.checkpointed events", () => {
  const dir = tempStateDir();
  const saver = createCheckpointSaver(dir, "run-9");
  saver({ kind: "workflow.step.completed" });
  assert.throws(() => loadSavedCheckpoint(dir, "run-9"), /No readable checkpoint/);
  saver({ kind: "workflow.checkpointed", workflowRunId: "w9", checkpoint: { n: 1 } });
  assert.equal(loadSavedCheckpoint(dir, "run-9").workflowRunId, "w9");
});

test("unsafe run ids are rejected", () => {
  const dir = tempStateDir();
  for (const bad of ["../escape", "a/b", "", "..", "a\\b"]) {
    assert.throws(
      () => saveCheckpoint(dir, bad, { workflowRunId: "w", checkpoint: {} }),
      /Unsafe or invalid run id/,
    );
  }
});

test("corrupt checkpoint files fail loudly", () => {
  const dir = tempStateDir();
  saveCheckpoint(dir, "run-2", { workflowRunId: "w", checkpoint: {} });
  const file = join(dir, "run-2", "checkpoint.json");
  writeFileSync(file, JSON.stringify({ nope: true }));
  assert.throws(() => loadSavedCheckpoint(dir, "run-2"), /Corrupt checkpoint/);
});
