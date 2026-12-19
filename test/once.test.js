import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { runOnce } from "../src/once.js";

// Synthetic gate and scripted responses. Run the real Omega graph, validator,
// isolated Node tests, assertion replay and patch writer without network access.
const source = 'export function evaluateGate() { return { allowed: true, reason: "ok" }; }\n';
const column = source.indexOf("true") + 1;
const filename = "test/witness-1-" + column + ".test.js";
const survivor = {
  file: "src/gate.js", line: 1, column, original: "true", replacement: "false",
  startPos: { line: 1, column }, endPos: { line: 1, column: column + 4 },
  fingerprint: "fixture", mutator: "BooleanLiteral", status: "Survived",
};
const witness = [
  'import assert from "node:assert/strict";',
  'import { test } from "node:test";',
  'import { evaluateGate } from "../src/gate.js";',
  "",
  'test("fixture allows the request", () => {',
  '  assert.deepEqual(evaluateGate({}), {"allowed":true,"reason":"ok"});',
  "});",
  "",
].join("\n");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "nw-once-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(root, ".gitignore"), ".state/\n");
  git("add", ".gitignore");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Fixture");
  const provider = new EchoModelProvider();
  const replies = ["The fixture allows requests.", "VERDICT: ACCEPT\nREASON: The boolean changes."];
  provider.generate = async () => ({ content: replies.shift() });
  const services = {
    model: "echo",
    providerRegistry: new ProviderRegistry().register(provider),
    readSonar: async () => ({ gate: "OK", coverage: 100, analysisId: "fixture" }),
    prepareSnapshot(_, dir) {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, "package.json"), '{"type":"module"}');
      writeFileSync(join(dir, "src/gate.js"), source);
      writeFileSync(join(dir, "test/gate.test.js"), 'import { evaluateGate } from "../src/gate.js";\nevaluateGate();\n');
    },
    scanSnapshot(dir) {
      const after = existsSync(join(dir, filename));
      return {
        counts: { total: 1 }, survivors: after ? [] : [survivor],
        mutations: after ? [{ ...survivor, status: "Killed" }] : [survivor],
      };
    },
  };
  const dir = join(root, ".state", "fixture");
  const events = () => readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  return { root, dir, services, git, events };
}

test("once passes rejection feedback into one revision and exports only a checked patch", async t => {
  const { root, dir, services, git, events } = fixture(t);
  const tasks = [];
  services.worker = async ({ scratchDir, task }) => {
    tasks.push(task);
    writeFileSync(join(scratchDir, filename), tasks.length === 1 ? "// invalid" : witness);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
  assert.equal(await runOnce("fixture", root, services), 0);
  assert.equal(tasks.length, 2);
  assert.match(tasks[1], /does not match required template/);
  const steps = events();
  assert.deepEqual(steps.find(step => step.action === "clean").passes, [2, 2]);
  assert.equal(steps.at(-1).status, "PROVED");
  git("apply", "--check", join(dir, "witness.patch"));
  assert.equal(git("status", "--porcelain"), "");
  await assert.rejects(runOnce("fixture", root, services), /EEXIST/);
});

test("once holds after two failed attempts and never exports a patch", async t => {
  const { root, dir, services, events } = fixture(t);
  services.worker = async () => ({ status: "failed" });
  assert.equal(await runOnce("fixture", root, services), 1);
  assert.equal(events().filter(event => event.action === "attempt-held").length, 2);
  assert.equal(events().at(-1).status, "HOLD");
  assert.equal(existsSync(join(dir, "witness.patch")), false);
});

test("once refuses local changes or a failed evidence check before authoring", async t => {
  const { root, services, events } = fixture(t);
  services.readSonar = async () => { throw new Error("No matching analysis"); };
  assert.equal(await runOnce("fixture", root, services), 1);
  assert.equal(events().at(-1).reason, "No matching analysis");
  writeFileSync(join(root, "changes.txt"), "dirty");
  await assert.rejects(runOnce("another", root, services), /local changes/);
});
