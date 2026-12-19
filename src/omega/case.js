import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import { buildProviderRegistry, providerKeyEnvName } from "./provider.js";
import { assertSafeRunId, createCheckpointSaver, loadSavedCheckpoint } from "./checkpoints.js";
import {
  examinerTextOf,
  parseVerdictDetailed,
  stepById,
  stepText,
  workflowGraph,
} from "./workflow.js";

export const CASE_WORKFLOW_ID = "night-witness-case";
export const DECISION_STEP_ID = "generate";

function textValue(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (typeof value.content === "string") return value.content;
    if (typeof value.text === "string") return value.text;
  }
  return "";
}

function examinerReason(verdictText) {
  for (const line of String(verdictText ?? "").split(/\r?\n/)) {
    const match = /^REASON:\s+(\S.*)$/.exec(line.trim());
    if (match) return match[1].trim();
  }
  return "";
}

function holdDecision(verdictText, detailed, claimText) {
  if (detailed.wellFormed && detailed.verdict === "ACCEPT" && claimText.trim() === "") {
    return { status: "HOLD", reason: "Scout claim is empty." };
  }
  const reason = examinerReason(verdictText);
  if (detailed.wellFormed) {
    return { status: "HOLD", reason: reason || "Examiner held the case." };
  }
  return {
    status: "HOLD",
    reason: reason
      ? `Malformed Examiner verdict defaulted to HOLD: ${reason}`
      : `Malformed Examiner verdict defaulted to HOLD (${detailed.problems.join("; ")}).`,
  };
}

/**
 * The trusted deterministic gate after Examiner. It is the only path to
 * `generate`, and it calls that callback only for a well-formed ACCEPT with
 * a non-empty Scout claim. Every other outcome is a HOLD produced here,
 * without invoking the worker/proof callback.
 */
function createGenerateTool(generate) {
  return tool({
    name: DECISION_STEP_ID,
    description:
      "Call generate only for a well-formed VERDICT: ACCEPT with a non-empty Scout claim; otherwise return HOLD without calling generate.",
    inputSchema: { claim: "string", verdictText: "string" },
    execute: async ({ claim, verdictText }) => {
      const claimText = textValue(claim);
      const verdictRaw = textValue(verdictText);
      const detailed = parseVerdictDetailed(verdictRaw);
      if (!detailed.wellFormed || detailed.verdict !== "ACCEPT" || claimText.trim() === "") {
        return holdDecision(verdictRaw, detailed, claimText);
      }
      if (typeof generate !== "function") {
        throw new Error("runCase: generate callback is required to act on an ACCEPT verdict.");
      }
      const generated = await generate({ claim: claimText, verdictText: verdictRaw });
      if (
        !generated ||
        typeof generated !== "object" ||
        typeof generated.status !== "string" ||
        generated.status.trim() === "" ||
        typeof generated.reason !== "string" ||
        generated.reason.trim() === ""
      ) {
        throw new Error("runCase: generate must return {status, reason} with non-empty strings.");
      }
      return { status: generated.status, reason: generated.reason };
    },
  });
}

function caseScoutSpec(model) {
  return {
    id: "scout",
    name: "Scout",
    model,
    tools: [],
    instructions: [
      "You are Scout, the first live agent in Night Witness.",
      "You are given one evidence JSON object with sha, sonar, survivor, source, and tests, pinned to a single surviving mutant in src/gate.js.",
      "State the ONE observable behavior protected by the surviving check, one concrete distinguishing test input and its expected result, and why this matters given the Sonar evidence (gate, coverage, complexity, uncoveredConditions, issues).",
      "Reason only from the source and tests in the evidence; do not fabricate behavior, inputs, or results that they do not support.",
      "Answer concisely with only these labeled lines, in this order:",
      "BEHAVIOR: <observable behavior to protect>",
      "INPUT: <distinguishing test input>",
      "EXPECTED: <expected result for that input>",
      "WHY: <why the Sonar evidence makes this survivor matter>",
    ].join("\n"),
  };
}

function caseExaminerSpec(model) {
  return {
    id: "examiner",
    name: "Examiner",
    model,
    tools: [],
    instructions: [
      "You are Examiner, the second live agent in Night Witness. You did not write Scout's claim; check it skeptically against the same evidence JSON and the Scout claim you are given.",
      "Accept only if the source really implements the claimed observable behavior and Scout's distinguishing input/expected result really expose the survivor, consistent with the source, tests, sha, survivor, and Sonar evidence. If anything is ambiguous or unsupported, HOLD.",
      "Answer with ONLY these two lines, no extra prose:",
      "VERDICT: ACCEPT or VERDICT: HOLD",
      "REASON: <one line citing the evidence that decides it>",
    ].join("\n"),
  };
}

export function buildCaseWorkflow(model) {
  const scout = caseScoutSpec(model);
  const examiner = caseExaminerSpec(model);
  const workflow = defineWorkflow({
    id: CASE_WORKFLOW_ID,
    name: "Night Witness case",
    steps: [
      inputStep(),
      agentStep("scout", scout, { input: "{{input.evidence}}" }),
      agentStep("examiner", examiner, {
        input: "{{input.evidence}}\n\nSCOUT CLAIM:\n{{nodes.scout.content}}",
      }),
      toolStep(DECISION_STEP_ID, DECISION_STEP_ID, {
        arguments: {
          claim: "{{nodes.scout.content}}",
          verdictText: "{{nodes.examiner.content}}",
        },
      }),
      outputStep("final", { inputFrom: `nodes.${DECISION_STEP_ID}.content` }),
    ],
  });
  return { workflow, agents: [scout, examiner] };
}

function claimOf(result) {
  const step = stepById(result, "scout");
  return textValue(step?.content) || textValue(step?.output) || stepText(step);
}

function decisionValue(value) {
  if (typeof value === "string") {
    try {
      return decisionValue(JSON.parse(value));
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  if (typeof value.status === "string") {
    return { status: value.status, reason: value.reason };
  }
  return decisionValue(value.content) ?? decisionValue(value.text);
}

/** The decision is read back from the actual generate tool-step output. */
function decisionOf(result) {
  const step = stepById(result, DECISION_STEP_ID);
  const decision =
    decisionValue(step?.content) ?? decisionValue(step?.output) ?? decisionValue(result?.output);
  if (!decision) {
    throw new Error("runCase: Omega run finished without a usable generate decision.");
  }
  return decision;
}

function assertCaseEvidence(evidence) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    throw new Error("runCase: evidence must be a plain JSON object {sha, sonar, survivor, source, tests}.");
  }
  const evidenceJson = JSON.stringify(evidence);
  if (typeof evidenceJson !== "string") {
    throw new Error("runCase: evidence must be JSON-serializable.");
  }
  return evidenceJson;
}

/** Shared runner construction for runCase/resumeCase: identical workflow,
 * provider/tool registration, and atomic checkpoint saving on both paths. */
function buildCaseRunner({ model, env, stateDir, runId, generate, onEvent, providerRegistry, originalWorkflowRunId }) {
  const { workflow, agents } = buildCaseWorkflow(model);
  const built = providerRegistry
    ? { registry: providerRegistry, provider: { id: model }, keyEnv: providerKeyEnvName(model), hasKey: true }
    : buildProviderRegistry(model, env);
  const { registry } = built;

  const tools = new ToolRegistry();
  tools.register(createGenerateTool(generate));

  const runtime = new OmegaRuntime({ tools, providers: registry });
  const checkpointSaver = createCheckpointSaver(stateDir, runId, { originalWorkflowRunId });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents,
    onEvent: async (event) => {
      checkpointSaver(event);
      if (onEvent) await onEvent(event);
    },
  });
  return { workflow, runner };
}

const CHECKPOINT_PHASES = new Set(["after_superstep", "waiting", "failed", "finished"]);

function sameIds(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => value === b[i]);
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
        const nodeText = textValue(state.nodes[nodeId]);
        const stepTextValue = textValue(latestSuccessful.content) || textValue(latestSuccessful.output);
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
 * Validate a saved checkpoint against the supplied evidence and this
 * workflow graph BEFORE any model or worker invocation. The native runner
 * additionally enforces graph-fingerprint and node/edge references before
 * executing; this check pins the checkpoint to this logical run (runId +
 * original Omega workflow id) and to this evidence, and rejects
 * legacy/unbound or internally inconsistent checkpoints.
 */
function validateResumeCheckpoint(saved, evidenceJson, graph, runId) {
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
  const graphIds = new Set((graph.nodes ?? []).map((node) => node.id));
  for (const field of ["completedNodeIds", "scheduledNodeIds", "nextNodeIds"]) {
    for (const id of checkpoint[field]) {
      if (!graphIds.has(id)) {
        throw new Error(`Cannot resume: checkpoint references unknown node "${id}" for this workflow.`);
      }
    }
  }
  const order = (graph.nodes ?? []).map((node) => node.id);
  validateProgression(checkpoint, order);
  validateRestoredOutputs(checkpoint, order);
  return checkpoint;
}

/**
 * Run the live case workflow once:
 *
 *   input -> scout -> examiner -> generate (tool) -> final
 *
 * Scout and Examiner both receive `JSON.stringify(evidence)`; Examiner also
 * receives Scout's claim. The deterministic generate tool step is the only
 * caller of the `generate` callback, and only on a well-formed ACCEPT with a
 * non-empty claim. Checkpoints are saved with the existing helper, and the
 * optional `onEvent` observer is awaited for every Omega event.
 */
export async function runCase({
  model,
  env = process.env,
  stateDir = join(process.cwd(), ".state"),
  runId = `case-${new Date().toISOString().replace(/[:.]/g, "-")}`,
  evidence,
  generate,
  onEvent,
  providerRegistry,
} = {}) {
  assertSafeRunId(runId);
  const evidenceJson = assertCaseEvidence(evidence);
  if (onEvent !== undefined && onEvent !== null && typeof onEvent !== "function") {
    throw new Error("runCase: onEvent must be a function when provided.");
  }
  const { workflow, runner } = buildCaseRunner({ model, env, stateDir, runId, generate, onEvent, providerRegistry });

  const result = await runner.run(workflowGraph(workflow), {
    input: { evidence: evidenceJson },
  });

  return {
    result,
    claim: claimOf(result),
    verdictText: examinerTextOf(result),
    decision: decisionOf(result),
    originalWorkflowRunId: result.id,
  };
}

/**
 * Resume the case workflow from its saved checkpoint via Omega's native
 * AgentWorkflowRunner.resume(). Completed Scout/Examiner supersteps are
 * restored from checkpoint state and never re-run; a failed or in-flight
 * generate tool step is re-entered with its original input, which is safe
 * because generate callbacks used by Night Witness guard authoring with
 * durable receipts (see receipts.js).
 *
 * Note on OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT: no durable tool journal is
 * configured for this runner (by design — the warning is not suppressed),
 * so a tool step that was in flight when the process died re-runs on
 * resume rather than replaying a journaled result. Checkpointed agent
 * supersteps still do not repeat, and the generate step's authoring side
 * effect is receipt-guarded, so re-entry cannot repeat completed Tirion work.
 */
export async function resumeCase({
  model,
  env = process.env,
  stateDir = join(process.cwd(), ".state"),
  runId,
  evidence,
  generate,
  onEvent,
  providerRegistry,
} = {}) {
  assertSafeRunId(runId);
  const evidenceJson = assertCaseEvidence(evidence);
  if (onEvent !== undefined && onEvent !== null && typeof onEvent !== "function") {
    throw new Error("resumeCase: onEvent must be a function when provided.");
  }
  // Load + validate BEFORE building the runner or resuming: missing,
  // corrupt, unbound, mismatched, or internally inconsistent checkpoints
  // reject here, before any model or worker invocation. The saver for the
  // resumed run preserves the original Omega workflow id.
  const saved = loadSavedCheckpoint(stateDir, runId);
  const graph = workflowGraph(buildCaseWorkflow(model).workflow);
  const checkpoint = validateResumeCheckpoint(saved, evidenceJson, graph, runId);
  const { runner } = buildCaseRunner({
    model, env, stateDir, runId, generate, onEvent, providerRegistry,
    originalWorkflowRunId: saved.originalWorkflowRunId,
  });

  const result = await runner.resume(graph, { input: { evidence: evidenceJson } }, {
    checkpoint,
    runId: saved.workflowRunId,
  });

  return {
    result,
    claim: claimOf(result),
    verdictText: examinerTextOf(result),
    decision: decisionOf(result),
    originalWorkflowRunId: saved.originalWorkflowRunId,
    workflowRunId: result.id,
  };
}
