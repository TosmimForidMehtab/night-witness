import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  childRunIdFor,
  OUTCOME_REASON_DESCRIPTIONS,
  claimNextWork,
  completeWork,
  createShiftQueue,
  loadShiftQueue,
  reconcileInProgress,
  workIdentityFor,
} from "../src/shift/queue.js";
import { acquireRunLock } from "../src/omega/run-lock.js";
import { saveCheckpoint } from "../src/omega/checkpoints.js";

// Offline queue tests: synthetic parsed survivors in temp directories only.

const SHA = "a".repeat(40);
const RUNNER = "b".repeat(40);

function survivor(overrides = {}) {
  return {
    id: "0",
    file: "src/gate.js",
    line: 1,
    column: 10,
    mutator: "BooleanLiteral",
    status: "Survived",
    original: "true",
    replacement: "false",
    startPos: { line: 1, column: 10 },
    endPos: { line: 1, column: 14 },
    fingerprint: 'src/gate.js:1:10:1:14:BooleanLiteral:"false"',
    ...overrides,
  };
}

function setup(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "nw-shift-queue-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 }));
  let tick = 0;
  const now = () => `2026-01-01T00:00:${String(tick++).padStart(2, "0")}.000Z`;
  const base = { stateDir, shiftId: "night-1", sourceSha: SHA, runnerRevision: RUNNER, now };
  const queuePath = join(stateDir, "shifts", "night-1", "queue.json");
  return { stateDir, base, now, queuePath };
}

const CONDITIONAL = survivor({
  mutator: "ConditionalExpression", column: 30, line: 2, original: "conditio",
  startPos: { line: 2, column: 30 }, endPos: { line: 2, column: 38 },
  fingerprint: 'src/gate.js:2:30:2:38:ConditionalExpression:"x"',
});
const EQUALITY = survivor({
  mutator: "EqualityOperator", column: 5, line: 1, original: "==",
  startPos: { line: 1, column: 5 }, endPos: { line: 1, column: 7 },
  fingerprint: 'src/gate.js:1:5:1:7:EqualityOperator:"y"',
});
const BOOLEAN = survivor();

test("queue creation ranks deterministically and reopens without resetting", (t) => {
  const { base } = setup(t);
  const created = createShiftQueue({ ...base, survivors: [BOOLEAN, CONDITIONAL, EQUALITY] });
  assert.equal(created.created, true);
  assert.deepEqual(
    created.queue.items.map((i) => i.mutator),
    ["ConditionalExpression", "EqualityOperator", "BooleanLiteral"],
    "existing ranking: weight desc, then file/line/column",
  );
  assert.ok(created.queue.items.every((i) => i.status === "pending" && i.childRunId === null && i.attempts === 0));
  assert.equal(created.queue.items[0].workId, workIdentityFor(SHA, CONDITIONAL.fingerprint));

  const reopened = createShiftQueue({ ...base, survivors: [BOOLEAN] });
  assert.equal(reopened.created, false);
  assert.equal(reopened.queue.items.length, 3, "reopening preserves progress and never resets or replaces items");
});

test("duplicate fingerprints dedupe and identity ignores numeric Stryker ids", (t) => {
  const { base } = setup(t);
  const first = survivor({ id: "7" });
  const sameAgain = survivor({ id: "99" });
  const { queue } = createShiftQueue({ ...base, survivors: [first, sameAgain] });
  assert.equal(queue.items.length, 1);
  // Same fingerprint from a later scan with a different numeric id is the same work.
  assert.equal(workIdentityFor(SHA, first.fingerprint), workIdentityFor(SHA, sameAgain.fingerprint));
  assert.equal(
    childRunIdFor("night-1", workIdentityFor(SHA, first.fingerprint)),
    childRunIdFor("night-1", workIdentityFor(SHA, sameAgain.fingerprint)),
  );
});

test("only eligible allowlisted survivors enter the queue", (t) => {
  const { base } = setup(t);
  const { queue } = createShiftQueue({
    ...base,
    survivors: [
      survivor({ file: "src/other.js", fingerprint: 'src/other.js:1:10:1:14:BooleanLiteral:"false"' }),
      survivor({ status: "Killed", column: 11, fingerprint: 'src/gate.js:1:11:1:15:BooleanLiteral:"false"' }),
      survivor({ status: "NoCoverage", column: 12, fingerprint: 'src/gate.js:1:12:1:16:BooleanLiteral:"false"' }),
      survivor({ fingerprint: "" }),
      BOOLEAN,
    ],
  });
  assert.deepEqual(queue.items.map((i) => i.fingerprint), [BOOLEAN.fingerprint]);
});

test("claim persists before start; a second claim is recovery-required, never a duplicate", (t) => {
  const { base, stateDir } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN, CONDITIONAL] });
  const first = claimNextWork(base);
  assert.equal(first.outcome, "claimed");
  assert.equal(first.item.status, "in_progress");
  assert.equal(first.item.attempts, 1);
  assert.ok(first.item.childRunId);

  // Simulated restart: fresh reads see the persisted claim.
  const loaded = loadShiftQueue(base);
  const claimedItem = loaded.items.find((i) => i.status === "in_progress");
  assert.equal(claimedItem.childRunId, first.item.childRunId);
  assert.equal(claimedItem.attempts, 1);

  const second = claimNextWork(base);
  assert.equal(second.outcome, "recovery-required");
  assert.equal(second.childRunId, first.item.childRunId, "same stable child run, never a blind new one");
  assert.equal(second.phase, "no-child", "claimed but child has not started");
  assert.equal(loadShiftQueue(base).items.find((i) => i.status === "in_progress").attempts, 1, "no duplicate claim recorded");
  assert.ok(stateDir);
});

test("reconciliation validates recovery evidence: no-child, incomplete, corrupt, resumable, finished", (t) => {
  const { base, stateDir } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN] });
  const claim = claimNextWork(base);
  const childDir = join(stateDir, claim.childRunId);
  const writeValidChild = (phase) => {
    mkdirSync(childDir, { recursive: true });
    const evidence = { sha: SHA, survivor: { fingerprint: claim.item.fingerprint } };
    writeFileSync(join(childDir, "recovery.json"), `${JSON.stringify({
      version: 1, runId: claim.childRunId, sha: SHA, runnerRevision: RUNNER,
      fingerprint: claim.item.fingerprint, baselinePasses: 1,
    })}\n`);
    writeFileSync(join(childDir, "evidence.json"), `${JSON.stringify(evidence)}\n`);
    writeFileSync(join(childDir, "events.jsonl"), `${JSON.stringify({ action: "baseline", passes: 1 })}\n`);
    const finished = phase === "finished";
    const order = ["input", "scout", "examiner", "generate", "final"];
    const completed = finished ? order : order.slice(0, 3);
    const decisionText = JSON.stringify({ status: "PROVED", reason: "ok" });
    const nodes = {
      input: {},
      scout: { content: "claim text" },
      examiner: { content: "VERDICT: ACCEPT\nREASON: ok" },
    };
    const steps = [
      { nodeId: "input", status: "succeeded" },
      { nodeId: "scout", status: "succeeded", content: "claim text" },
      { nodeId: "examiner", status: "succeeded", content: "VERDICT: ACCEPT\nREASON: ok" },
    ];
    if (finished) {
      nodes.generate = { content: decisionText };
      nodes.final = { content: decisionText };
      steps.push({ nodeId: "generate", status: "succeeded", content: decisionText });
      steps.push({ nodeId: "final", status: "succeeded", content: decisionText });
    }
    saveCheckpoint(stateDir, claim.childRunId, {
      workflowRunId: "wf-1", originalWorkflowRunId: "wf-1",
      nightWitnessRunId: claim.childRunId,
      checkpoint: {
        id: "ckpt-1", phase: finished ? "finished" : "after_superstep", completedNodeIds: completed,
        scheduledNodeIds: completed, nextNodeIds: finished ? [] : ["generate"],
        superstep: finished ? 4 : 2,
        state: { input: { evidence: JSON.stringify(evidence) }, nodes, steps },
      },
    });
  };

  let view = reconcileInProgress(base);
  assert.equal(view.inProgress.length, 1);
  assert.equal(view.inProgress[0].phase, "no-child");
  assert.equal(view.inProgress[0].childStarted, false);

  mkdirSync(childDir, { recursive: true });
  writeFileSync(join(childDir, "events.jsonl"), "{}\n");
  view = reconcileInProgress(base);
  assert.equal(view.inProgress[0].phase, "incomplete", "started but required recovery files are missing");
  assert.equal(view.inProgress[0].recoveryAvailable, false);

  // An empty recovery.json is present-but-invalid evidence, never resumable.
  writeFileSync(join(childDir, "recovery.json"), "{}\n");
  view = reconcileInProgress(base);
  assert.equal(view.inProgress[0].phase, "corrupt");
  assert.equal(view.inProgress[0].recoveryAvailable, false);

  writeValidChild("working");
  view = reconcileInProgress(base);
  assert.equal(view.inProgress[0].phase, "resumable");
  assert.equal(view.inProgress[0].recoveryAvailable, true);
  assert.equal(view.inProgress[0].childRunId, claim.childRunId, "child identity stable across reconciliation");
  const again = claimNextWork(base);
  assert.equal(again.outcome, "recovery-required");
  assert.equal(again.phase, "resumable");
  assert.equal(again.childRunId, claim.childRunId);

  writeValidChild("finished");
  view = reconcileInProgress(base);
  assert.equal(view.inProgress[0].phase, "finished");
  assert.equal(view.inProgress[0].finished, true);

  // Mismatched recovery binding is corrupt, never permission to rerun fresh.
  writeValidChild("working");
  writeFileSync(join(childDir, "recovery.json"), `${JSON.stringify({
    version: 1, runId: claim.childRunId, sha: SHA, runnerRevision: RUNNER,
    fingerprint: "src/gate.js:9:9:9:10:BooleanLiteral:\"false\"", baselinePasses: 1,
  })}\n`);
  view = reconcileInProgress(base);
  assert.equal(view.inProgress[0].phase, "corrupt", "fingerprint mismatch in recovery evidence");
  assert.equal(view.inProgress[0].recoveryAvailable, false);
});

test("proved and held items are never selected again; exhaustion is explicit no-work", (t) => {
  const { base } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN, CONDITIONAL] });

  const first = claimNextWork(base);
  assert.equal(first.item.mutator, "ConditionalExpression");
  const proved = completeWork({ ...base, childRunId: first.childRunId, outcome: "proved", reason: "killed" });
  assert.equal(proved.status, "proved");
  assert.equal(proved.outcome.reasonCode, "mutation_killed");
  assert.equal(proved.outcome.reason, OUTCOME_REASON_DESCRIPTIONS.mutation_killed);

  const second = claimNextWork(base);
  assert.equal(second.outcome, "claimed");
  assert.notEqual(second.item.workId, first.item.workId, "next distinct survivor selected");
  assert.notEqual(second.childRunId, first.childRunId);
  completeWork({ ...base, workId: second.item.workId, outcome: "held", reason: "examiner hold" });

  const done = claimNextWork(base);
  assert.equal(done.outcome, "no-work");
  assert.equal(done.reason, "exhausted");
  assert.deepEqual(done.counts, { total: 2, pending: 0, inProgress: 0, proved: 1, held: 1 });
  assert.equal(claimNextWork(base).outcome, "no-work", "finalized items never re-enter");
});

test("empty survivor list yields an explicit empty no-work result", (t) => {
  const { base } = setup(t);
  const { queue } = createShiftQueue({ ...base, survivors: [] });
  assert.equal(queue.items.length, 0);
  const claim = claimNextWork(base);
  assert.equal(claim.outcome, "no-work");
  assert.equal(claim.reason, "empty");
});

test("unsafe shift ids are rejected everywhere", (t) => {
  const { base } = setup(t);
  for (const shiftId of ["../evil", "a/b", "", "has space", ".hidden"]) {
    assert.throws(() => createShiftQueue({ ...base, shiftId, survivors: [] }), /Unsafe or invalid shift id/);
    assert.throws(() => loadShiftQueue({ ...base, shiftId }), /Unsafe or invalid shift id/);
  }
});

test("corrupt or incompatible persisted state is refused and never silently reset", (t) => {
  const { base, queuePath } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN] });

  writeFileSync(queuePath, "not json\n");
  assert.throws(() => loadShiftQueue(base), /Corrupt shift queue/);
  assert.equal(readFileSync(queuePath, "utf8"), "not json\n", "corrupt state preserved untouched");

  const incompatible = { ...JSON.parse(readFileSync(queuePath, "utf8").replace("not json\n", "{}")), schemaVersion: 99 };
  writeFileSync(queuePath, `${JSON.stringify({ schemaVersion: 99, shiftId: "night-1" }, null, 2)}\n`);
  assert.throws(() => loadShiftQueue(base), /Incompatible shift queue schema version/);
  assert.match(readFileSync(queuePath, "utf8"), /"schemaVersion": 99/, "incompatible state preserved untouched");
  assert.ok(incompatible.schemaVersion === 99);
});

test("source and runner revision mismatches refuse without touching state", (t) => {
  const { base, queuePath } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN] });
  const before = readFileSync(queuePath, "utf8");
  assert.throws(() => loadShiftQueue({ ...base, sourceSha: "c".repeat(40) }), /source revision mismatch/);
  assert.throws(() => loadShiftQueue({ ...base, runnerRevision: "d".repeat(40) }), /runner revision mismatch/);
  assert.throws(() => claimNextWork({ ...base, sourceSha: "c".repeat(40) }), /source revision mismatch/);
  assert.throws(() => createShiftQueue({ ...base, survivors: [], runnerRevision: "d".repeat(40) }), /runner revision mismatch/);
  assert.equal(readFileSync(queuePath, "utf8"), before);
});

test("a held shift lock blocks concurrent claims; release allows progress", (t) => {
  const { base, stateDir } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN] });
  const lock = acquireRunLock(stateDir, "shift-night-1");
  try {
    assert.throws(() => claimNextWork(base), /locked by pid/);
  } finally {
    lock.release();
  }
  assert.equal(claimNextWork(base).outcome, "claimed");
});

test("completeWork refuses unknown, unclaimed, and already-final items", (t) => {
  const { base } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN] });
  assert.throws(() => completeWork({ ...base, workId: "nope", outcome: "proved" }), /Unknown work item/);
  const pending = loadShiftQueue(base).items[0];
  assert.throws(() => completeWork({ ...base, workId: pending.workId, outcome: "proved" }), /not in_progress/);
  assert.throws(() => completeWork({ ...base, outcome: "pending" }), /must be "proved" or "held"/);

  const claim = claimNextWork(base);
  completeWork({ ...base, childRunId: claim.childRunId, outcome: "held", reason: "  multi\nline reason " });
  const finalized = loadShiftQueue(base).items[0];
  assert.equal(finalized.outcome.reasonCode, "other", "unstructured reason text is classified, never persisted verbatim");
  assert.equal(finalized.outcome.reason, OUTCOME_REASON_DESCRIPTIONS.other);
  assert.throws(() => completeWork({ ...base, childRunId: claim.childRunId, outcome: "proved" }), /not in_progress/);
});

test("missing queue is an explicit error, never an implicit empty queue", (t) => {
  const { base } = setup(t);
  assert.throws(() => loadShiftQueue(base), /No shift queue found/);
  assert.throws(() => claimNextWork(base), /No shift queue found/);
  assert.throws(() => reconcileInProgress(base), /No shift queue found/);
  assert.ok(!existsSync(join(base.stateDir, "shifts", "night-1", "queue.json")));
});

function tamperQueue(queuePath, mutate) {
  const queue = JSON.parse(readFileSync(queuePath, "utf8"));
  mutate(queue);
  writeFileSync(queuePath, `${JSON.stringify(queue, null, 2)}\n`);
  return queue;
}

test("E1.1 tampered deterministic childRunId is rejected on load, state untouched", (t) => {
  const { base, queuePath } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN] });
  claimNextWork(base);
  tamperQueue(queuePath, (q) => { q.items[0].childRunId = "night-1-wtampered000000000000"; });
  const tampered = readFileSync(queuePath, "utf8");
  assert.throws(() => loadShiftQueue(base), /does not match deterministic identity/);
  assert.equal(readFileSync(queuePath, "utf8"), tampered, "corrupt state never rewritten");
});

test("E1.1 multiple persisted in-progress items are rejected", (t) => {
  const { base, queuePath } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN, CONDITIONAL] });
  claimNextWork(base);
  tamperQueue(queuePath, (q) => {
    const second = q.items.find((i) => i.status === "pending");
    second.status = "in_progress";
    second.childRunId = childRunIdFor("night-1", second.workId);
    second.attempts = 1;
    second.claimedAt = second.createdAt;
    second.updatedAt = second.createdAt;
  });
  assert.throws(() => loadShiftQueue(base), /at most one item may be claimed/);
});

test("E1.1 pending items carrying claim state and final items without outcomes are rejected", (t) => {
  const { base, queuePath } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN, CONDITIONAL] });
  tamperQueue(queuePath, (q) => {
    const pending = q.items[0];
    pending.childRunId = childRunIdFor("night-1", pending.workId);
    pending.attempts = 1;
    pending.claimedAt = pending.createdAt;
  });
  assert.throws(() => loadShiftQueue(base), /pending item .* carries claim state/);

  const fresh = setup(t);
  createShiftQueue({ ...fresh.base, survivors: [BOOLEAN] });
  const claim = claimNextWork(fresh.base);
  completeWork({ ...fresh.base, childRunId: claim.childRunId, outcome: "proved", reason: "ok" });
  tamperQueue(fresh.queuePath, (q) => { q.items[0].outcome = null; });
  assert.throws(() => loadShiftQueue(fresh.base), /missing matching outcome/);
});

test("E1.1 completeWork with mismatched workId and childRunId refuses before modifying state", (t) => {
  const { base } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN, CONDITIONAL] });
  const claim = claimNextWork(base);
  const other = loadShiftQueue(base).items.find((i) => i.status === "pending");
  assert.throws(
    () => completeWork({ ...base, workId: claim.item.workId, childRunId: childRunIdFor("night-1", other.workId), outcome: "proved" }),
    /Mismatched work identity/,
  );
  assert.throws(
    () => completeWork({ ...base, workId: other.workId, childRunId: claim.childRunId, outcome: "proved" }),
    /Mismatched work identity/,
  );
  const after = loadShiftQueue(base).items.find((i) => i.workId === claim.item.workId);
  assert.equal(after.status, "in_progress", "state unmodified by mismatched completion");
  // Valid single-identifier and matching dual-identifier completion still work.
  const done = completeWork({ ...base, workId: claim.item.workId, childRunId: claim.childRunId, outcome: "proved", reason: "ok" });
  assert.equal(done.status, "proved");
});

test("E1.1 queue eligibility excludes multiline, unchanged, and original-less mutations", (t) => {
  const { base } = setup(t);
  const multiline = survivor({
    column: 20, startPos: { line: 1, column: 20 }, endPos: { line: 2, column: 5 },
    fingerprint: 'src/gate.js:1:20:2:5:BooleanLiteral:"false"',
  });
  const unchanged = survivor({
    column: 21, startPos: { line: 1, column: 21 }, endPos: { line: 1, column: 25 },
    replacement: "true", fingerprint: 'src/gate.js:1:21:1:25:BooleanLiteral:"true"',
  });
  const noOriginal = survivor({
    column: 22, startPos: { line: 1, column: 22 }, endPos: { line: 1, column: 26 },
    original: "", fingerprint: 'src/gate.js:1:22:1:26:BooleanLiteral:"false"',
  });
  const outOfBounds = survivor({
    column: 10, startPos: { line: 1, column: 10 }, endPos: { line: 1, column: 999 },
    fingerprint: 'src/gate.js:1:10:1:999:BooleanLiteral:"false"',
  });
  const { queue } = createShiftQueue({ ...base, survivors: [multiline, unchanged, noOriginal, outOfBounds, BOOLEAN] });
  assert.deepEqual(queue.items.map((i) => i.fingerprint), [BOOLEAN.fingerprint]);
});

test("E1.1 outcome reasons redact known credentials and credential assignments", (t) => {
  const { base, queuePath } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN] });
  const claim = claimNextWork(base);
  process.env.NW_E11_TEST_SECRET = "supersecretvalue12345";
  try {
    const done = completeWork({
      ...base, childRunId: claim.childRunId, outcome: "held",
      reason: "failed token=supersecretvalue12345 api_key=abc12345xyz Bearer abcdefghij password=hunter2secret NVIDIA_API_KEY=sample synthetic-sentinel Authorization: Bearer synthetic-bearer-value password=\"synthetic quoted secret\" Authorization: Basic c2VudGluZWw6c2VudGluZWw= token_field={\"token\":\"json-sentinel-value\"}",
    });
    assert.ok(!done.outcome.reason.includes("supersecretvalue12345"));
    assert.ok(!done.outcome.reason.includes("abc12345xyz"));
    assert.ok(!done.outcome.reason.includes("abcdefghij"));
    assert.ok(!done.outcome.reason.includes("hunter2secret"));
    assert.ok(Object.hasOwn(OUTCOME_REASON_DESCRIPTIONS, done.outcome.reasonCode), "only allowlisted structured reason codes persist");
    assert.equal(done.outcome.reason, OUTCOME_REASON_DESCRIPTIONS[done.outcome.reasonCode]);
    const persisted = readFileSync(queuePath, "utf8");
    for (const sentinel of ["supersecretvalue12345", "abc12345xyz", "abcdefghij", "hunter2secret", "sample synthetic-sentinel", "synthetic-bearer-value", "synthetic quoted secret", "c2VudGluZWw6c2VudGluZWw=", "json-sentinel-value"]) {
      assert.ok(!persisted.includes(sentinel), `sentinel must never persist in queue JSON: ${sentinel}`);
    }
  } finally {
    delete process.env.NW_E11_TEST_SECRET;
  }
});

test("E1.1 non-SHA pins are rejected at creation", (t) => {
  const { base } = setup(t);
  assert.throws(() => createShiftQueue({ ...base, sourceSha: "xyz", survivors: [] }), /valid 40-character commit SHA/);
  assert.throws(() => createShiftQueue({ ...base, runnerRevision: "", survivors: [] }), /valid 40-character commit SHA/);
});

test("E1.2 backward clock writes are rejected before persistence; queue unchanged and readable", (t) => {
  const { base, queuePath } = setup(t);
  createShiftQueue({ ...base, survivors: [BOOLEAN, CONDITIONAL] });
  const createdBytes = readFileSync(queuePath, "utf8");
  const early = () => "2025-01-01T00:00:00.000Z";
  assert.throws(() => claimNextWork({ ...base, now: early }), /Corrupt shift queue/);
  assert.equal(readFileSync(queuePath, "utf8"), createdBytes, "rejected claim left queue byte-for-byte unchanged");
  assert.ok(loadShiftQueue(base).items.every((i) => i.status === "pending"), "queue still readable after rejected claim");

  const claim = claimNextWork(base);
  const claimedBytes = readFileSync(queuePath, "utf8");
  assert.throws(
    () => completeWork({ ...base, childRunId: claim.childRunId, outcome: "proved", now: early }),
    /Corrupt shift queue/,
  );
  assert.equal(readFileSync(queuePath, "utf8"), claimedBytes, "rejected completion left queue byte-for-byte unchanged");
  const reloaded = loadShiftQueue(base);
  assert.equal(reloaded.items.find((i) => i.workId === claim.item.workId).status, "in_progress");
});
