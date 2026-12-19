import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  maskKnownSecrets,
  nodePreferredOk,
  nodeVersionOk,
  pingProvider,
  runCapture,
  runDoctor,
} from "../src/doctor.js";

// Offline doctor tests with injected fakes: no model calls, no CLI spawns
// (except the two explicit runCapture probes of the local node binary).

const WANTED = [
  "AgentWorkflowRunner", "createProviderFromModel", "CommandSubagentRunner",
  "createShellSubagentProfile", "LocalSandbox", "OmegaRuntime",
  "ProviderRegistry", "ToolRegistry", "defineWorkflow", "agentStep",
  "toolStep", "runAgent", "tool",
];

function fakeCore(overrides = {}) {
  return Object.fromEntries([
    ...WANTED.map((name) => [name, () => {}]),
    ["runAgent", async () => ({ content: "ready" })],
    ...Object.entries(overrides),
  ]);
}

function baseDeps(overrides = {}) {
  return {
    importCore: async () => fakeCore(),
    importSdk: async () => ({ runAgent() {}, createOmega() {} }),
    runCapture: async (cmd) => ({
      ok: true,
      stdout: String(cmd).includes("tirion") ? "tirion 9.9.9\n" : "1.5.0\n",
      stderr: "",
      error: null,
    }),
    pingProvider: async () => "ready",
    buildNightWitnessWorkflow: () => ({ workflow: { workflow: { id: "night-witness-smoke" } } }),
    runSmokeWorkflow: async () => ({
      result: {
        status: "succeeded",
        output: "VERDICT: ACCEPT\nREASON: ok",
        steps: [{ nodeId: "examiner", content: { content: "VERDICT: ACCEPT\nREASON: ok" } }],
      },
      runId: "doctor-live-smoke",
    }),
    runTirionTask: async () => ({ status: "succeeded", exitCode: 0, finalText: "ready" }),
    ...overrides,
  };
}

const GOOD_ENV = { OMEGA_MODEL: "nvidia:test/model", NVIDIA_API_KEY: "fake-key-value-123456" };

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "nw-doctor-"));
}

async function doctor({ env = GOOD_ENV, live = false, nodeVersion = "v24.11.0", deps = baseDeps() } = {}) {
  const lines = [];
  const out = await runDoctor({ env, rootDir: tempRoot(), live, nodeVersion, log: (l) => lines.push(String(l)), deps });
  return { ...out, lines, byName: Object.fromEntries(out.checks.map((c) => [c.name, c])) };
}

test("node version helpers encode the supported ranges", () => {
  assert.equal(nodeVersionOk("v22.18.0"), true);
  assert.equal(nodeVersionOk("v22.17.9"), false);
  assert.equal(nodeVersionOk("v20.0.0"), false);
  assert.equal(nodeVersionOk("not-a-version"), false);
  assert.equal(nodePreferredOk("v22.18.0"), true);
  assert.equal(nodePreferredOk("v24.11.0"), true);
  assert.equal(nodePreferredOk("v25.1.0"), true);
  assert.equal(nodePreferredOk("v24.3.0"), false);
  assert.equal(nodePreferredOk("v23.5.0"), false);
});

test("maskKnownSecrets redacts long secret values only", () => {
  const env = { SOME_API_KEY: "super-secret-value", SHORT_TOKEN: "abc" };
  assert.equal(maskKnownSecrets("leaked super-secret-value here", env), "leaked *** here");
  assert.equal(maskKnownSecrets("abc stays", env), "abc stays");
});

test("runCapture runs a local command and reports failures without throwing", async () => {
  const ok = await runCapture(process.execPath, ["--version"]);
  assert.equal(ok.ok, true);
  assert.match(ok.stdout, /^v\d+\./);
  const missing = await runCapture("night-witness-definitely-missing-binary-xyz", ["--version"]);
  assert.equal(missing.ok, false);
  assert.ok(missing.error);
});

test("pingProvider uses the injected core/buildProvider and stringifies object content", async () => {
  const reply = await pingProvider("nvidia:x/y", {}, {
    importCore: async () => ({ runAgent: async () => ({ content: "ready" }) }),
    buildProvider: (model, env, opts) => {
      assert.equal(opts.timeoutMs, 60000);
      return { provider: { id: model } };
    },
  });
  assert.equal(reply, "ready");
  const objectReply = await pingProvider("nvidia:x/y", {}, {
    importCore: async () => ({ runAgent: async () => ({ content: { text: "hi" } }) }),
    buildProvider: () => ({ provider: { id: "nvidia:x/y" } }),
  });
  assert.equal(objectReply, JSON.stringify({ text: "hi" }));
});

test("happy-path static doctor passes with only the Sonar warn", async () => {
  const { checks, exitCode, byName } = await doctor();
  assert.equal(exitCode, 0);
  assert.equal(byName.node.status, "pass");
  assert.equal(byName["omega-sdk"].status, "pass");
  assert.equal(byName["tirion-cli"].status, "pass");
  assert.equal(byName["omega-cli"].status, "pass");
  assert.equal(byName.omegamodel.status, "pass");
  assert.equal(byName["provider-key"].status, "pass");
  assert.equal(byName["provider-ping"].status, "pass");
  assert.equal(byName["state-checkpoint"].status, "pass");
  assert.equal(byName["workflow-shape"].status, "pass");
  assert.equal(byName.sonar.status, "warn");
  assert.equal(checks.length, 10);
});

test("node outside the preferred range is a warn; below the floor is a fail", async () => {
  assert.equal((await doctor({ nodeVersion: "v24.3.0" })).byName.node.status, "warn");
  assert.equal((await doctor({ nodeVersion: "v20.0.0" })).byName.node.status, "fail");
});

test("missing SDK exports, throwing imports, and unrunnable CLIs fail their checks", async () => {
  const missingExports = await doctor({ deps: baseDeps({ importCore: async () => ({}) }) });
  assert.equal(missingExports.byName["omega-sdk"].status, "fail");
  const throwing = await doctor({ deps: baseDeps({ importCore: async () => { throw new Error("no module"); } }) });
  assert.equal(throwing.byName["omega-sdk"].status, "fail");
  assert.match(throwing.byName["omega-sdk"].detail, /run npm ci/);

  const cliFail = await doctor({
    deps: baseDeps({ runCapture: async () => ({ ok: false, stdout: "", stderr: "", error: "spawn ENOENT" }) }),
  });
  assert.equal(cliFail.byName["tirion-cli"].status, "fail");
  assert.equal(cliFail.byName["omega-cli"].status, "fail");
});

test("missing or malformed OMEGA_MODEL fails before any provider-key/ping records", async () => {
  const missing = await doctor({ env: {} });
  assert.equal(missing.byName.omegamodel.status, "fail");
  assert.equal(missing.byName["provider-key"], undefined);
  assert.equal(missing.byName["provider-ping"], undefined);
  assert.equal(missing.exitCode, 1);

  const malformed = await doctor({ env: { OMEGA_MODEL: "nvidia/nemotron-3-ultra-550b-a55b:free" } });
  assert.equal(malformed.byName.omegamodel.status, "fail");
  assert.match(malformed.byName.omegamodel.detail, /single token before the first colon/);
});

test("absent key records provider-key fail and skips the ping; empty/throwing pings fail", async () => {
  const noKey = await doctor({ env: { OMEGA_MODEL: "nvidia:test/model" } });
  assert.equal(noKey.byName["provider-key"].status, "fail");
  assert.equal(noKey.byName["provider-ping"].status, "fail");
  assert.match(noKey.byName["provider-ping"].detail, /skipped/);

  const empty = await doctor({ deps: baseDeps({ pingProvider: async () => "  " }) });
  assert.equal(empty.byName["provider-ping"].status, "fail");
  const throwingPing = await doctor({ deps: baseDeps({ pingProvider: async () => { throw new Error("410 Gone"); } }) });
  assert.equal(throwingPing.byName["provider-ping"].status, "fail");
  assert.match(throwingPing.byName["provider-ping"].detail, /410 Gone/);
});

test("workflow build failure and configured Sonar are reported honestly", async () => {
  const broken = await doctor({ deps: baseDeps({ buildNightWitnessWorkflow: () => { throw new Error("bad graph"); } }) });
  assert.equal(broken.byName["workflow-shape"].status, "fail");

  const sonar = await doctor({ env: { ...GOOD_ENV, SONAR_PROJECT_KEY: "p1", SONAR_ORG: "o1", SONAR_TOKEN: "tok-value-123" } });
  assert.equal(sonar.byName.sonar.status, "warn");
  assert.match(sonar.byName.sonar.detail, /present \(project p1\)/);
});

test("live doctor passes with a well-formed ACCEPT handoff and a ready Tirion probe", async () => {
  const { exitCode, byName } = await doctor({ live: true });
  assert.equal(exitCode, 0);
  assert.equal(byName["live-handoff"].status, "pass");
  assert.match(byName["live-handoff"].detail, /verdict=ACCEPT/);
  assert.equal(byName["live-tirion"].status, "pass");
});

test("live doctor fails malformed verdicts, throwing smoke, and non-ready Tirion probes", async () => {
  const malformed = await doctor({
    live: true,
    deps: baseDeps({
      runSmokeWorkflow: async () => ({
        result: { status: "succeeded", output: "VERDICT: ACCEPTED\nREASON: x", steps: [{ nodeId: "examiner", content: "VERDICT: ACCEPTED\nREASON: x" }] },
        runId: "doctor-live-smoke",
      }),
    }),
  });
  assert.equal(malformed.byName["live-handoff"].status, "fail");
  assert.match(malformed.byName["live-handoff"].detail, /wellFormed=false/);

  const throwingSmoke = await doctor({ live: true, deps: baseDeps({ runSmokeWorkflow: async () => { throw new Error("provider exploded"); } }) });
  assert.equal(throwingSmoke.byName["live-handoff"].status, "fail");
  assert.match(throwingSmoke.byName["live-handoff"].detail, /provider exploded/);

  const notReady = await doctor({ live: true, deps: baseDeps({ runTirionTask: async () => ({ status: "succeeded", exitCode: 0, finalText: "nope" }) }) });
  assert.equal(notReady.byName["live-tirion"].status, "fail");
  const tirionThrows = await doctor({ live: true, deps: baseDeps({ runTirionTask: async () => { throw new Error("spawn gone"); } }) });
  assert.equal(tirionThrows.byName["live-tirion"].status, "fail");
});

test("live handoff is skipped (recorded fail) when no key is present, Tirion still probed", async () => {
  const { byName } = await doctor({ live: true, env: { OMEGA_MODEL: "nvidia:test/model" } });
  assert.equal(byName["live-handoff"].status, "fail");
  assert.match(byName["live-handoff"].detail, /skipped/);
  assert.equal(byName["live-tirion"].status, "pass");
});
