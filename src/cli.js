import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadEnvFileIfExists, requireModel } from "./config.js";
import { maskKnownSecrets, runDoctor } from "./doctor.js";
import { examinerTextOf, parseVerdictDetailed, runSmokeWorkflow, stepText } from "./omega/workflow.js";
import { runTirionTask } from "./tirion/worker.js";
import { parseMutationReport } from "./mutation/parse.js";
import { rankSurvivors, selectSurvivor } from "./mutation/rank.js";
import { resumeOnce, runOnce } from "./once.js";
import { generateMorningReport } from "./report/morning.js";
import { generatePublicExport } from "./report/export.js";
import { assertSafeShiftId } from "./shift/queue.js";
import { createAndRunShift, getShiftStatus, resumeShift } from "./shift/scheduler.js";
import { generateShiftReport } from "./shift/report.js";
import { generateShiftPublicExport } from "./shift/export.js";

export const USAGE = `Night Witness commands:
  node src/cli.js once --id RUN_ID     prove one surviving gate mutation against main (live)
  node src/cli.js doctor [--live]     verify environment (static checks + provider ping; --live adds the real handoff + Tirion child)
  node src/cli.js smoke                live Scout -> Examiner handoff over src/gate.js
  node src/cli.js tirion-smoke         live headless Tirion worker in a scratch dir
  node src/cli.js scan                 run Stryker on src/gate.js, then print parsed counts + ranked survivors
  node src/cli.js resume --id <runId>  resume an interrupted once run from its checkpoint + receipts
  node src/cli.js report --id <runId>  generate offline morning report (.state/<runId>/morning.md)
  node src/cli.js export --id <runId>  export public-safe evidence to runs/<runId>/
  node src/cli.js shift --id <shiftId> --hours <n>|--minutes <n> [--interval-minutes <n>] [--max-omega-requests <n>] [--max-cost-usd <n>]  run a persistent overnight shift (E2/E3)
  node src/cli.js shift-resume --id <shiftId>  resume an interrupted shift from persisted state
  node src/cli.js shift-status --id <shiftId>  print read-only shift status
  node src/cli.js shift-report --id <shiftId>  generate consolidated shift morning report (.state/shifts/<shiftId>/morning.md)
  node src/cli.js shift-export --id <shiftId>  export public-safe shift evidence bundle to runs/<shiftId>/`;

export function truncate(text, max = 800) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export async function cmdSmoke(deps = {}) {
  const log = deps.log ?? console.log;
  const env = deps.env ?? process.env;
  const mask = (t) => (deps.maskKnownSecrets ?? maskKnownSecrets)(t, env);
  const model = (deps.requireModel ?? requireModel)(env);
  const runImpl = deps.runSmokeWorkflow ?? runSmokeWorkflow;
  const { result, runId, provider, stateDir } = await runImpl({ model, env, rootDir: deps.rootDir });
  const detailed = (deps.parseVerdictDetailed ?? parseVerdictDetailed)(
    (deps.examinerTextOf ?? examinerTextOf)(result),
  );

  log(`model: ${model} (provider key env: ${provider.keyEnv} ${provider.hasKey ? "set" : "NOT set"})`);
  log(`run: ${runId} workflow: ${result.workflowId} status: ${result.status} supersteps: ${result.supersteps}`);
  for (const step of result.steps ?? []) {
    const id = step.nodeId ?? step.id ?? "?";
    log(`\n--- step ${id}: ${step.status ?? "?"} ---`);
    log(mask(truncate(stepText(step))));
  }
  log(`\nverdict: ${detailed.verdict}${detailed.wellFormed ? "" : ` (malformed — defaulted to HOLD: ${detailed.problems.join("; ")})`}`);
  log(`checkpoint: ${join(stateDir, runId, "checkpoint.json")}`);
  return result.status === "succeeded" && detailed.wellFormed ? 0 : 1;
}

export async function cmdTirionSmoke(deps = {}) {
  const log = deps.log ?? console.log;
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const now = deps.now ?? Date.now;
  const existsImpl = deps.existsSync ?? existsSync;
  const readImpl = deps.readFileSync ?? readFileSync;
  const mask = (t) => (deps.maskKnownSecrets ?? maskKnownSecrets)(t, env);
  const scratchDir = join(cwd, ".state", "scratch", `tirion-smoke-${now()}`);
  const task = [
    "Create a file named hello.txt in the current directory containing exactly this one line:",
    "night witness",
    "Do not change anything else. Do not run any commands.",
  ].join("\n");
  const result = await (deps.runTirionTask ?? runTirionTask)({ task, scratchDir, timeoutMs: 180000 });
  log(`scratch: ${scratchDir}`);
  log(`status: ${result.status} exitCode: ${result.exitCode} durationMs: ${result.durationMs} timedOut: ${result.timedOut}`);
  log(`tirion outcome: ${result.tirionOutcome ?? "(unparsed)"} session: ${result.sessionId ?? "-"}`);
  if (result.finalText) log(`final_text: ${mask(truncate(result.finalText, 300))}`);
  if (result.stderr) log(`stderr: ${mask(truncate(result.stderr, 400))}`);
  if (result.error) log(`tirion error: ${mask(truncate(result.error, 300))}`);

  const helloPath = join(scratchDir, "hello.txt");
  let content = null;
  if (existsImpl(helloPath)) {
    content = readImpl(helloPath, "utf8");
  }
  log(`hello.txt: ${content === null ? "MISSING" : JSON.stringify(content)}`);
  const fileOk = content !== null && content.trim() === "night witness";
  log(`file check: ${fileOk ? "PASS" : "FAIL"}`);
  return result.status === "succeeded" && fileOk ? 0 : 1;
}

export async function cmdScan(deps = {}) {
  const log = deps.log ?? console.log;
  const errorLog = deps.errorLog ?? console.error;
  const env = deps.env ?? process.env;
  const rootDir = deps.rootDir ?? process.cwd();
  const existsImpl = deps.existsSync ?? existsSync;
  const readImpl = deps.readFileSync ?? readFileSync;
  const rmImpl = deps.rmSync ?? rmSync;
  const spawnImpl = deps.spawnSync ?? spawnSync;
  const bin = deps.strykerBin ?? join(rootDir, "node_modules", "@stryker-mutator", "core", "bin", "stryker.js");
  if (!existsImpl(bin)) {
    errorLog("error: Stryker is not installed (missing node_modules/@stryker-mutator/core). Run: npm ci");
    return 1;
  }

  // Stale-report prevention: delete any previous report BEFORE running, so
  // a failed scan can never present an earlier report as current evidence.
  const reportPath = deps.reportPath ?? join(rootDir, "reports", "mutation", "mutation.json");
  rmImpl(reportPath, { force: true });

  const run = spawnImpl(process.execPath, [bin, "run"], { cwd: rootDir, stdio: "inherit" });
  const strykerExit = typeof run.status === "number" ? run.status : 1;

  if (!existsImpl(reportPath)) {
    errorLog(`error: Stryker finished (exit ${strykerExit}) without writing ${reportPath}; refusing to use any stale report`);
    return 1;
  }
  let parsed;
  try {
    parsed = (deps.parseMutationReport ?? parseMutationReport)(JSON.parse(readImpl(reportPath, "utf8")));
  } catch (error) {
    errorLog(`error: mutation report at ${reportPath} is invalid: ${error.message}`);
    return 1;
  }
  const mask = (t) => (deps.maskKnownSecrets ?? maskKnownSecrets)(t, env);
  const pct = !Number.isFinite(parsed.mutationScore) ? "n/a (no valid mutants)" : `${(parsed.mutationScore * 100).toFixed(2)}%`;
  log(`\nmutation report: ${reportPath}`);
  log(`total: ${parsed.counts.total} killed: ${parsed.counts.Killed ?? 0} survived: ${parsed.survivors.length} noCoverage: ${parsed.noCoverage.length} holds(timeout/runtime/compile): ${parsed.holds.length}`);
  log(`mutation score: ${pct} (mutation-testing-metrics: detected / valid; NoCoverage undetected, Runtime/Compile invalid, Ignored/Pending excluded)`);
  const ranked = (deps.rankSurvivors ?? rankSurvivors)(parsed.survivors);
  const top = (deps.selectSurvivor ?? selectSurvivor)(ranked);
  if (!top) {
    log("survivors: none");
  } else {
    log("ranked survivors (top 10):");
    for (const s of ranked.slice(0, 10)) {
      log(`- ${s.file}:${s.line}:${s.column} ${s.mutator} (weight ${s.weight}) ${mask(JSON.stringify(s.original))} -> ${mask(JSON.stringify(s.replacement))}`);
    }
    log(`top survivor: ${top.file}:${top.line} ${top.mutator} [${top.fingerprint}]`);
  }
  return strykerExit;
}

export function parseIdArg(rest) {
  const inlineId = rest.find((a) => a.startsWith("--id="))?.slice("--id=".length);
  const idIndex = rest.indexOf("--id");
  return inlineId ?? (idIndex >= 0 ? rest[idIndex + 1] : undefined);
}

/**
 * Strict shift-command argument parsing: safe shift ID, exactly one
 * duration for `shift` (--hours xor --minutes), positive interval,
 * no unknown/duplicate/conflicting options. Throws with an actionable
 * message on any violation (the caller maps it to exit code 2).
 */
export function parseShiftArgs(rest, command) {
  const fail = (message) => { throw new Error(message); };
  const allowed = command === "shift"
    ? new Set(["--id", "--hours", "--minutes", "--interval-minutes", "--max-omega-requests", "--max-cost-usd"])
    : new Set(["--id"]);
  const values = {};
  const seen = new Set();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    let name = token;
    let inline;
    if (token.startsWith("--") && token.includes("=")) {
      const eq = token.indexOf("=");
      name = token.slice(0, eq);
      inline = token.slice(eq + 1);
    }
    if (!allowed.has(name)) fail(`Unknown option ${name} for ${command}.`);
    if (seen.has(name)) fail(`Duplicate option ${name} for ${command}.`);
    seen.add(name);
    const value = inline ?? rest[++i];
    if (value === undefined || value.startsWith("--")) fail(`Missing value for ${name}.`);
    values[name] = value;
  }
  if (!values["--id"]) fail(`${command} requires --id <shiftId>.`);
  try {
    assertSafeShiftId(values["--id"]);
  } catch {
    fail(`Unsafe or invalid shift id: ${JSON.stringify(values["--id"])}`);
  }
  if (command !== "shift") return { id: values["--id"] };
  const hasHours = values["--hours"] !== undefined;
  const hasMinutes = values["--minutes"] !== undefined;
  if (hasHours === hasMinutes) fail("shift requires exactly one of --hours or --minutes.");
  const positive = (raw, label) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) fail(`${label} must be a positive finite number, got ${JSON.stringify(raw)}.`);
    return n;
  };
  const durationMs = Math.round(hasHours ? positive(values["--hours"], "--hours") * 3600000 : positive(values["--minutes"], "--minutes") * 60000);
  const intervalMs = Math.round((values["--interval-minutes"] !== undefined ? positive(values["--interval-minutes"], "--interval-minutes") : 30) * 60000);
  if (!Number.isInteger(durationMs) || durationMs <= 0) fail("shift duration must be a positive finite duration.");
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) fail("shift interval must be a positive finite duration.");
  let maxOmegaRequests = 12;
  if (values["--max-omega-requests"] !== undefined) {
    const parsedMaxOmega = Number(values["--max-omega-requests"]);
    if (!Number.isInteger(parsedMaxOmega) || parsedMaxOmega <= 0) fail("--max-omega-requests must be a positive integer.");
    maxOmegaRequests = parsedMaxOmega;
  }
  const maxCostUsd = values["--max-cost-usd"] !== undefined ? positive(values["--max-cost-usd"], "--max-cost-usd") : null;
  return { id: values["--id"], durationMs, intervalMs, maxOmegaRequests, maxCostUsd };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  (deps.loadEnvFileIfExists ?? loadEnvFileIfExists)();
  const [command = "doctor", ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  const log = deps.log ?? console.log;

  if (command === "doctor") {
    const { exitCode } = await (deps.runDoctor ?? runDoctor)({
      live: flags.has("--live"),
      env: deps.env,
      rootDir: deps.rootDir,
      log,
      nodeVersion: deps.nodeVersion,
      deps: deps.doctorDeps,
    });
    return exitCode;
  }
  if (command === "smoke") return cmdSmoke(deps);
  if (command === "tirion-smoke") return cmdTirionSmoke(deps);
  if (command === "scan") return cmdScan(deps);
  if (command === "once" && rest.length === 2 && rest[0] === "--id") return runOnce(rest[1]);
  if (command === "resume") {
    const id = parseIdArg(rest);
    if (!id) { log(USAGE); return 2; }
    return (deps.resumeOnce ?? resumeOnce)(id, deps.cwd ?? deps.rootDir ?? process.cwd(), deps.onceOverrides ?? {});
  }
  if (command === "export") {
    const id = parseIdArg(rest);
    if (!id) { log(USAGE); return 2; }
    const rootDir = deps.cwd ?? deps.rootDir ?? process.cwd();
    try {
      const { data, cleanupPending } = await (deps.generatePublicExport ?? generatePublicExport)({
        stateDir: join(rootDir, ".state"),
        runsDir: join(rootDir, "runs"),
        runId: id,
      });
      log(`export: runs/${id}/ (events.jsonl, summary.json, morning.md)`);
      log(`verified decision: ${data.overall}`);
      if (cleanupPending) log("cleanup pending: previous bundle backup retained for next invocation");
      return 0;
    } catch (error) {
      (deps.errorLog ?? console.error)(`error: ${maskKnownSecrets(error.message, deps.env ?? process.env)}`);
      return 1;
    }
  }
  if (command === "report") {
    const id = parseIdArg(rest);
    if (!id) { log(USAGE); return 2; }
    const rootDir = deps.cwd ?? deps.rootDir ?? process.cwd();
    try {
      const { data } = await (deps.generateMorningReport ?? generateMorningReport)({
        stateDir: join(rootDir, ".state"),
        runId: id,
      });
      log(`report: .state/${id}/morning.md`);
      log(`decision: ${data.overall}`);
      if (Number.isFinite(data.beforeScore) && Number.isFinite(data.afterScore)) {
        log(`mutation score: ${(data.beforeScore * 100).toFixed(2)}% -> ${(data.afterScore * 100).toFixed(2)}% (${data.improvementPp > 0 ? "+" : ""}${data.improvementPp?.toFixed(2)} pp)`);
      }
      return 0;
    } catch (error) {
      (deps.errorLog ?? console.error)(`error: ${maskKnownSecrets(error.message, deps.env ?? process.env)}`);
      return 1;
    }
  }
  if (command === "shift" || command === "shift-resume" || command === "shift-status" || command === "shift-report" || command === "shift-export") {
    let parsed;
    try {
      parsed = parseShiftArgs(rest, command);
    } catch (error) {
      (deps.errorLog ?? console.error)(`error: ${error.message}`);
      log(USAGE);
      return 2;
    }
    const rootDir = deps.cwd ?? deps.rootDir ?? process.cwd();
    const stateDir = join(rootDir, ".state");
    try {
      if (command === "shift-status") {
        const { lines } = getShiftStatus({ stateDir, shiftId: parsed.id, now: deps.shiftServices?.now });
        for (const line of lines) log(line);
        return 0;
      }
      if (command === "shift-report") {
        const { data } = await (deps.generateShiftReport ?? generateShiftReport)({ stateDir, shiftId: parsed.id });
        log(`shift report: .state/shifts/${parsed.id}/morning.md`);
        log(`verified: ${data.summary.verified}`);
        return 0;
      }
      if (command === "shift-export") {
        const { summary, cleanupPending } = await (deps.generateShiftPublicExport ?? generateShiftPublicExport)({
          stateDir, runsDir: join(rootDir, "runs"), shiftId: parsed.id,
        });
        log(`shift export: runs/${parsed.id}/ (morning.md, events.jsonl, summary.json)`);
        log(`verified: ${summary.verification.verified}`);
        if (cleanupPending) log("cleanup pending: previous bundle backup retained for next invocation");
        return 0;
      }
      if (command === "shift-resume") {
        const { state } = await resumeShift({ stateDir, root: rootDir, shiftId: parsed.id, services: deps.shiftServices });
        log(`shift ${state.shiftId}: ${state.status}`);
        return state.status === "completed" ? 0 : 1;
      }
      const state = await createAndRunShift({
        stateDir, root: rootDir, shiftId: parsed.id,
        durationMs: parsed.durationMs, intervalMs: parsed.intervalMs,
        maxOmegaRequests: parsed.maxOmegaRequests, maxCostUsd: parsed.maxCostUsd,
        services: deps.shiftServices,
      });
      log(`shift ${state.shiftId}: ${state.status}`);
      return state.status === "completed" ? 0 : 1;
    } catch (error) {
      (deps.errorLog ?? console.error)(`error: ${maskKnownSecrets(error.message, deps.env ?? process.env)}`);
      return 1;
    }
  }
  log(USAGE);
  return 2;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(`error: ${maskKnownSecrets(String(error?.stack ?? error), process.env).split("\n").slice(0, 6).join("\n")}`);
      process.exit(1);
    });
}
