import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  ReceiptError,
  loadAuthoringState,
  obtainPersistedWitness,
  persistCompletedWitness,
  persistExecutionIntent,
  persistFailedAttempt,
  receiptFilePath,
  witnessFilePath,
} from "../src/omega/receipts.js";

// Offline only: authors are in-memory fakes, never a live Tirion/model call.

const NOW = "2026-12-19T00:00:00.000Z";
const TEST_TEXT = 'test("x", () => {});\n';
const dirs = [];

function stateDir() {
  const dir = mkdtempSync(join(tmpdir(), "nw-receipts-"));
  dirs.push(dir);
  return dir;
}

function identity(overrides = {}) {
  return {
    runId: "run-1",
    sha: "abc123",
    fingerprint: 'src/gate.js:17:23:17:28:BooleanLiteral:"true"',
    attempt: 1,
    filename: "test/witness-17-23.test.js",
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("successful persistence: intent, then completed content + receipt under .state/<runId>/", () => {
  const dir = stateDir();
  const id = identity();
  assert.equal(loadAuthoringState(dir, id).kind, "none");

  const intent = persistExecutionIntent(dir, { ...id, now: () => NOW });
  assert.equal(intent.status, "intent");
  assert.equal(intent.startedAt, NOW);
  assert.equal(loadAuthoringState(dir, id).kind, "intent");

  const done = persistCompletedWitness(dir, { ...id, test: TEST_TEXT, now: () => NOW });
  assert.equal(done.status, "completed");
  assert.match(done.witnessSha256, /^[0-9a-f]{64}$/);
  assert.equal(done.witnessBytes, Buffer.byteLength(TEST_TEXT, "utf8"));

  const loaded = loadAuthoringState(dir, id);
  assert.equal(loaded.kind, "completed");
  assert.equal(loaded.test, TEST_TEXT);

  assert.equal(existsSync(receiptFilePath(dir, id.runId, 1)), true);
  assert.equal(readFileSync(witnessFilePath(dir, id.runId, 1), "utf8"), TEST_TEXT);
  // Atomic writes leave no temp files behind.
  const leftovers = readdirSync(join(dir, id.runId)).filter((name) => name.includes(".tmp-"));
  assert.deepEqual(leftovers, []);
});

test("reusing a completed result never invokes the author again", async () => {
  const dir = stateDir();
  const id = identity();
  let calls = 0;
  const events = [];
  const author = async () => { calls += 1; return TEST_TEXT; };
  const opts = () => ({
    stateDir: dir, ...id, author,
    onAuthoringStarted: () => events.push("started"),
    onAuthoringCompleted: () => events.push("completed"),
    onAuthoringReused: () => events.push("reused"),
  });

  const first = await obtainPersistedWitness(opts());
  assert.equal(first.status, "completed");
  assert.equal(first.reused, false);
  assert.equal(calls, 1);

  const second = await obtainPersistedWitness(opts());
  assert.equal(second.status, "completed");
  assert.equal(second.reused, true);
  assert.equal(second.test, TEST_TEXT);
  assert.equal(calls, 1);
  assert.deepEqual(events, ["started", "completed", "reused"]);
});

test("recovery after a simulated interruption between persistence and verification", async () => {
  const dir = stateDir();
  const id = identity();
  let calls = 0;
  const author = async () => { calls += 1; return TEST_TEXT; };

  // First process: author + persist completes, then the process "crashes"
  // before replay/clean/Stryker verification consumes the result.
  const crashed = await obtainPersistedWitness({ stateDir: dir, ...id, author });
  assert.equal(crashed.status, "completed");
  assert.equal(calls, 1);

  // Restarted process: same identity, fresh author closure. The persisted
  // witness is recovered and the worker invocation count stays at one.
  const recovered = await obtainPersistedWitness({ stateDir: dir, ...id, author });
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.reused, true);
  assert.equal(recovered.test, TEST_TEXT);
  assert.equal(calls, 1);
});

test("interrupted authoring (intent only) HOLDs instead of blindly repeating the invocation", async () => {
  const dir = stateDir();
  const id = identity();
  persistExecutionIntent(dir, { ...id, now: () => NOW });
  let calls = 0;
  const result = await obtainPersistedWitness({
    stateDir: dir, ...id,
    author: async () => { calls += 1; return TEST_TEXT; },
  });
  assert.equal(result.status, "hold");
  assert.match(result.reason, /interrupted/);
  assert.equal(calls, 0);
});

test("corrupt receipts are rejected and HOLD without invoking the author", async () => {
  const dir = stateDir();
  const id = identity();
  persistCompletedWitness(dir, { ...id, test: TEST_TEXT, now: () => NOW });
  writeFileSync(receiptFilePath(dir, id.runId, 1), "{ not json");

  assert.throws(
    () => loadAuthoringState(dir, id),
    (error) => error instanceof ReceiptError && error.code === "corrupt",
  );
  let calls = 0;
  const result = await obtainPersistedWitness({ stateDir: dir, ...id, author: async () => { calls += 1; return TEST_TEXT; } });
  assert.equal(result.status, "hold");
  assert.equal(calls, 0);
});

test("tampered persisted content fails the receipt hash check and HOLDs", async () => {
  const dir = stateDir();
  const id = identity();
  persistCompletedWitness(dir, { ...id, test: TEST_TEXT, now: () => NOW });
  writeFileSync(witnessFilePath(dir, id.runId, 1), "tampered\n");

  assert.throws(() => loadAuthoringState(dir, id), /does not match its receipt hash/);
  const result = await obtainPersistedWitness({ stateDir: dir, ...id, author: async () => TEST_TEXT });
  assert.equal(result.status, "hold");
});

test("mismatched source SHA or mutation fingerprint is rejected", async () => {
  const dir = stateDir();
  const id = identity();
  persistCompletedWitness(dir, { ...id, test: TEST_TEXT, now: () => NOW });

  for (const wrong of [identity({ sha: "different-sha" }), identity({ fingerprint: "other:fingerprint" }), identity({ filename: "test/witness-1-1.test.js" })]) {
    assert.throws(
      () => loadAuthoringState(dir, wrong),
      (error) => error instanceof ReceiptError && error.code === "mismatch",
    );
    const result = await obtainPersistedWitness({ stateDir: dir, ...wrong, author: async () => TEST_TEXT });
    assert.equal(result.status, "hold");
  }
});

test("a confirmed failed attempt is distinguished from an interrupted one and the next attempt retries", async () => {
  const dir = stateDir();
  let calls = 0;
  const failingAuthor = async () => {
    calls += 1;
    const error = new Error("generated test does not match required template");
    error.classification = "validation";
    throw error;
  };

  const failed = await obtainPersistedWitness({ stateDir: dir, ...identity(), author: failingAuthor, now: () => NOW });
  assert.equal(failed.status, "failed");
  assert.match(failed.reason, /does not match required template/);
  assert.equal(loadAuthoringState(dir, identity()).kind, "failed");
  assert.equal(loadAuthoringState(dir, identity()).receipt.failureReason, "generated test does not match required template");

  // Same attempt again (e.g. after restart): previously failed, no new invocation.
  const again = await obtainPersistedWitness({ stateDir: dir, ...identity(), author: failingAuthor, now: () => NOW });
  assert.equal(again.status, "failed");
  assert.equal(again.previouslyFailed, true);
  assert.equal(calls, 1);

  // Next attempt (the existing two-attempt revision behavior) invokes again.
  const second = await obtainPersistedWitness({
    stateDir: dir, ...identity({ attempt: 2 }),
    author: async () => { calls += 1; return TEST_TEXT; },
    now: () => NOW,
  });
  assert.equal(second.status, "completed");
  assert.equal(calls, 2);
});

test("a failed receipt never downgrades an already completed receipt", () => {
  const dir = stateDir();
  const id = identity();
  persistCompletedWitness(dir, { ...id, test: TEST_TEXT, now: () => NOW });
  const after = persistFailedAttempt(dir, { ...id, reason: "late failure", now: () => NOW });
  assert.equal(after.status, "completed");
  assert.equal(loadAuthoringState(dir, id).kind, "completed");
});

test("unsafe run ids and invalid attempts are rejected", () => {
  const dir = stateDir();
  assert.throws(() => loadAuthoringState(dir, identity({ runId: "../escape" })), /Unsafe or invalid run id/);
  assert.throws(() => persistExecutionIntent(dir, { ...identity(), attempt: 0 }), /Invalid attempt/);
  assert.throws(() => persistCompletedWitness(dir, { ...identity(), test: "  " }), /empty witness/);
});

test("existing invalid receipts (null/array/primitive) HOLD without invoking the author", async () => {
  for (const content of ["null", "[]", '\"text\"', "42", "{ malformed"]) {
    const dir = stateDir();
    const id = identity();
    const file = receiptFilePath(dir, id.runId, 1);
    mkdirSync(join(dir, id.runId), { recursive: true });
    writeFileSync(file, content);
    assert.throws(() => loadAuthoringState(dir, id), (error) => error instanceof ReceiptError && error.code === "corrupt");
    let calls = 0;
    const result = await obtainPersistedWitness({ stateDir: dir, ...id, author: async () => { calls += 1; return TEST_TEXT; } });
    assert.equal(result.status, "hold", `content=${content}`);
    assert.equal(calls, 0);
    assert.equal(readFileSync(file, "utf8"), content, "existing evidence is preserved");
  }
});

test("orphaned witness content without a receipt HOLDs and is preserved", async () => {
  const dir = stateDir();
  const id = identity();
  const contentFile = witnessFilePath(dir, id.runId, 1);
  mkdirSync(join(dir, id.runId), { recursive: true });
  writeFileSync(contentFile, "orphaned test content\n");

  assert.throws(() => loadAuthoringState(dir, id), /Orphaned persisted witness content/);
  let calls = 0;
  const result = await obtainPersistedWitness({ stateDir: dir, ...id, author: async () => { calls += 1; return TEST_TEXT; } });
  assert.equal(result.status, "hold");
  assert.match(result.reason, /Orphaned/);
  assert.equal(calls, 0);
  assert.equal(readFileSync(contentFile, "utf8"), "orphaned test content\n");
  assert.equal(existsSync(receiptFilePath(dir, id.runId, 1)), false, "no receipt was fabricated over the orphan");
});

function classifiedError(message, classification) {
  const error = new Error(message);
  error.classification = classification;
  return error;
}

test("uncertain author outcomes (unexpected exception, timeout, cancellation) HOLD and keep the intent", async () => {
  const cases = [
    async () => { throw new Error("unexpected boom"); },
    async () => { throw classifiedError("worker timed out", "uncertain"); },
    async () => { throw classifiedError("worker cancelled", "uncertain"); },
  ];
  for (const authorImpl of cases) {
    const dir = stateDir();
    const id = identity();
    let calls = 0;
    const author = async () => { calls += 1; return authorImpl(); };
    const first = await obtainPersistedWitness({ stateDir: dir, ...id, author });
    assert.equal(first.status, "hold");
    assert.match(first.reason, /uncertain/);
    assert.equal(calls, 1);
    assert.equal(loadAuthoringState(dir, id).kind, "intent", "intent remains for reconciliation");
    const second = await obtainPersistedWitness({ stateDir: dir, ...id, author });
    assert.equal(second.status, "hold");
    assert.equal(calls, 1, "uncertain attempt is never blindly repeated");
  }
});

test("explicitly confirmed worker failure persists a sanitized failed receipt and may revise", async () => {
  const dir = stateDir();
  const id = identity();
  const result = await obtainPersistedWitness({
    stateDir: dir, ...id,
    author: async () => { throw classifiedError("worker failed token=nvapi-abcdefghij", "confirmed-worker-failure"); },
  });
  assert.equal(result.status, "failed");
  const receiptText = readFileSync(receiptFilePath(dir, id.runId, 1), "utf8");
  assert.ok(!receiptText.includes("nvapi-"), "secrets are never persisted in failure reasons");
  assert.match(JSON.parse(receiptText).failureReason, /token=\*\*\*/);
});

test("failure to persist a failed receipt HOLDs instead of proceeding to revision", async () => {
  const dir = stateDir();
  const id = identity();
  const runDir = join(dir, id.runId);
  let calls = 0;
  const result = await obtainPersistedWitness({
    stateDir: dir, ...id,
    author: async () => {
      calls += 1;
      // Sabotage durable storage after the intent write: replace the run
      // directory with a plain file so the failed receipt cannot persist.
      rmSync(runDir, { recursive: true, force: true });
      writeFileSync(runDir, "blocked");
      throw classifiedError("generated test does not match required template", "validation");
    },
  });
  assert.equal(result.status, "hold");
  assert.match(result.reason, /failed receipt could not be persisted/);
  assert.equal(calls, 1);
});
