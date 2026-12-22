import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { main, parseShiftArgs } from "../src/cli.js";
import { runOnce } from "../src/once.js";
import { acquireRunLock } from "../src/omega/run-lock.js";
import {
  createAndRunShift,
  getShiftStatus,
  resumeShift,
} from "../src/shift/scheduler.js";
import { loadShiftState, readShiftEvents, shiftEventsPath, shiftStatePath } from "../src/shift/state.js";
import { OUTCOME_REASON_DESCRIPTIONS } from "../src/shift/queue.js";

// Offline scheduler tests: real git fixture repos, fake clocks/services,
// real runOnce/resumeOnce child orchestration with scripted providers.

const SOURCE = 'export function evaluateGate() { return { allowed: true, reason: "ok" }; }\n';
const COLUMN = SOURCE.indexOf("true") + 1;
const COLUMN_B = SOURCE.indexOf('"ok"') + 1;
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
const fingerprintA = `src/gate.js:1:${COLUMN}:1:${COLUMN + 4}:BooleanLiteral:"false"`;
const fingerprintB = `src/gate.js:1:${COLUMN_B}:1:${COLUMN_B + 4}:StringLiteral:${JSON.stringify('""')}`;
const survivorA = {
  file: "src/gate.js", line: 1, column: COLUMN, mutator: "BooleanLiteral", status: "Survived",
  original: "true", replacement: "false",
  startPos: { line: 1, column: COLUMN }, endPos: { line: 1, column: COLUMN + 4 },
  fingerprint: fingerprintA,
};
const survivorB = {
  file: "src/gate.js", line: 1, column: COLUMN_B, mutator: "StringLiteral", status: "Survived",
  original: '"ok"', replacement: '""',
  startPos: { line: 1, column: COLUMN_B }, endPos: { line: 1, column: COLUMN_B + 4 },
  fingerprint: fingerprintB,
};
const CHILD = fileURLToPath(new URL("./fixtures/once-child.mjs", import.meta.url));
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

function fixtureRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "nw-shift-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(root, ".gitignore"), ".state/\n");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(join(root, "src", "gate.js"), SOURCE);
  writeFileSync(join(root, "test", "gate.test.js"), 'import { evaluateGate } from "../src/gate.js";\nevaluateGate();\n');
  git("add", ".gitignore", "src", "test");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Fixture");
  const head = git("rev-parse", "HEAD").trim();
  return { root, git, head, stateDir: join(root, ".state") };
}

class FakeClock {
  constructor(startMs = T0) { this.t = startMs; this.sleeps = 0; }
  now = () => new Date(this.t).toISOString();
  sleep = async (ms) => { this.sleeps += 1; this.t += ms; };
}

function makeServices({ clock, survivors = [survivorA, survivorB], gate = "OK", throwSonarWindow = null } = {}) {
  const counters = { sonar: 0, worker: 0, prepare: 0, scan: 0 };
  const provider = new EchoModelProvider();
  provider.generate = async (request) => {
    const agentId = request?.agent?.id;
    return { content: agentId === "scout" ? "BEHAVIOR: fixture allows requests" : "VERDICT: ACCEPT\nREASON: The boolean changes." };
  };
  const services = {
    model: "echo",
    providerRegistry: new ProviderRegistry().register(provider),
    now: clock.now,
    sleep: clock.sleep,
    log: () => {},
    readSonar: async () => {
      counters.sonar += 1;
      if (throwSonarWindow && clock.t >= throwSonarWindow[0] && clock.t < throwSonarWindow[1]) throw new Error("NVIDIA_API_KEY=sample synthetic-sentinel");
      return { gate, coverage: 87.5, analysisId: "a1" };
    },
    prepareSnapshot: (_root, dir) => {
      counters.prepare += 1;
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, "package.json"), '{"type":"module"}');
      writeFileSync(join(dir, "src/gate.js"), SOURCE);
      writeFileSync(join(dir, "test/gate.test.js"), 'import { evaluateGate } from "../src/gate.js";\nevaluateGate();\n');
    },
    cleanSuite: (dir) => {
      const testDir = join(dir, "test");
      const witnesses = existsSync(testDir) ? readdirSync(testDir).filter((n) => n.startsWith("witness-")) : [];
      return 1 + witnesses.length;
    },
    scanSnapshot: (dir) => {
      counters.scan += 1;
      const testDir = join(dir, "test");
      const after = existsSync(testDir) && readdirSync(testDir).some((n) => n.startsWith("witness-"));
      const mutations = survivors.map((s) => ({ ...s, status: after ? "Killed" : "Survived" }));
      return { counts: { total: mutations.length }, survivors: after ? [] : survivors, mutations };
    },
    worker: async ({ scratchDir, task }) => {
      counters.worker += 1;
      const name = /witness-\d+-\d+\.test\.js/.exec(task)?.[0] ?? "witness-1-52.test.js";
      writeFileSync(join(scratchDir, "test", name), WITNESS);
      return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
    },
  };
  return { services, counters };
}

test("CLI shift argument parsing is strict", () => {
  assert.deepEqual(parseShiftArgs(["--id", "night-01", "--hours", "7", "--interval-minutes", "30"], "shift"),
    { id: "night-01", durationMs: 7 * 3600000, intervalMs: 30 * 60000 });
  assert.deepEqual(parseShiftArgs(["--id=rehearsal-01", "--minutes=30", "--interval-minutes=10"], "shift"),
    { id: "rehearsal-01", durationMs: 30 * 60000, intervalMs: 10 * 60000 });
  assert.equal(parseShiftArgs(["--id", "night-01", "--hours", "2"], "shift").intervalMs, 30 * 60000);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "--minutes", "30"], "shift"), /exactly one of --hours or --minutes/);
  assert.throws(() => parseShiftArgs(["--id", "n"], "shift"), /exactly one of --hours or --minutes/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "--bogus", "2"], "shift"), /Unknown option --bogus/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--id", "m", "--hours", "1"], "shift"), /Duplicate option --id/);
  assert.throws(() => parseShiftArgs(["--hours", "1"], "shift"), /requires --id/);
  assert.throws(() => parseShiftArgs(["--id", "../evil", "--hours", "1"], "shift"), /Unsafe or invalid shift id/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "0"], "shift"), /positive finite/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "--interval-minutes", "-5"], "shift"), /positive finite/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours"], "shift"), /Missing value for --hours/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "extra"], "shift"), /Unknown option extra/);
  assert.deepEqual(parseShiftArgs(["--id", "night-01"], "shift-status"), { id: "night-01" });
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1"], "shift-resume"), /Unknown option --hours/);
});

test("rehearsal shift processes distinct survivors then monitors to completion", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock });
  const state = await createAndRunShift({
    stateDir, root, shiftId: "rehearsal-01",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed");
  assert.equal(state.counters.cyclesCompleted, 3);
  assert.equal(state.counters.proved, 2);
  assert.equal(counters.worker, 2, "one authoring invocation per distinct survivor");
  assert.equal(Date.parse(state.completedAt) - Date.parse(state.startedAt), 30 * 60000);

  const events = readShiftEvents(stateDir, "rehearsal-01");
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1), "event sequence is contiguous");
  const actions = events.map((e) => e.action);
  for (const expected of ["shift-started", "initialization-completed", "cycle-started", "work-claimed", "child-started", "work-proved", "queue-exhausted", "monitoring-completed", "verification-completed", "next-cycle-scheduled", "shift-completed"]) {
    assert.ok(actions.includes(expected), `missing event ${expected}`);
  }
  const firstCycle = events.find((e) => e.action === "cycle-started");
  assert.equal(firstCycle.ts, state.startedAt, "first cycle starts immediately");
  const provedEvents = events.filter((e) => e.action === "work-proved");
  assert.equal(new Set(provedEvents.map((e) => e.childRunId)).size, 2, "distinct child runs per survivor");
});

test("seven-hour shift on an injected clock completes 14 cycles without overlap", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock });
  let active = 0;
  let maxActive = 0;
  const realWorker = services.worker;
  services.worker = async (args) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    try { return await realWorker(args); } finally { active -= 1; }
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-7h",
    durationMs: 7 * 3600000, intervalMs: 30 * 60000, services,
  });
  assert.equal(state.status, "completed");
  assert.equal(state.counters.cyclesCompleted, 14);
  assert.equal(counters.worker, 2);
  assert.equal(maxActive, 1, "never more than one active child");
  assert.equal(Date.parse(state.completedAt) - Date.parse(state.startedAt), 7 * 3600000);
});

test("scheduler restart preserves the original timeline and records interruption", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  let sleeps = 0;
  const flakySleep = async (ms) => {
    sleeps += 1;
    if (sleeps === 2) throw new Error("simulated process kill");
    clock.t += ms;
  };
  await assert.rejects(createAndRunShift({
    stateDir, root, shiftId: "restart-01",
    durationMs: 30 * 60000, intervalMs: 10 * 60000,
    services: { ...services, sleep: flakySleep },
  }), /simulated process kill/);
  const crashed = loadShiftState({ stateDir, shiftId: "restart-01" });
  assert.equal(crashed.status, "running");
  const startedAt = crashed.startedAt;
  const plannedEndAt = crashed.plannedEndAt;

  const resumed = await resumeShift({ stateDir, root, shiftId: "restart-01", services });
  assert.equal(resumed.state.status, "completed");
  assert.equal(resumed.state.startedAt, startedAt, "original start preserved — countdown not restarted");
  assert.equal(resumed.state.plannedEndAt, plannedEndAt);
  assert.ok(resumed.state.counters.interruptions >= 1);
  const events = readShiftEvents(stateDir, "restart-01");
  assert.ok(events.some((e) => e.action === "shift-resumed"));
});

test("interrupted targeted child is reconciled resumable and resumed without duplicate worker invocation", async (t) => {
  const { root, stateDir, head } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock, survivors: [survivorA] });
  const progressDir = mkdtempSync(join(tmpdir(), "nw-e2-progress-"));
  t.after(() => rmSync(progressDir, { recursive: true, force: true, maxRetries: 3 }));
  const progress = join(progressDir, "progress.log");
  let killed = false;
  services.runChild = async (childRunId, childRoot, overrides) => {
    if (!killed) {
      killed = true;
      spawnSync(process.execPath, [CHILD, "interrupt-targeted", childRoot, childRunId, progress,
        overrides.targetWork.sourceSha, overrides.targetWork.runnerRevision, overrides.targetWork.fingerprint],
        { encoding: "utf8", timeout: 60000 });
      throw new Error("simulated scheduler crash after child kill");
    }
    return runOnce(childRunId, childRoot, overrides);
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-recover",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed");
  assert.equal(state.counters.proved, 1);
  assert.equal(counters.worker, 0, "resume reused the completed receipt; no duplicate Tirion invocation");
  const progressLines = readFileSync(progress, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(progressLines.filter((l) => l === "author-invoked").length, 1);
  const events = readShiftEvents(stateDir, "night-recover");
  assert.ok(events.some((e) => e.action === "child-resumed" && e.detail?.phase === "resumable"));
  assert.ok(head);
});

test("finished checkpoint without a recorded decision is reconciled through resume", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock, survivors: [survivorA] });
  let crashed = false;
  services.runChild = async (childRunId, childRoot, overrides) => {
    const code = await runOnce(childRunId, childRoot, overrides);
    if (!crashed) {
      crashed = true;
      const eventsFile = join(stateDir, childRunId, "events.jsonl");
      const lines = readFileSync(eventsFile, "utf8").trim().split("\n")
        .filter((l) => JSON.parse(l).action !== "decision");
      writeFileSync(eventsFile, `${lines.join("\n")}\n`);
      throw new Error("simulated crash between child completion and queue finalization");
    }
    return code;
  };
  const workerBefore = counters.worker;
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-finished",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed");
  assert.equal(state.counters.proved, 1);
  assert.equal(counters.worker, workerBefore + 1, "only the original authoring invocation ran");
  const events = readShiftEvents(stateDir, "night-finished");
  assert.ok(events.some((e) => e.action === "child-resumed" && e.detail?.phase === "finished"));
});

test("scheduler lock contention refuses a second driver; status stays read-only", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  const lock = acquireRunLock(stateDir, "shift-nightlock-scheduler");
  try {
    await assert.rejects(createAndRunShift({
      stateDir, root, shiftId: "nightlock",
      durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
    }), /locked by pid/);
  } finally {
    lock.release();
  }
  const state = await createAndRunShift({
    stateDir, root, shiftId: "nightlock",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed");
  const statePath = shiftStatePath(stateDir, "nightlock");
  const eventsPath = shiftEventsPath(stateDir, "nightlock");
  const beforeBytes = readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8");
  const lock2 = acquireRunLock(stateDir, "shift-nightlock-scheduler");
  try {
    const status = getShiftStatus({ stateDir, shiftId: "nightlock", now: clock.now });
    assert.equal(status.state.status, "completed");
    assert.ok(status.lines.some((l) => l.includes("nightlock")));
  } finally {
    lock2.release();
  }
  assert.equal(readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8"), beforeBytes, "status changed nothing");
});

test("source drift between cycles fails the shift terminally without new claims", async (t) => {
  const { root, stateDir, git } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock });
  const realRunChild = services.runChild;
  let drifted = false;
  services.runChild = async (childRunId, childRoot, overrides) => {
    const code = await runOnce(childRunId, childRoot, overrides);
    if (!drifted) {
      drifted = true;
      git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
        "-c", "commit.gpgSign=false", "commit", "--quiet", "--allow-empty", "-m", "drift");
    }
    return code;
  };
  assert.equal(realRunChild, undefined);
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-drift",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "failed");
  assert.equal(state.lastError.code, "source-drift");
  assert.equal(counters.worker, 1, "only the first child ran before drift");
  const events = readShiftEvents(stateDir, "night-drift");
  assert.ok(events.some((e) => e.action === "shift-failed"));
});

test("failed Sonar gate at initialization fails the shift before queue creation", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock, gate: "ERROR" });
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-gate",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "failed");
  assert.equal(state.lastError.code, "gate-failed");
  assert.equal(counters.worker, 0);
  assert.equal(existsSync(join(stateDir, "shifts", "night-gate", "queue.json")), false);
});

test("worker attempt limit persists across restart and stops paid authoring", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock });
  let sleeps = 0;
  const flakySleep = async (ms) => {
    sleeps += 1;
    if (sleeps === 1) throw new Error("simulated process kill");
    clock.t += ms;
  };
  await assert.rejects(createAndRunShift({
    stateDir, root, shiftId: "night-limit",
    durationMs: 30 * 60000, intervalMs: 10 * 60000,
    services: { ...services, sleep: flakySleep },
  }), /simulated process kill/);
  const statePath = shiftStatePath(stateDir, "night-limit");
  const persisted = JSON.parse(readFileSync(statePath, "utf8"));
  persisted.counters.tirionAttempts = 6;
  writeFileSync(statePath, `${JSON.stringify(persisted, null, 2)}\n`);

  let childCalls = 0;
  const resumed = await resumeShift({
    stateDir, root, shiftId: "night-limit",
    services: {
      ...services,
      runChild: async (...args) => { childCalls += 1; return runOnce(...args); },
    },
  });
  assert.equal(resumed.state.status, "completed");
  assert.equal(childCalls, 0, "no child execution once the authoring limit is reached");
  assert.equal(counters.worker, 1, "only the pre-kill first child ever invoked the worker");
});

test("clock rollback and cycle overrun never burst or overlap cycles", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  let rolledBack = false;
  const rollbackSleep = async (ms) => {
    if (!rolledBack) { rolledBack = true; clock.t -= 5 * 60000; return; }
    clock.t += ms;
  };
  const rolled = await createAndRunShift({
    stateDir, root, shiftId: "night-rollback",
    durationMs: 30 * 60000, intervalMs: 10 * 60000,
    services: { ...services, sleep: rollbackSleep },
  });
  assert.equal(rolled.status, "completed");
  assert.equal(rolled.counters.cyclesCompleted, 3);

  const clock2 = new FakeClock();
  const second = makeServices({ clock: clock2 });
  second.services.runChild = async (childRunId, childRoot, overrides) => {
    const code = await runOnce(childRunId, childRoot, overrides);
    clock2.t += 25 * 60000;
    return code;
  };
  const overrun = await createAndRunShift({
    stateDir, root, shiftId: "night-overrun",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services: second.services,
  });
  assert.equal(overrun.status, "completed");
  assert.equal(overrun.counters.cyclesCompleted, 1, "missed slots are skipped, never caught up in a burst");
});

test("corrupt shift state is refused without rewriting; duplicate creation refused", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  await createAndRunShift({
    stateDir, root, shiftId: "night-corrupt",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  await assert.rejects(createAndRunShift({
    stateDir, root, shiftId: "night-corrupt",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  }), /already exists/);
  const statePath = shiftStatePath(stateDir, "night-corrupt");
  writeFileSync(statePath, "garbage\n");
  assert.throws(() => getShiftStatus({ stateDir, shiftId: "night-corrupt" }), /Corrupt shift state/);
  assert.equal(readFileSync(statePath, "utf8"), "garbage\n", "corrupt state preserved untouched");
  const again = await resumeShift({ stateDir, root, shiftId: "night-corrupt", services }).catch((e) => e);
  assert.match(again.message, /Corrupt shift state/);
});

test("repeated resume of a completed shift is idempotent", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock });
  const created = await createAndRunShift({
    stateDir, root, shiftId: "night-idem",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  const workerAfterCreate = counters.worker;
  const first = await resumeShift({ stateDir, root, shiftId: "night-idem", services });
  const second = await resumeShift({ stateDir, root, shiftId: "night-idem", services });
  assert.equal(first.outcome, "already-completed");
  assert.equal(second.outcome, "already-completed");
  assert.equal(second.state.startedAt, created.startedAt);
  assert.equal(second.state.completedAt, created.completedAt);
  assert.equal(counters.worker, workerAfterCreate, "no new work on repeated resume");
});

test("Sonar failure mid-shift records a structured code and never persists secrets", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  // The scheduler's cycle-2 Sonar refresh (t+10m window) throws; the
  // failure is recorded by structured code only, never the raw message.
  const { services } = makeServices({ clock, throwSonarWindow: [T0 + 10 * 60000, T0 + 20 * 60000] });
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-secret",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed");
  const persisted = readFileSync(shiftStatePath(stateDir, "night-secret"), "utf8")
    + readFileSync(shiftEventsPath(stateDir, "night-secret"), "utf8");
  assert.ok(!persisted.includes("synthetic-sentinel"), "credential sentinel never persisted");
  const persistedState = loadShiftState({ stateDir, shiftId: "night-secret" });
  assert.ok(persistedState.lastError !== null, "cycle failure recorded");
  assert.ok(Object.hasOwn(OUTCOME_REASON_DESCRIPTIONS, persistedState.lastError.code), "only allowlisted structured failure codes persist");
});

test("CLI main drives shift, status, resume, and rejects invalid invocations", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  const lines = [];
  const log = (line) => lines.push(String(line));
  assert.equal(await main(["shift", "--id", "cli-night", "--minutes", "20", "--interval-minutes", "10"],
    { cwd: root, log, errorLog: log, shiftServices: services }), 0);
  assert.ok(lines.some((l) => l.includes("shift cli-night: completed")));
  lines.length = 0;
  assert.equal(await main(["shift-status", "--id", "cli-night"], { cwd: root, log, errorLog: log, shiftServices: services }), 0);
  assert.ok(lines.some((l) => l.includes("status: completed")));
  assert.equal(await main(["shift-resume", "--id", "cli-night"], { cwd: root, log, errorLog: log, shiftServices: services }), 0);
  assert.equal(await main(["shift", "--id", "cli-night", "--minutes", "20"], { cwd: root, log, errorLog: log, shiftServices: services }), 1, "duplicate creation refused");
  assert.equal(await main(["shift", "--id", "cli-bad", "--hours", "7", "--minutes", "30"], { cwd: root, log, errorLog: log }), 2);
  assert.equal(await main(["shift-status", "--id", "../evil"], { cwd: root, log, errorLog: log }), 2);
  assert.ok(existsSync(join(stateDir, "shifts", "cli-night", "shift.json")));
});
