// Child-process fixture for test/resume.test.js (Milestone D.3).
// Not a test file: node --test discovery only runs *.test.js (plus any JS
// under test/, hence the no-argument guard below).
//
// Usage: node once-child.mjs interrupt <repoRoot> <runId> <progressPath>
// Runs the real runOnce() with scripted echo providers and fake services;
// during the after-mutation scan (verification, after the witness receipt
// is persisted) the child terminates itself with SIGKILL, simulating an
// abrupt crash that no catch/finally can intercept.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { runOnce } from "../../src/once.js";
import { parseMutationReport } from "../../src/mutation/parse.js";

const [mode, root, runId, progressPath, sourceSha, runnerRevision, fingerprint] = process.argv.slice(2);
if (mode === undefined) process.exit(0);

const SOURCE = 'export function evaluateGate() { return { allowed: true, reason: "ok" }; }\n';
const COLUMN = SOURCE.indexOf("true") + 1;
const FILENAME = `test/witness-1-${COLUMN}.test.js`;
const SURVIVOR = {
  id: "0",
  mutatorName: "BooleanLiteral",
  replacement: "false",
  status: "Survived",
  location: { start: { line: 1, column: COLUMN }, end: { line: 1, column: COLUMN + 4 } },
};
const WITNESS = [
  'import assert from "node:assert/strict";',
  'import { test } from "node:test";',
  'import { evaluateGate } from "../src/gate.js";',
  "",
  'test("fixture allows the request", () => {',
  '  assert.deepEqual(evaluateGate({}), {"allowed":true,"reason":"ok"});',
  "});",
  "",
].join("\n");
const SCOUT_TEXT = "BEHAVIOR: fixture allows requests";
const ACCEPT_TEXT = "VERDICT: ACCEPT\nREASON: The boolean changes.";

function mark(line) {
  writeFileSync(progressPath, `${line}\n`, { flag: "a" });
}

const scriptByAgent = {
  scout: [{ text: SCOUT_TEXT }],
  examiner: [{ text: ACCEPT_TEXT }],
};
const provider = new EchoModelProvider();
provider.generate = async (request) => {
  const agentId = request?.agent?.id;
  mark(`provider:${agentId}`);
  if (mode === "interrupt-before-scout-targeted" && agentId === "scout") {
    // Abrupt crash during the first Scout call: only the genuine input
    // checkpoint has been persisted, before any Scout output exists.
    process.kill(process.pid, "SIGKILL");
  }
  const item = (scriptByAgent[agentId] ?? []).shift();
  if (!item) throw new Error(`unexpected provider call for agent ${JSON.stringify(agentId)}`);
  return { content: item.text };
};

const services = {
  model: "echo",
  providerRegistry: new ProviderRegistry().register(provider),
  readSonar: async () => ({ gate: "OK", coverage: 100, analysisId: "fixture" }),
  prepareSnapshot(_root, dir) {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "src/gate.js"), SOURCE);
    writeFileSync(join(dir, "test", "gate.test.js"), 'import { evaluateGate } from "../src/gate.js";\nevaluateGate();\n');
  },
  scanSnapshot(dir, destination) {
    const after = existsSync(join(dir, FILENAME));
    const raw = {
      files: {
        "src/gate.js": {
          language: "javascript",
          source: SOURCE,
          mutants: [{ ...SURVIVOR, status: after ? "Killed" : "Survived" }],
        },
      },
    };
    writeFileSync(destination, JSON.stringify(raw));
    if (String(destination).includes("after-")) {
      mark("scan-after-killing");
      process.kill(process.pid, "SIGKILL");
    }
    return parseMutationReport(raw);
  },
  worker: async ({ scratchDir }) => {
    mark("author-invoked");
    writeFileSync(join(scratchDir, FILENAME), WITNESS);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  },
};

if (mode === "interrupt") {
  await runOnce(runId, root, services);
} else if (mode === "interrupt-targeted") {
  // E1.1: same crash point, but the child runs under a targetWork
  // contract (pins + fingerprint passed by the parent test).
  await runOnce(runId, root, { ...services, targetWork: { fingerprint, sourceSha, runnerRevision } });
} else if (mode === "interrupt-before-scout-targeted") {
  await runOnce(runId, root, { ...services, targetWork: { fingerprint, sourceSha, runnerRevision } });
} else {
  throw new Error(`unknown mode ${JSON.stringify(mode)}`);
}
