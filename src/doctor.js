import { execFile } from "node:child_process";
import { join } from "node:path";
import { getConfig, hasSecret, requireModel } from "./config.js";
import { buildProvider, buildProviderRegistry, providerKeyEnvName } from "./omega/provider.js";
import { loadSavedCheckpoint, saveCheckpoint } from "./omega/checkpoints.js";
import { buildNightWitnessWorkflow, examinerTextOf, parseVerdictDetailed, runSmokeWorkflow } from "./omega/workflow.js";
import { runTirionTask } from "./tirion/worker.js";

/** Replace known secret values in text destined for the terminal/log. */
export function maskKnownSecrets(text, env = process.env) {
  let out = String(text ?? "");
  for (const [name, value] of Object.entries(env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(name) && typeof value === "string" && value.trim().length >= 6) {
      out = out.split(value).join("***");
    }
  }
  return out;
}

export function runCapture(command, args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolvePromise) => {
    // Windows .cmd shims cannot be spawned directly without a shell (and
    // shell:true with args is deprecated, DEP0190); route them via cmd.exe
    // with shell:false. All call sites pass fixed, internal argument lists.
    const viaCmd = process.platform === "win32" && command.endsWith(".cmd");
    const bin = viaCmd ? "cmd.exe" : command;
    const binArgs = viaCmd ? ["/d", "/s", "/c", command, ...args] : args;
    execFile(bin, binArgs, { timeout: timeoutMs }, (error, stdout, stderr) => {
        resolvePromise({
          ok: !error,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          error: error ? String(error.message ?? error) : null,
        });
      },
    );
  });
}

export function nodeVersionOk(version) {
  const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 22 || (major === 22 && minor >= 18);
}

/**
 * Preferred range from package.json engines: the intersection of the
 * installed dependencies' engine requirements (Omega >=22.18, Stryker
 * >=22, c8 ^22.12 || >=23, Stryker's transitive Babel ^22.18 || >=24.11).
 * Node >=22.18 outside this range still runs, with EBADENGINE warnings.
 */
export function nodePreferredOk(version) {
  const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return (major === 22 && minor >= 18) || (major === 24 && minor >= 11) || major > 24;
}

export async function pingProvider(model, env, deps = {}) {
  const core = await (deps.importCore ?? (() => import("@future-agi/omega-core")))();
  const { provider } = (deps.buildProvider ?? buildProvider)(model, env, { timeoutMs: 60000 });
  const result = await core.runAgent(
    {
      id: "doctor-ping",
      name: "Doctor ping",
      instructions: "Reply with exactly the word: ready. No other text.",
      model,
      tools: [],
    },
    "ping",
    { providers: [provider] },
  );
  return typeof result?.content === "string" ? result.content : JSON.stringify(result?.content ?? "");
}

/**
 * Environment verification for Milestone A.
 *
 * Default: Node/SDK/CLI versions, model config, provider key presence (by
 * variable name only), one real provider ping when a key is present,
 * checkpoint write/read roundtrip, offline workflow-shape build, and a
 * Sonar configured/not-configured report (live Sonar reads are Milestone
 * B/C — doctor never fabricates a pass).
 *
 * With `live: true`, additionally runs the real Scout -> Examiner handoff
 * and a real headless Tirion reply probe.
 *
 * Logs one line per check and returns { checks, exitCode }.
 */
export async function runDoctor({ env = process.env, rootDir = process.cwd(), live = false, log = console.log, nodeVersion, deps = {} } = {}) {
  const version = nodeVersion ?? process.version;
  const dynImportCore = deps.importCore ?? (() => import("@future-agi/omega-core"));
  const dynImportSdk = deps.importSdk ?? (() => import("@future-agi/omega-sdk"));
  const capture = deps.runCapture ?? runCapture;
  const pingImpl = deps.pingProvider ?? pingProvider;
  const smokeImpl = deps.runSmokeWorkflow ?? runSmokeWorkflow;
  const tirionImpl = deps.runTirionTask ?? runTirionTask;
  const buildWorkflowImpl = deps.buildNightWitnessWorkflow ?? buildNightWitnessWorkflow;
  const checks = [];
  const record = (name, status, detail) => {
    const clean = maskKnownSecrets(detail, env);
    checks.push({ name, status, detail: clean });
    const label = status === "pass" ? "PASS" : status === "warn" ? "WARN" : "FAIL";
    log(`[${label}] ${name} — ${clean}`);
  };

  // Node version: hard floor >=22.18 (Omega), preferred ^22.18 || >=24.11
  // (package.json engines — intersection of installed dependency ranges).
  {
    if (!nodeVersionOk(version)) {
      record("node", "fail", `node ${version} (requires >=22.18.0; supported range ^22.18.0 || >=24.11.0)`);
    } else if (!nodePreferredOk(version)) {
      record("node", "warn", `node ${version} runs, but the supported range is ^22.18.0 || >=24.11.0 (outside it, Stryker's transitive Babel prints EBADENGINE warnings)`);
    } else {
      record("node", "pass", `node ${version} (supported range ^22.18.0 || >=24.11.0)`);
    }
  }

  // Installed SDK packages and the exports this project actually uses.
  try {
    const core = await dynImportCore();
    const sdk = await dynImportSdk();
    const wanted = [
      "AgentWorkflowRunner",
      "createProviderFromModel",
      "CommandSubagentRunner",
      "createShellSubagentProfile",
      "LocalSandbox",
      "OmegaRuntime",
      "ProviderRegistry",
      "ToolRegistry",
      "defineWorkflow",
      "agentStep",
      "toolStep",
      "runAgent",
      "tool",
    ];
    const missing = wanted.filter((name) => typeof core[name] !== "function");
    const sdkOk = typeof sdk.runAgent === "function" && typeof sdk.createOmega === "function";
    record(
      "omega-sdk",
      missing.length === 0 && sdkOk ? "pass" : "fail",
      missing.length === 0 && sdkOk
        ? `@future-agi/omega-core exports verified (${wanted.length} functions); @future-agi/omega-sdk runAgent/createOmega present`
        : `omega-core missing exports: ${missing.join(", ") || "(none)"}; @future-agi/omega-sdk runAgent/createOmega ${sdkOk ? "present" : "missing"}`,
    );
  } catch (error) {
    record("omega-sdk", "fail", `import failed: ${error.message} (run npm ci)`);
  }

  // CLIs on PATH
  const tirionVersion = await capture(env.TIRION_BIN || "tirion", ["--version"]);
  record(
    "tirion-cli",
    tirionVersion.ok ? "pass" : "fail",
    tirionVersion.ok
      ? (tirionVersion.stdout.trim().split("\n")[0] || "tirion present")
      : `tirion not runnable: ${tirionVersion.error} (install Tirion CLI and run: tirion auth login)`,
  );
  const omegaCmd = process.platform === "win32" ? "omega.cmd" : "omega";
  const omegaVersion = await capture(omegaCmd, ["--version"]);
  record(
    "omega-cli",
    omegaVersion.ok ? "pass" : "fail",
    omegaVersion.ok
      ? `omega ${(omegaVersion.stdout.trim().split("\n")[0] || "").trim()}`
      : `omega CLI not runnable: ${omegaVersion.error} (npm i -g @future-agi/omega)`,
  );

  // Model configuration and key presence (names only, never values)
  let model = "";
  try {
    model = requireModel(env);
    record("omegamodel", "pass", `OMEGA_MODEL=${model}`);
  } catch (error) {
    record("omegamodel", "fail", error.message);
  }
  const keyEnv = model ? providerKeyEnvName(model) : null;
  const keyPresent = keyEnv ? hasSecret(env, keyEnv) : false;
  if (model) {
    record(
      "provider-key",
      keyPresent ? "pass" : "fail",
      keyPresent
        ? `${keyEnv} is set in the environment`
        : `${keyEnv} is not set. createProviderFromModel reads the vendor key from the environment; add ${keyEnv} to your local .env (the key stored by 'omega setup' in ~/.omega is not read by the SDK).`,
    );
  }

  // Real provider ping (only when a key exists to ping with)
  if (model && keyPresent) {
    try {
      const reply = await pingImpl(model, env, deps);
      // Any non-empty live reply proves the provider path end to end; the
      // exact word is the model's choice (instruction-following varies).
      const ok = reply.trim().length > 0;
      record("provider-ping", ok ? "pass" : "fail", ok ? `live reply received: ${JSON.stringify(reply.trim().slice(0, 80))}` : "live reply was empty");
    } catch (error) {
      record("provider-ping", "fail", `live provider call failed: ${String(error?.message ?? error).slice(0, 300)}`);
    }
  } else if (model) {
    record("provider-ping", "fail", "skipped: no provider key in env (see provider-key check)");
  }

  // Local state write + checkpoint roundtrip (offline, no model)
  try {
    const stateDir = join(rootDir, ".state");
    saveCheckpoint(stateDir, "doctor-probe", {
      workflowRunId: "doctor-probe",
      checkpoint: { probe: true },
    });
    const loaded = loadSavedCheckpoint(stateDir, "doctor-probe");
    record(
      "state-checkpoint",
      loaded.workflowRunId === "doctor-probe" ? "pass" : "fail",
      "atomic checkpoint save/load roundtrip under .state/",
    );
  } catch (error) {
    record("state-checkpoint", "fail", error.message);
  }

  // Workflow graph builds offline (construction only, no model call)
  if (model) {
    try {
      const { workflow } = buildWorkflowImpl(model);
      const graph = workflow?.workflow ?? workflow;
      record(
        "workflow-shape",
        "pass",
        `workflow "${graph?.id ?? "night-witness-smoke"}" built with Scout + Examiner steps`,
      );
    } catch (error) {
      record("workflow-shape", "fail", `workflow build failed: ${error.message}`);
    }
  }

  // Sonar: report configured state honestly; live reads land in Milestone B/C.
  const cfg = getConfig(env);
  const sonarConfigured = Boolean(cfg.sonarProjectKey && cfg.sonarOrg && hasSecret(env, "SONAR_TOKEN"));
  record(
    "sonar",
    "warn",
    sonarConfigured
      ? `SONAR_PROJECT_KEY/SONAR_ORG/SONAR_TOKEN present (project ${cfg.sonarProjectKey}); live Sonar reads are Milestone B/C, not faked here`
      : "not configured yet (SONAR_PROJECT_KEY/SONAR_ORG/SONAR_TOKEN unset); required from Milestone B, never faked",
  );

  if (live) {
    // Real two-agent handoff
    if (model && keyPresent) {
      try {
        const { result, runId } = await smokeImpl({
          model,
          env,
          rootDir,
          runId: "doctor-live-smoke",
        });
        const detailed = parseVerdictDetailed(examinerTextOf(result));
        const ok = result.status === "succeeded" && detailed.wellFormed;
        record(
          "live-handoff",
          ok ? "pass" : "fail",
          `run ${runId} status=${result.status} verdict=${detailed.verdict} wellFormed=${detailed.wellFormed}${detailed.wellFormed ? "" : ` problems=[${detailed.problems.join("; ")}]`}`,
        );
      } catch (error) {
        const stack = String(error?.stack ?? error?.message ?? error).split("\n").slice(0, 4).join(" | ");
        record("live-handoff", "fail", `live handoff failed: ${stack.slice(0, 400)}`);
      }
    } else {
      record("live-handoff", "fail", "skipped: needs OMEGA_MODEL and provider key in env");
    }

    // Real headless Tirion child (reply-only ask probe)
    try {
      const probe = await tirionImpl({
        task: "Reply with only the word ready. Do not use any tools.",
        scratchDir: join(rootDir, ".state", "scratch", "doctor-probe"),
        timeoutMs: 120000,
        mode: "ask",
        access: "manual",
      });
      const saidReady = typeof probe.finalText === "string" && /\bready\b/i.test(probe.finalText);
      record(
        "live-tirion",
        probe.status === "succeeded" && saidReady ? "pass" : "fail",
        `status=${probe.status} exitCode=${probe.exitCode} final_text=${JSON.stringify((probe.finalText ?? "").trim().slice(0, 60))}`,
      );
    } catch (error) {
      record("live-tirion", "fail", `headless Tirion probe failed to run: ${String(error?.message ?? error).slice(0, 300)}`);
    }
  }

  const failures = checks.filter((c) => c.status === "fail").length;
  const warnings = checks.filter((c) => c.status === "warn").length;
  log(`doctor: ${checks.length - failures - warnings} pass, ${warnings} warn, ${failures} fail${live ? " (live)" : ""}`);
  return { checks, exitCode: failures > 0 ? 1 : 0 };
}
