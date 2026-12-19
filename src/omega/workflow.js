import { join, resolve } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
} from "@future-agi/omega-core";
import { buildProviderRegistry, providerKeyEnvName } from "./provider.js";
import { createReadCaseTool } from "./tools.js";
import { scoutSpec } from "./scout.js";
import { examinerSpec } from "./examiner.js";
import { assertSafeRunId, createCheckpointSaver } from "./checkpoints.js";

export const WORKFLOW_ID = "night-witness-smoke";
export const DEFAULT_CASE_PATH = "examples/smoke-case.md";
export const DEFAULT_SUBJECT_PATH = "src/gate.js";

/**
 * Extract the raw AgentWorkflow graph from a defineWorkflow result.
 * AgentWorkflowRunner.run validates the graph itself (it reads
 * graph.id/graph.nodes), so passing the { workflow, agents, tools }
 * wrapper fails validation with "reading 'trim'" on an undefined id.
 */
export function workflowGraph(workflow) {
  return workflow?.workflow ?? workflow;
}

/**
 * The Milestone A graph (cookbook recipe 39 shape):
 *
 *   input -> read_case -> read_subject -> scout -> examiner -> final
 *
 * File content reaches the agents through tool-step output templates
 * ({{nodes.<step>.content.text}}), so neither agent needs tool-calling
 * reliability for the handoff to be genuine: both are live model runs
 * reasoning over real file contents, and Examiner sees Scout's content.
 */
export function buildNightWitnessWorkflow(model) {
  const scout = scoutSpec(model);
  const examiner = examinerSpec(model);
  const workflow = defineWorkflow({
    id: WORKFLOW_ID,
    name: "Night Witness smoke",
    steps: [
      inputStep(),
      toolStep("read_case", "read_case", {
        arguments: { path: "{{input.casePath}}" },
      }),
      toolStep("read_subject", "read_case", {
        arguments: { path: "{{input.subjectPath}}" },
      }),
      agentStep("scout", scout, {
        input:
          "CASE FILE:\n{{nodes.read_case.content.text}}\n\n" +
          "SUBJECT SOURCE:\n{{nodes.read_subject.content.text}}",
      }),
      agentStep("examiner", examiner, {
        input:
          "CASE FILE:\n{{nodes.read_case.content.text}}\n\n" +
          "SUBJECT SOURCE:\n{{nodes.read_subject.content.text}}\n\n" +
          "SCOUT CLAIM:\n{{nodes.scout.content}}",
      }),
      outputStep("final", { inputFrom: "nodes.examiner.content" }),
    ],
  });
  return { workflow, agents: [scout, examiner] };
}

/**
 * Parse Examiner's verdict strictly. The only accepted shapes are exactly
 * two non-empty lines:
 *
 *   VERDICT: ACCEPT
 *   REASON: <non-empty text>
 *
 * (or HOLD instead of ACCEPT). Ambiguous, duplicate, contradictory, or
 * malformed output — extra prose, verdict-like lines that are not exact,
 * missing/empty REASON, wrong order, non-string or empty input — defaults
 * to HOLD with wellFormed=false. ACCEPT is never inferred from loose
 * substring matching.
 */
export function parseVerdictDetailed(text) {
  const hold = (problems) => ({ verdict: "HOLD", wellFormed: false, problems });
  if (typeof text !== "string") return hold(["not-a-string"]);
  const lines = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return hold(["empty"]);

  const problems = [];
  if (lines.length !== 2) problems.push(`expected exactly 2 non-empty lines, got ${lines.length}`);
  const verdictLike = lines.filter((line) => /^VERDICT\b/i.test(line));
  const reasonLike = lines.filter((line) => /^REASON\b/i.test(line));
  if (verdictLike.length !== 1) problems.push(`expected exactly 1 VERDICT line, got ${verdictLike.length}`);
  if (reasonLike.length !== 1) problems.push(`expected exactly 1 REASON line, got ${reasonLike.length}`);

  const verdictMatch = /^VERDICT:\s+(ACCEPT|HOLD)$/.exec(lines[0] ?? "");
  if (!verdictMatch) problems.push("first line is not exactly 'VERDICT: ACCEPT' or 'VERDICT: HOLD'");
  const reasonMatch = /^REASON:\s+(\S.*)$/.exec(lines[1] ?? "");
  if (!reasonMatch) problems.push("second line is not 'REASON: <non-empty text>'");

  if (problems.length > 0) return hold(problems);
  return { verdict: verdictMatch[1], wellFormed: true, problems: [] };
}

/** Strict verdict: well-formed ACCEPT/HOLD only; anything else is HOLD. */
export function parseVerdict(text) {
  return parseVerdictDetailed(text).verdict;
}

/**
 * Extract Examiner's text from a finished workflow result for strict
 * parsing: the step's nested content string when present, else the
 * workflow output string. Never regex-searches JSON-stringified steps.
 */
export function examinerTextOf(result) {
  const step = stepById(result, "examiner");
  const candidates = [step?.content, step?.output, result?.output];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate;
    if (candidate && typeof candidate === "object" && typeof candidate.content === "string" && candidate.content.trim() !== "") {
      return candidate.content;
    }
  }
  return "";
}

/**
 * Find a finished step result by node id. On a resumed run a re-run node
 * appears twice (the restored failed record and the new invocation);
 * the latest invocation wins.
 */
export function stepById(result, nodeId) {
  const steps = Array.isArray(result?.steps) ? result.steps : [];
  return steps.findLast((s) => s?.nodeId === nodeId || s?.id === nodeId) ?? null;
}

/** Best-effort text of a step's content (string, or JSON for object content). */
export function stepText(step) {
  if (!step) return "";
  const content = step.content ?? step.output ?? "";
  return typeof content === "string" ? content : JSON.stringify(content);
}

/**
 * Run the live Scout -> Examiner handoff once.
 *
 * Saves every workflow checkpoint atomically under
 * `<stateDir>/<runId>/checkpoint.json` before the next step starts, so the
 * run is resumable in later milestones. Returns the raw workflow result
 * plus provider diagnostics (key present or not, by variable name only).
 */
export async function runSmokeWorkflow({
  model,
  env = process.env,
  rootDir = process.cwd(),
  stateDir = join(rootDir, ".state"),
  runId = `smoke-${new Date().toISOString().replace(/[:.]/g, "-")}`,
  casePath = DEFAULT_CASE_PATH,
  subjectPath = DEFAULT_SUBJECT_PATH,
  providerRegistry,
} = {}) {
  assertSafeRunId(runId);
  const { workflow, agents } = buildNightWitnessWorkflow(model);
  // Offline tests may inject a registry (e.g. Omega's echo provider);
  // live runs always build the real provider from OMEGA_MODEL.
  const built = providerRegistry
    ? { registry: providerRegistry, provider: { id: model }, keyEnv: providerKeyEnvName(model), hasKey: true }
    : buildProviderRegistry(model, env);
  const { registry, provider, keyEnv, hasKey } = built;

  const tools = new ToolRegistry();
  tools.register(createReadCaseTool(resolve(rootDir)));

  const runtime = new OmegaRuntime({ tools, providers: registry });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents,
    onEvent: createCheckpointSaver(stateDir, runId),
  });

  const result = await runner.run(workflowGraph(workflow), {
    input: { casePath, subjectPath },
  });

  return {
    result,
    runId,
    provider: { id: provider.id, keyEnv, hasKey },
    stateDir,
  };
}
