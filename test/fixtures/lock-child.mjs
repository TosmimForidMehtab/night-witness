// Child-process fixture for test/run-lock.test.js (Milestone D.4).
// Not a test file: node --test discovery only runs *.test.js (plus any JS
// under test/, hence the no-argument guard below).
//
// Usage:
//   node lock-child.mjs hold          <stateDir> <runId> <readyPath>
//   node lock-child.mjs contend       <stateDir> <runId> <resultPath>
//   node lock-child.mjs reclaim       <stateDir> <runId> <barrierPath> <resultPath>
//   node lock-child.mjs release-wrong <stateDir> <runId> <barrierPath> <resultPath>

import { existsSync, writeFileSync } from "node:fs";
import { acquireRunLock, readLockMetadata, releaseRunLock } from "../../src/omega/run-lock.js";

const [mode, stateDir, runId, pathArg, extraArg] = process.argv.slice(2);
if (mode === undefined) process.exit(0);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForBarrier(path) {
  const deadline = Date.now() + 10000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for barrier ${path}`);
    await sleep(10);
  }
}

if (mode === "hold") {
  const lock = acquireRunLock(stateDir, runId);
  writeFileSync(pathArg, JSON.stringify({ pid: process.pid, token: lock.token }));
  setInterval(() => {}, 1000);
} else if (mode === "contend") {
  try {
    const lock = acquireRunLock(stateDir, runId);
    writeFileSync(pathArg, JSON.stringify({ acquired: true, token: lock.token, pid: process.pid }));
    await sleep(1500);
    lock.release();
    writeFileSync(pathArg, JSON.stringify({ acquired: true, released: true, token: lock.token, pid: process.pid }));
  } catch (error) {
    writeFileSync(pathArg, JSON.stringify({ acquired: false, code: error?.code ?? null, message: String(error?.message ?? error) }));
  }
} else if (mode === "reclaim") {
  await waitForBarrier(pathArg);
  try {
    const lock = acquireRunLock(stateDir, runId);
    writeFileSync(extraArg, JSON.stringify({ acquired: true, token: lock.token, pid: process.pid }));
    await sleep(1500);
    lock.release();
    writeFileSync(extraArg, JSON.stringify({ acquired: true, released: true, token: lock.token, pid: process.pid }));
  } catch (error) {
    writeFileSync(extraArg, JSON.stringify({ acquired: false, code: error?.code ?? null, message: String(error?.message ?? error) }));
  }
} else if (mode === "release-wrong") {
  await waitForBarrier(pathArg);
  const meta = readLockMetadata(stateDir, runId);
  try {
    releaseRunLock(stateDir, runId, { token: "wrong-token", pid: meta.pid });
    writeFileSync(extraArg, JSON.stringify({ released: true }));
  } catch (error) {
    writeFileSync(extraArg, JSON.stringify({ released: false, code: error?.code ?? null, message: String(error?.message ?? error) }));
  }
} else {
  throw new Error(`unknown mode ${JSON.stringify(mode)}`);
}
