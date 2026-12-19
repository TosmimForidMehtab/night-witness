import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import {
  LockError,
  acquireRunLock,
  isProcessAlive,
  lockDbPath,
  readLockMetadata,
  releaseRunLock,
  runLockPath,
  withRunLock,
} from "../src/omega/run-lock.js";

// Offline lock tests with real child processes for stale/concurrent cases.
// No model or worker calls anywhere in this file.

const CHILD = fileURLToPath(new URL("./fixtures/lock-child.mjs", import.meta.url));
const dirs = [];

function tempState() {
  const dir = mkdtempSync(join(tmpdir(), "nw-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function spawnChild(args) {
  const child = spawn(process.execPath, [CHILD, ...args], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return { child, exited };
}

async function waitForFile(path, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function seedRow(stateDir, row) {
  const db = new DatabaseSync(lockDbPath(stateDir));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS run_locks (
      run_id TEXT PRIMARY KEY, pid INTEGER NOT NULL, token TEXT NOT NULL,
      hostname TEXT NOT NULL, created_at TEXT NOT NULL);`);
    db.prepare("INSERT OR REPLACE INTO run_locks (run_id, pid, token, hostname, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(row.run_id, row.pid, row.token, row.hostname, row.created_at);
  } finally {
    db.close();
  }
}

function readRawRow(stateDir, runId) {
  const db = new DatabaseSync(lockDbPath(stateDir), { readOnly: true });
  try {
    return db.prepare("SELECT run_id, pid, token, hostname, created_at FROM run_locks WHERE run_id = ?").get(runId);
  } finally {
    db.close();
  }
}

test("acquire persists ownership metadata and release removes it", () => {
  const stateDir = tempState();
  const lock = acquireRunLock(stateDir, "run-1");
  assert.equal(lock.runId, "run-1");
  assert.equal(lock.pid, process.pid);
  assert.equal(lock.hostname, hostname());
  assert.ok(!Number.isNaN(Date.parse(lock.createdAt)));
  const stored = readLockMetadata(stateDir, "run-1");
  assert.deepEqual(
    { runId: stored.runId, pid: stored.pid, token: stored.token, hostname: stored.hostname },
    { runId: "run-1", pid: process.pid, token: lock.token, hostname: hostname() },
  );
  assert.equal(lock.release(), true);
  assert.equal(readLockMetadata(stateDir, "run-1"), undefined);
  assert.equal(lock.release(), false, "second release is a no-op");

  const again = acquireRunLock(stateDir, "run-1");
  assert.notEqual(again.token, lock.token);
  again.release();
});

test("concurrent acquisition by the same process is rejected and preserves the lock", () => {
  const stateDir = tempState();
  const lock = acquireRunLock(stateDir, "run-2");
  const before = readLockMetadata(stateDir, "run-2");
  assert.throws(
    () => acquireRunLock(stateDir, "run-2"),
    (e) => e instanceof LockError && e.code === "held" && e.message.includes("locked by pid"),
  );
  assert.deepEqual(readLockMetadata(stateDir, "run-2"), before);
  lock.release();
});

test("independent run IDs are isolated", () => {
  const stateDir = tempState();
  const a = acquireRunLock(stateDir, "run-a");
  const b = acquireRunLock(stateDir, "run-b");
  assert.notEqual(a.token, b.token);
  a.release();
  assert.equal(readLockMetadata(stateDir, "run-a"), undefined);
  assert.equal(readLockMetadata(stateDir, "run-b")?.token, b.token);
  b.release();
});

test("only the owning token+pid may release", () => {
  const stateDir = tempState();
  const lock = acquireRunLock(stateDir, "run-3");
  const before = readLockMetadata(stateDir, "run-3");
  assert.throws(
    () => releaseRunLock(stateDir, "run-3", { token: "wrong-token", pid: process.pid }),
    (e) => e instanceof LockError && e.code === "not-owner",
  );
  assert.throws(
    () => releaseRunLock(stateDir, "run-3", { token: lock.token, pid: process.pid + 424242 }),
    (e) => e instanceof LockError && e.code === "not-owner",
  );
  assert.deepEqual(readLockMetadata(stateDir, "run-3"), before, "failed release leaves the lock intact");
  assert.equal(lock.release(), true);
  assert.equal(readLockMetadata(stateDir, "run-3"), undefined);
});

test("corrupt legacy lock files and corrupt DB rows are rejected and never overwritten", () => {
  const legacyCases = [
    "{ not json",
    JSON.stringify({ version: 1, runId: "run-4" }),
    JSON.stringify({ version: 1, runId: "other-run", pid: 123, token: "t", hostname: "h", createdAt: new Date().toISOString() }),
    JSON.stringify({ version: 99, runId: "run-4", pid: 123, token: "t", hostname: "h", createdAt: new Date().toISOString() }),
  ];
  for (const content of legacyCases) {
    const stateDir = tempState();
    const path = runLockPath(stateDir, "run-4");
    writeFileSync(path, content);
    assert.throws(
      () => acquireRunLock(stateDir, "run-4"),
      (e) => e instanceof LockError && e.code === "corrupt",
      `legacy content: ${content}`,
    );
    assert.equal(readFileSync(path, "utf8"), content, "corrupt legacy evidence preserved");
  }

  const stateDir = tempState();
  seedRow(stateDir, { run_id: "run-4", pid: "abc", token: "t", hostname: hostname(), created_at: new Date().toISOString() });
  assert.throws(
    () => acquireRunLock(stateDir, "run-4"),
    (e) => e instanceof LockError && e.code === "corrupt",
  );
  assert.equal(readRawRow(stateDir, "run-4").pid, "abc", "corrupt DB row preserved");
  assert.throws(() => readLockMetadata(stateDir, "run-4"), /Corrupt lock metadata/);
});

test("future-dated and foreign-host locks are uncertain and never reclaimed", () => {
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(isProcessAlive(deadPid), false);

  const futureDir = tempState();
  seedRow(futureDir, {
    run_id: "run-5", pid: deadPid, token: "t1", hostname: hostname(),
    created_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  assert.throws(() => acquireRunLock(futureDir, "run-5"), (e) => e.code === "uncertain");
  assert.equal(readLockMetadata(futureDir, "run-5")?.token, "t1");

  const foreignDir = tempState();
  seedRow(foreignDir, {
    run_id: "run-6", pid: deadPid, token: "t2", hostname: "some-other-host",
    created_at: new Date().toISOString(),
  });
  assert.throws(() => acquireRunLock(foreignDir, "run-6"), (e) => e.code === "uncertain");
  assert.equal(readLockMetadata(foreignDir, "run-6")?.token, "t2");
});

test("withRunLock releases after success and after failure", async () => {
  const stateDir = tempState();
  const value = await withRunLock(stateDir, "run-7", async () => {
    assert.equal(readLockMetadata(stateDir, "run-7")?.pid, process.pid);
    return 42;
  });
  assert.equal(value, 42);
  assert.equal(readLockMetadata(stateDir, "run-7"), undefined);

  await assert.rejects(
    withRunLock(stateDir, "run-7", async () => { throw new Error("boom"); }),
    /boom/,
  );
  assert.equal(readLockMetadata(stateDir, "run-7"), undefined, "lock released after execution failure");
  const again = acquireRunLock(stateDir, "run-7");
  again.release();
});

test("stale lock from a SIGKILLed child is reclaimed by a live process", async () => {
  const stateDir = tempState();
  const ready = join(stateDir, "child-ready.json");
  const { child, exited } = spawnChild(["hold", stateDir, "run-stale", ready]);
  try {
    await waitForFile(ready);
    const info = JSON.parse(readFileSync(ready, "utf8"));
    assert.equal(info.pid, child.pid);
    assert.equal(readLockMetadata(stateDir, "run-stale")?.token, info.token);
    assert.throws(() => acquireRunLock(stateDir, "run-stale"), (e) => e.code === "held");
    child.kill("SIGKILL");
    const exit = await exited;
    assert.ok(exit.signal === "SIGKILL" || (exit.signal === null && exit.code === 1), `child should die abruptly, got ${JSON.stringify(exit)}`);
    assert.equal(isProcessAlive(info.pid), false);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
  }
  const lock = acquireRunLock(stateDir, "run-stale");
  assert.equal(lock.pid, process.pid);
  lock.release();
  assert.equal(readLockMetadata(stateDir, "run-stale"), undefined);
});

test("two competing child processes: exactly one acquires the contended lock", async () => {
  const stateDir = tempState();
  const results = [join(stateDir, "r1.json"), join(stateDir, "r2.json")];
  const runs = results.map((resultPath) => {
    const { exited } = spawnChild(["contend", stateDir, "run-race", resultPath]);
    return exited.then(() => JSON.parse(readFileSync(resultPath, "utf8")));
  });
  const outcomes = await Promise.all(runs);
  const acquired = outcomes.filter((o) => o.acquired);
  const rejected = outcomes.filter((o) => !o.acquired);
  assert.equal(acquired.length, 1, `expected exactly one winner, got ${JSON.stringify(outcomes)}`);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].code, "held");
  assert.equal(readLockMetadata(stateDir, "run-race"), undefined, "winner released after its hold");
  const lock = acquireRunLock(stateDir, "run-race");
  lock.release();
});

test("three competing processes reclaim a stale lock with exactly one winner", async () => {
  const stateDir = tempState();
  // Seed a genuine stale lock: a real child acquires, then is SIGKILLed.
  const ready = join(stateDir, "holder-ready.json");
  const holder = spawnChild(["hold", stateDir, "run-stale-race", ready]);
  try {
    await waitForFile(ready);
    holder.child.kill("SIGKILL");
    await holder.exited;
  } finally {
    if (holder.child.exitCode === null && !holder.child.killed) holder.child.kill("SIGKILL");
  }
  assert.equal(isProcessAlive(JSON.parse(readFileSync(ready, "utf8")).pid), false);

  // Barrier-synchronized simultaneous reclaim attempts by three processes.
  const barrier = join(stateDir, "go");
  const resultPaths = [1, 2, 3].map((n) => join(stateDir, `reclaim-${n}.json`));
  const runs = resultPaths.map((resultPath) => {
    const { child, exited } = spawnChild(["reclaim", stateDir, "run-stale-race", barrier, resultPath]);
    return { child, exited, resultPath };
  });
  writeFileSync(barrier, "go");
  const outcomes = [];
  for (const run of runs) {
    await run.exited;
    outcomes.push(JSON.parse(readFileSync(run.resultPath, "utf8")));
  }
  const winners = outcomes.filter((o) => o.acquired);
  const losers = outcomes.filter((o) => !o.acquired);
  assert.equal(winners.length, 1, `expected exactly one reclaim winner, got ${JSON.stringify(outcomes)}`);
  assert.equal(losers.length, 2);
  for (const loser of losers) assert.ok(["held", "uncertain"].includes(loser.code), `loser code: ${loser.code}`);
  assert.equal(readLockMetadata(stateDir, "run-stale-race"), undefined, "winner released after reclaiming");
});

test("a non-owner release attempt never exposes or disturbs the live owner's lock", async () => {
  const stateDir = tempState();
  const ready = join(stateDir, "owner-ready.json");
  const owner = spawnChild(["hold", stateDir, "run-owner", ready]);
  try {
    await waitForFile(ready);
    const ownerInfo = JSON.parse(readFileSync(ready, "utf8"));

    // Barrier-synchronized wrong-owner release + contender acquisition,
    // racing each other while the owner child still holds the lock.
    const barrier = join(stateDir, "go-wrong-release");
    const wrongResult = join(stateDir, "wrong-release.json");
    const contenderResult = join(stateDir, "contender.json");
    const releaser = spawnChild(["release-wrong", stateDir, "run-owner", barrier, wrongResult]);
    const contender = spawnChild(["contend", stateDir, "run-owner", contenderResult]);
    writeFileSync(barrier, "go");

    const wrong = await releaser.exited.then(() => JSON.parse(readFileSync(wrongResult, "utf8")));
    assert.deepEqual({ released: wrong.released, code: wrong.code }, { released: false, code: "not-owner" });
    // The live owner's row is untouched throughout: same token, still held.
    assert.equal(readLockMetadata(stateDir, "run-owner")?.token, ownerInfo.token);
    assert.equal(owner.child.exitCode, null, "owner process still running");

    const contenderOutcome = await contender.exited.then(() => JSON.parse(readFileSync(contenderResult, "utf8")));
    assert.equal(contenderOutcome.acquired, false, "contender never acquired during the wrong-owner release");
    assert.equal(contenderOutcome.code, "held");
    assert.equal(readLockMetadata(stateDir, "run-owner")?.token, ownerInfo.token, "owner lock intact after both attempts");
    assert.throws(() => acquireRunLock(stateDir, "run-owner"), (e) => e.code === "held");
  } finally {
    if (owner.child.exitCode === null && !owner.child.killed) owner.child.kill("SIGKILL");
    await owner.exited.catch(() => {});
  }
  const lock = acquireRunLock(stateDir, "run-owner");
  assert.equal(lock.pid, process.pid, "after owner death the stale row is reclaimable");
  lock.release();
});
