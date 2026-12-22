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
 *
 * Alongside the Omega checkpoint it binds the Night Witness logical run:
 * `nightWitnessRunId` is this run's id, `workflowRunId` is the Omega run
 * id that produced this checkpoint (fresh on every resume), and
 * `originalWorkflowRunId` is the first Omega run id for the logical run,
 * preserved across resumes without overriding native SDK behavior.
 */
export const CHECKPOINT_PHASES = new Set(["after_superstep", "waiting", "failed", "finished"]);

function sameIds(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => value === b[i]);
}

function checkpointTextValue(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (typeof value.content === "string") return value.content;
    if (typeof value.text === "string") return value.text;
  }
  return "";
}

/**
 * Linear progression invariants for input -> scout -> examiner -> generate
 * -> final, derived from genuine SDK checkpoint semantics:
 * - completedNodeIds is always a prefix of the linear order (a failed node
 *   is removed from completed before its failed checkpoint is written);
 * - after_superstep/waiting: nextNodeIds is exactly the next node (or []
 *   when all completed), and scheduledNodeIds is exactly the completed
 *   prefix — the SDK adds a round's nodes to `scheduled` when the round
 *   starts and only admits the next frontier AFTER persisting the
 *   checkpoint, so scheduled == completed at this boundary (verified
 *   against genuine checkpoints: after Examiner, scheduled is
 *   [input,scout,examiner] while next is [generate]);
 * - failed: nextNodeIds is [], scheduled is completed plus the failed node;
 * - finished: completed is everything, scheduled is everything, next [].
 * Anything else could repeat a completed agent or skip a required step.
 */
function validateProgression(checkpoint, order) {
  const reject = (detail) => {
    throw new Error(`Cannot resume: checkpoint progression is inconsistent (${detail}).`);
  };
  const { completedNodeIds: completed, scheduledNodeIds: scheduled, nextNodeIds: next, phase, superstep } = checkpoint;
  for (const [field, ids] of [["completedNodeIds", completed], ["scheduledNodeIds", scheduled], ["nextNodeIds", next]]) {
    if (new Set(ids).size !== ids.length) reject(`${field} contains duplicate node ids ${JSON.stringify(ids)}`);
  }
  const k = completed.length;
  if (!sameIds(completed, order.slice(0, k))) {
    reject(`completedNodeIds ${JSON.stringify(completed)} is not a prefix of ${JSON.stringify(order)}`);
  }
  let expectedNext;
  let expectedScheduled;
  let expectedSuperstep;
  if (phase === "finished") {
    if (k !== order.length) reject(`finished checkpoint completed ${k} of ${order.length} nodes`);
    expectedNext = [];
    expectedScheduled = [...order];
    expectedSuperstep = order.length - 1;
  } else if (phase === "failed") {
    if (k >= order.length) reject("failed checkpoint has no failed node left to re-run");
    expectedNext = [];
    expectedScheduled = order.slice(0, k + 1);
    expectedSuperstep = k;
  } else {
    expectedNext = k < order.length ? [order[k]] : [];
    expectedScheduled = order.slice(0, k);
    expectedSuperstep = k === 0 ? -1 : k - 1;
  }
  if (!sameIds(next, expectedNext)) reject(`nextNodeIds ${JSON.stringify(next)} does not match expected ${JSON.stringify(expectedNext)} for phase "${phase}" after ${k} completed node(s)`);
  if (!sameIds(scheduled, expectedScheduled)) reject(`scheduledNodeIds ${JSON.stringify(scheduled)} does not match expected ${JSON.stringify(expectedScheduled)} for phase "${phase}" after ${k} completed node(s)`);
  if (superstep !== expectedSuperstep) reject(`superstep ${JSON.stringify(superstep)} does not match expected ${expectedSuperstep} for phase "${phase}" after ${k} completed node(s)`);
}

/**
 * Restored-output agreement: for every node, a latest successful step
 * record and a `state.nodes` output must both exist (completed nodes) or
 * both be absent (incomplete nodes); for Scout/Examiner their texts must
 * be identical. A checkpoint whose nodes were edited without its steps
 * (or vice versa) is rejected before any invocation.
 */
function validateRestoredOutputs(checkpoint, order) {
  const reject = (detail) => {
    throw new Error(`Cannot resume: checkpoint restored outputs are inconsistent (${detail}).`);
  };
  const { state } = checkpoint;
  if (!state.nodes || typeof state.nodes !== "object" || Array.isArray(state.nodes)) reject("missing state.nodes");
  if (!Array.isArray(state.steps)) reject("missing state.steps");
  const completed = new Set(checkpoint.completedNodeIds);
  for (const step of state.steps) {
    if (step && typeof step.nodeId === "string" && !order.includes(step.nodeId)) {
      reject(`step record references unknown node "${step.nodeId}"`);
    }
  }
  for (const nodeId of order) {
    const latestSuccessful = [...state.steps].reverse().find((s) => s?.nodeId === nodeId && s?.status === "succeeded");
    const hasNodeOutput = Object.hasOwn(state.nodes, nodeId);
    if (completed.has(nodeId)) {
      if (!latestSuccessful) reject(`missing latest successful step record for completed node "${nodeId}"`);
      if (!hasNodeOutput) reject(`missing restored output state.nodes.${nodeId} for completed node`);
      if (nodeId === "scout" || nodeId === "examiner") {
        const nodeText = checkpointTextValue(state.nodes[nodeId]);
        const stepTextValue = checkpointTextValue(latestSuccessful.content) || checkpointTextValue(latestSuccessful.output);
        if (!nodeText || !stepTextValue) reject(`empty restored ${nodeId} output in state.nodes or its step record`);
        if (nodeText !== stepTextValue) reject(`state.nodes.${nodeId} does not agree with its latest successful step record`);
      }
    } else {
      if (latestSuccessful) reject(`latest successful step record exists for incomplete node "${nodeId}"`);
      if (hasNodeOutput) reject(`restored output state.nodes.${nodeId} exists for incomplete node`);
    }
  }
}

/**
 * Validate a saved checkpoint against the supplied evidence JSON string
 * and workflow node order BEFORE any model or worker invocation. Shared
 * by resumeCase (actual resume) and shift-queue reconciliation
 * (classification only — side-effect-free, never invokes anything):
 * pins the checkpoint to this logical run (runId + original Omega
 * workflow id), to this evidence, and rejects legacy/unbound or
 * internally inconsistent checkpoints. Returns the checkpoint object.
 */
export function validateResumeCheckpoint(saved, evidenceJson, nodeOrder, runId) {
  const checkpoint = saved?.checkpoint;
  const corrupt = (detail) => new Error(`Cannot resume run "${runId}": corrupt checkpoint (${detail}).`);
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) throw corrupt("missing checkpoint object");
  if (typeof saved.workflowRunId !== "string" || saved.workflowRunId.trim() === "") throw corrupt("missing workflowRunId");
  if (typeof saved.nightWitnessRunId !== "string" || saved.nightWitnessRunId.trim() === "") {
    throw corrupt("missing nightWitnessRunId binding; legacy checkpoints are not accepted");
  }
  if (saved.nightWitnessRunId !== runId) {
    throw new Error(`Cannot resume run "${runId}": checkpoint belongs to run "${saved.nightWitnessRunId}".`);
  }
  if (typeof saved.originalWorkflowRunId !== "string" || saved.originalWorkflowRunId.trim() === "") {
    throw corrupt("missing originalWorkflowRunId binding; legacy checkpoints are not accepted");
  }
  if (typeof checkpoint.id !== "string" || checkpoint.id.trim() === "") throw corrupt("missing checkpoint id");
  if (!CHECKPOINT_PHASES.has(checkpoint.phase)) throw corrupt(`unknown phase ${JSON.stringify(checkpoint.phase)}`);
  for (const field of ["completedNodeIds", "scheduledNodeIds", "nextNodeIds"]) {
    if (!Array.isArray(checkpoint[field]) || checkpoint[field].some((id) => typeof id !== "string")) {
      throw corrupt(`${field} must be an array of node ids`);
    }
  }
  if (!checkpoint.state || typeof checkpoint.state !== "object" || Array.isArray(checkpoint.state)) {
    throw corrupt("missing checkpoint state");
  }
  const savedEvidence = checkpoint.state.input?.evidence;
  if (savedEvidence !== evidenceJson) {
    throw new Error("Cannot resume: checkpoint evidence does not match the supplied evidence.");
  }
  const graphIds = new Set(nodeOrder ?? []);
  for (const field of ["completedNodeIds", "scheduledNodeIds", "nextNodeIds"]) {
    for (const id of checkpoint[field]) {
      if (!graphIds.has(id)) {
        throw new Error(`Cannot resume: checkpoint references unknown node "${id}" for this workflow.`);
      }
    }
  }
  validateProgression(checkpoint, nodeOrder);
  validateRestoredOutputs(checkpoint, nodeOrder);
  return checkpoint;
}

export function createCheckpointSaver(stateDir, runId, { originalWorkflowRunId } = {}) {
  assertSafeRunId(runId);
  let original = originalWorkflowRunId ?? null;
  return (event) => {
    if (event?.kind !== "workflow.checkpointed") return;
    const currentWorkflowRunId = event.workflowRunId;
    original ??= currentWorkflowRunId;
    saveCheckpoint(stateDir, runId, {
      workflowRunId: currentWorkflowRunId,
      originalWorkflowRunId: original,
      nightWitnessRunId: runId,
      checkpoint: event.checkpoint,
    });
  };
}
