import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertSafeRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Unsafe or invalid run id: ${JSON.stringify(runId)}`);
  }
  return runId;
}

export function checkpointFilePath(stateDir, runId) {
  return join(stateDir, assertSafeRunId(runId), "checkpoint.json");
}

/**
 * Save { workflowRunId, checkpoint } atomically: write a temp file in the
 * same directory, then rename. A kill mid-write leaves the previous
 * checkpoint whole (cookbook recipe 39 pattern).
 */
export function saveCheckpoint(stateDir, runId, payload) {
  const file = checkpointFilePath(stateDir, runId);
  mkdirSync(join(stateDir, runId), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(payload));
  renameSync(tmp, file);
  return file;
}

export function loadSavedCheckpoint(stateDir, runId) {
  const file = checkpointFilePath(stateDir, runId);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`No readable checkpoint for run "${runId}" at ${file}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || !("checkpoint" in parsed) || !("workflowRunId" in parsed)) {
    throw new Error(`Corrupt checkpoint for run "${runId}": missing workflowRunId/checkpoint.`);
  }
  return parsed;
}

/**
 * An AgentWorkflowRunner onEvent handler that persists every
 * workflow.checkpointed event before the next step starts (recipe 39).
 * The runner awaits this handler, so a synchronous write is write-through.
 */
export function createCheckpointSaver(stateDir, runId) {
  assertSafeRunId(runId);
  return (event) => {
    if (event?.kind !== "workflow.checkpointed") return;
    saveCheckpoint(stateDir, runId, {
      workflowRunId: event.workflowRunId,
      checkpoint: event.checkpoint,
    });
  };
}
