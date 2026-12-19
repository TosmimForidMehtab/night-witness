import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  CommandSubagentRunner,
  LocalSandbox,
  createShellSubagentProfile,
} from "@future-agi/omega-core";

/**
 * Headless Tirion worker supervision, following Omega cookbook recipe 52
 * (supervise CLI subagents): a fixed shell-subagent profile run by
 * CommandSubagentRunner inside a LocalSandbox rooted at a disposable
 * scratch directory. The task travels on stdin (`tirion --prompt -`),
 * stdout is result-json, and permissions fail on ask so an unattended
 * worker can never wait on (or silently receive) an approval.
 *
 * Environment: the sandbox starts commands from a minimal base (PATH,
 * HOME, temp vars) and does not inherit the host environment. Tirion does
 * need to locate its own credential/workspace store, so we forward an
 * explicit allowlist of path variables (no secret-valued variables).
 */
export const TIRION_ENV_ALLOWLIST = [
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SystemRoot",
  "windir",
  "TEMP",
  "TMP",
];

export function buildTirionEnv(sourceEnv = process.env) {
  const picked = {};
  for (const name of TIRION_ENV_ALLOWLIST) {
    if (sourceEnv[name]) picked[name] = sourceEnv[name];
  }
  return picked;
}

/** Fixed argv for one headless Tirion run. `mode`/`access` keep their defaults unless overridden (doctor's reply probe uses ask/manual). */
export function tirionArgs({ mode = "build", access = "workspace" } = {}) {
  return [
    "--mode",
    mode,
    "--access",
    access,
    "--prompt",
    "-",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--format",
    "result-json",
  ];
}

export function buildTirionProfile({ scratchDir, timeoutMs = 180000, command = "tirion", mode, access, args } = {}) {
  return createShellSubagentProfile({
    id: "tirion-worker",
    name: "Tirion worker",
    runtime: "code-agent",
    command,
    args: args ?? tirionArgs({ mode, access }),
    cwd: resolve(scratchDir),
    timeoutMs,
    description: "Headless Tirion run confined to a Night Witness scratch directory.",
  });
}

/**
 * Parse Tirion's `--format result-json` stdout when it is a single JSON
 * object. Returns null fields (rather than throwing) when stdout is not
 * parseable, so callers can report the raw evidence.
 */
export function parseTirionResultJson(stdout) {
  if (typeof stdout !== "string" || stdout.trim() === "") return {};
  try {
    const parsed = JSON.parse(stdout.trim());
    return {
      outcome: parsed?.outcome?.status ?? null,
      finalText: typeof parsed?.final_text === "string" ? parsed.final_text : null,
      exitCode: typeof parsed?.exit_code === "number" ? parsed.exit_code : null,
      sessionId: typeof parsed?.session_id === "string" ? parsed.session_id : null,
      error: typeof parsed?.error === "string" ? parsed.error : null,
    };
  } catch {
    return {};
  }
}

/**
 * Run one supervised headless Tirion task in `scratchDir`.
 *
 * @returns the CommandSubagentRunner result fields plus parsed
 *   result-json fields (`tirionOutcome`, `finalText`, ...). A failed or
 *   timed-out worker is returned as data (status !== "succeeded") — callers
 *   turn that into a HOLD, never a fabricated success.
 */
export async function runTirionTask({
  task,
  scratchDir,
  timeoutMs = 180000,
  command = process.env.TIRION_BIN || "tirion",
  args,
  mode,
  access,
  sourceEnv = process.env,
} = {}) {
  if (typeof task !== "string" || task.trim() === "") {
    throw new Error("runTirionTask: task must be a non-empty string (sent on stdin).");
  }
  const root = resolve(scratchDir);
  mkdirSync(root, { recursive: true });

  const profile = buildTirionProfile({ scratchDir: root, timeoutMs, command, mode, access, args });
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    env: buildTirionEnv(sourceEnv),
  });
  const runner = new CommandSubagentRunner({ defaultTimeoutMs: timeoutMs });

  const result = await runner.run({
    task,
    profile,
    sandbox,
    stdin: task,
    timeoutMs,
    cwd: root,
  });

  const parsed = parseTirionResultJson(result.stdout);
  return {
    status: result.status,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    summary: result.summary,
    stdout: result.stdout,
    stderr: result.stderr,
    cwd: result.cwd,
    ...parsed,
    tirionOutcome: parsed.outcome ?? null,
  };
}
