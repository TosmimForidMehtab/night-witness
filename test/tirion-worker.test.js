import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildTirionEnv,
  buildTirionProfile,
  parseTirionResultJson,
  runTirionTask,
  tirionArgs,
} from "../src/tirion/worker.js";

// Offline profile/env tests only. The live child runs via
// `npm run tirion:smoke` / `npm run doctor -- --live`, never in npm test.

test("tirionArgs default to a supervised headless build run that fails on ask", () => {
  assert.deepEqual(tirionArgs(), [
    "--mode",
    "build",
    "--access",
    "workspace",
    "--prompt",
    "-",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--format",
    "result-json",
  ]);
  assert.deepEqual(tirionArgs({ mode: "ask", access: "manual" }).slice(0, 4), [
    "--mode",
    "ask",
    "--access",
    "manual",
  ]);
});

test("buildTirionEnv forwards only the allowlist (path vars), never secrets", () => {
  const env = buildTirionEnv({
    PATH: "C:\\tools",
    APPDATA: "C:\\Users\\x\\AppData\\Roaming",
    NVIDIA_API_KEY: "nvapi-secret",
    SONAR_TOKEN: "sonar-secret",
    OPENAI_API_KEY: "sk-secret",
  });
  assert.equal(env.PATH, "C:\\tools");
  assert.equal(env.APPDATA, "C:\\Users\\x\\AppData\\Roaming");
  assert.equal("NVIDIA_API_KEY" in env, false);
  assert.equal("SONAR_TOKEN" in env, false);
  assert.equal("OPENAI_API_KEY" in env, false);
});

test("buildTirionProfile fixes command, stdin prompt mode, cwd, and timeout", () => {
  const profile = buildTirionProfile({
    scratchDir: "some/scratch",
    timeoutMs: 12345,
    command: "tirion",
  });
  assert.equal(profile.id, "tirion-worker");
  assert.equal(profile.command, "tirion");
  assert.equal(profile.timeoutMs, 12345);
  assert.ok(profile.args.includes("--prompt"));
  assert.ok(profile.args.includes("-"));
  assert.ok(String(profile.cwd).endsWith("some\\scratch") || String(profile.cwd).endsWith("some/scratch"));
});

test("parseTirionResultJson reads completed results and tolerates non-JSON", () => {
  const ok = parseTirionResultJson(
    JSON.stringify({ outcome: { status: "completed" }, final_text: "ready", exit_code: 0, session_id: "sess_1" }),
  );
  assert.equal(ok.outcome, "completed");
  assert.equal(ok.finalText, "ready");
  assert.equal(ok.exitCode, 0);
  assert.deepEqual(parseTirionResultJson("not json"), {});
  assert.deepEqual(parseTirionResultJson(""), {});
});

// Offline CommandSubagentRunner runs against a local fake command (a node
// script): proves supervision/stdin/timeout handling without Tirion or any
// model call. The live Tirion child is exercised by `npm run tirion:smoke`.
function writeFakeWorker(dir) {
  const script = join(dir, "fake-worker.mjs");
  const lines = [
    'let input = "";',
    'process.stdin.setEncoding("utf8");',
    "for await (const chunk of process.stdin) input += chunk;",
    'if (input.includes("HANG")) { await new Promise((r) => setTimeout(r, 60000)); }',
    'if (input.includes("FAILME")) { process.stdout.write(JSON.stringify({ outcome: { status: "failed" }, error: "boom", exit_code: 3 })); process.exit(3); }',
    'process.stdout.write(JSON.stringify({ outcome: { status: "completed" }, final_text: "ready", exit_code: 0, session_id: "sess_fake" }));',
    "",
  ];
  writeFileSync(script, lines.join("\n"));
  return script;
}

test("runTirionTask supervises a fake local command end to end (offline)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-worker-"));
  const script = writeFakeWorker(dir);
  const ok = await runTirionTask({
    task: "hello worker",
    scratchDir: join(dir, "scratch-ok"),
    command: process.execPath,
    args: [script],
    timeoutMs: 15000,
  });
  assert.equal(ok.status, "succeeded");
  assert.equal(ok.tirionOutcome, "completed");
  assert.equal(ok.finalText, "ready");

  const failed = await runTirionTask({
    task: "FAILME please",
    scratchDir: join(dir, "scratch-fail"),
    command: process.execPath,
    args: [script],
    timeoutMs: 15000,
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.error, "boom");
});

test("runTirionTask times out a hung fake command instead of hanging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-worker-hang-"));
  const script = writeFakeWorker(dir);
  const hung = await runTirionTask({
    task: "HANG now",
    scratchDir: join(dir, "scratch-hang"),
    command: process.execPath,
    args: [script],
    timeoutMs: 500,
  });
  assert.equal(hung.status, "timed_out");
  assert.equal(hung.timedOut, true);
});

test("runTirionTask rejects an empty task before spawning anything", async () => {
  await assert.rejects(() => runTirionTask({ task: "  ", scratchDir: "/unused" }), /non-empty string/);
});
