import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { authorWitness } from "../src/tirion/witness.js";

// Offline only: every case uses a fake worker, never a live Tirion call.

const FILENAME = "test/witness-mut1.test.js";
const INPUT = { status: "OK", expectedSha: "new456", actualSha: "old111" };
const EXPECTED = { allowed: false, reason: "stale-sha" };

function validText(title = "a stale gate result never authorizes review", input = INPUT, expected = EXPECTED) {
  return [
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    'import { evaluateGate } from "../src/gate.js";',
    "",
    `test(${JSON.stringify(title)}, () => {`,
    `  assert.deepEqual(evaluateGate(${JSON.stringify(input)}), ${JSON.stringify(expected)});`,
    "});",
    "",
  ].join("\n");
}

const EVIDENCE = {
  sha: "abc123",
  sonar: "sonar condition-report fixture",
  survivor: {
    file: "src/gate.js",
    mutator: "ConditionalExpression",
    original: "actual !== expected",
    replacement: "actual === expected",
  },
  source: "export function evaluateGate({ status, expectedSha, actualSha } = {}) { /* gate */ }",
  tests: "// baseline gate tests fixture",
};

const dirs = [];
function freshDir() {
  const dir = mkdtempSync(join(tmpdir(), "nw-witness-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writingWorker(text, captured = {}) {
  return async ({ task, scratchDir, timeoutMs }) => {
    captured.task = task;
    captured.scratchDir = scratchDir;
    captured.timeoutMs = timeoutMs;
    mkdirSync(join(scratchDir, "test"), { recursive: true });
    writeFileSync(join(scratchDir, FILENAME), text);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
}

function argsFor(dir, worker, extra = {}) {
  return {
    dir,
    evidence: EVIDENCE,
    claim: "the gate authorizes only the exact commit",
    verdictText: "HOLD: one survivor remains",
    filename: FILENAME,
    feedback: "previous attempt used shell",
    worker,
    ...extra,
  };
}

test("authorWitness returns a valid generated test and sends the fixed task to the worker", async () => {
  const dir = freshDir();
  const captured = {};
  const text = validText();

  const result = await authorWitness(argsFor(dir, writingWorker(text, captured)));

  assert.equal(result, text);
  assert.equal(captured.scratchDir, dir);
  assert.equal(captured.timeoutMs, 180000);
  assert.ok(captured.task.includes(FILENAME));
  assert.ok(captured.task.includes("Do not use shell"));
  assert.ok(captured.task.includes("abc123"));
  assert.ok(captured.task.includes("actual === expected"));
  assert.ok(captured.task.includes(EVIDENCE.source));
  assert.ok(captured.task.includes(EVIDENCE.tests));
  assert.ok(captured.task.includes("the gate authorizes only the exact commit"));
  assert.ok(captured.task.includes("HOLD: one survivor remains"));
  assert.ok(captured.task.includes("previous attempt used shell"));
  assert.ok(captured.task.includes('import { test } from "node:test";'));
  assert.ok(captured.task.includes('import assert from "node:assert/strict";'));
  assert.ok(captured.task.includes('import { evaluateGate } from "../src/gate.js";'));
  assert.ok(captured.task.includes("assert.deepEqual(evaluateGate(<INPUT_JSON_LITERAL>), <EXPECTED_JSON_LITERAL>);"));
  assert.ok(!captured.task.includes(JSON.stringify(INPUT)), "task must not carry a survivor-tied example");
});

test("authorWitness accepts another descriptive title and JSON pair", async () => {
  const dir = freshDir();
  const text = validText(
    "missing SHAs are rejected",
    { status: "OK", actualSha: "abc123" },
    { allowed: false, reason: "missing-sha" },
  );
  assert.equal(await authorWitness(argsFor(dir, writingWorker(text))), text);

  const spaced = validText().replace(
    JSON.stringify(INPUT),
    '{ "status": "OK", "expectedSha": "new456", "actualSha": "old111" }',
  );
  assert.equal(await authorWitness(argsFor(freshDir(), writingWorker(spaced))), spaced);

  const noFinalNewline = validText().slice(0, -1);
  assert.equal(await authorWitness(argsFor(freshDir(), writingWorker(noFinalNewline))), noFinalNewline);
});

test("authorWitness fails safely when the worker fails or throws", async () => {
  await assert.rejects(() => authorWitness(argsFor(freshDir(), async () => undefined)), /worker failed/);
  const failed = async () => ({ status: "failed", stderr: "secret worker output" });
  await assert.rejects(() => authorWitness(argsFor(freshDir(), failed)), (error) => {
    assert.equal(error.message, "authorWitness: worker failed");
    assert.ok(!error.message.includes("secret"));
    return true;
  });

  const timedOut = async () => ({ status: "timed_out", timedOut: true });
  await assert.rejects(() => authorWitness(argsFor(freshDir(), timedOut)), /worker failed/);

  const throwing = async () => {
    throw new Error("secret thrown detail");
  };
  await assert.rejects(() => authorWitness(argsFor(freshDir(), throwing)), (error) => {
    assert.equal(error.message, "authorWitness: worker failed");
    assert.ok(!error.message.includes("secret"));
    return true;
  });
});

test("Tirion may initialize empty workspace directories but cannot hide extra files", async () => {
  const dir = freshDir();
  mkdirSync(join(dir, ".agents"));
  mkdirSync(join(dir, ".tirion"));
  const worker = writingWorker(validText().replaceAll("\n", "\r\n"));
  assert.equal(await authorWitness(argsFor(dir, worker)), validText());
  writeFileSync(join(dir, ".agents", "extra.txt"), "unexpected");
  await assert.rejects(() => authorWitness(argsFor(dir, worker)), /unexpected worker output/);
});

test("authorWitness rejects any output other than the one requested file", async () => {
  const extraAtRoot = async ({ scratchDir }) => {
    await writingWorker(validText())({ scratchDir });
    writeFileSync(join(scratchDir, "extra.txt"), "nope");
    return { status: "succeeded" };
  };
  await assert.rejects(() => authorWitness(argsFor(freshDir(), extraAtRoot)), /unexpected worker output/);

  const extraInTest = async ({ scratchDir }) => {
    await writingWorker(validText())({ scratchDir });
    writeFileSync(join(scratchDir, "test", "extra.test.js"), "nope");
    return { status: "succeeded" };
  };
  await assert.rejects(() => authorWitness(argsFor(freshDir(), extraInTest)), /unexpected worker output/);

  const missing = async () => ({ status: "succeeded" });
  await assert.rejects(() => authorWitness(argsFor(freshDir(), missing)), /unexpected worker output/);
});

test("authorWitness rejects generated tests that break the strict template", async () => {
  const valid = validText();
  const cases = {
    "extra import": valid.replace(
      'import { test } from "node:test";',
      'import { test } from "node:test";\nimport fs from "node:fs";',
    ),
    "wrong import path": valid.replace("../src/gate.js", "../src/other.js"),
    "single-quoted JSON": valid.replace(JSON.stringify(INPUT), "{'status':'OK'}"),
    "unknown input key": validText("t", { ...INPUT, extra: 1 }, EXPECTED),
    "unknown expected key": validText("t", INPUT, { ...EXPECTED, extra: 1 }),
    "invalid reason": validText("t", INPUT, { allowed: false, reason: "bogus" }),
    "non-boolean allowed": validText("t", INPUT, { allowed: "false", reason: "stale-sha" }),
    "second test": `${valid}\ntest("another", () => {});\n`,
    "executable code": valid.replace(
      "  assert.deepEqual",
      "  process.exit(0);\n  assert.deepEqual",
    ),
    "comment": valid.replace("test(", "// comment\ntest("),
  };

  for (const [name, text] of Object.entries(cases)) {
    await assert.rejects(
      () => authorWitness(argsFor(freshDir(), writingWorker(text))),
      /does not match required template/,
      name,
    );
  }
});

test("authorWitness refuses oversized generated tests", async () => {
  const tooManyLines = `${validText()}${"// pad\n".repeat(80)}`;
  await assert.rejects(
    () => authorWitness(argsFor(freshDir(), writingWorker(tooManyLines))),
    /too large/,
  );

  const tooManyBytes = `${validText()}//${"x".repeat(5000)}\n`;
  await assert.rejects(
    () => authorWitness(argsFor(freshDir(), writingWorker(tooManyBytes))),
    /too large/,
  );
});

test("authorWitness validates arguments before calling the worker", async () => {
  let calls = 0;
  const worker = async () => {
    calls += 1;
    return { status: "succeeded" };
  };

  await assert.rejects(
    () => authorWitness(argsFor(freshDir(), worker, { filename: "../evil.test.js" })),
    /invalid filename/,
  );
  await assert.rejects(
    () => authorWitness(argsFor(freshDir(), worker, { filename: "test/other.test.js" })),
    /invalid filename/,
  );
  await assert.rejects(
    () => authorWitness(argsFor(freshDir(), worker, { evidence: { ...EVIDENCE, source: "" } })),
    /invalid evidence/,
  );
  await assert.rejects(
    () => authorWitness(argsFor(freshDir(), worker, { evidence: { ...EVIDENCE, tests: undefined } })),
    /invalid evidence/,
  );
  assert.equal(calls, 0);
});

test("authorWitness classifies outcomes explicitly for receipt handling", async () => {
  const classificationOf = async (worker) => {
    try {
      await authorWitness(argsFor(freshDir(), worker));
      return "no-throw";
    } catch (error) {
      return error.classification;
    }
  };
  // Confirmed failures: may proceed to a revision attempt.
  assert.equal(await classificationOf(async () => ({ status: "failed" })), "confirmed-worker-failure");
  assert.equal(await classificationOf(writingWorker("// invalid")), "validation");
  // Uncertain outcomes: must HOLD without another invocation.
  assert.equal(await classificationOf(async () => ({ status: "timed_out", timedOut: true })), "uncertain");
  assert.equal(await classificationOf(async () => ({ status: "succeeded", cancelled: true })), "uncertain");
  assert.equal(await classificationOf(async () => { throw new Error("spawn exploded"); }), "uncertain");
  assert.equal(await classificationOf(async () => null), "uncertain");
});
