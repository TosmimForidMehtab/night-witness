import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { EchoModelProvider, ProviderRegistry } from "@future-agi/omega-core";
import { main, parseShiftArgs } from "../src/cli.js";
import { resumeOnce, runOnce } from "../src/once.js";
import { parseMutationReport } from "../src/mutation/parse.js";
import { acquireRunLock } from "../src/omega/run-lock.js";
import {
  createAndRunShift,
  getShiftStatus,
  resumeShift,
} from "../src/shift/scheduler.js";
import { loadShiftState, readShiftEvents, shiftEventsPath, shiftStatePath } from "../src/shift/state.js";
import { loadShiftQueue, OUTCOME_REASON_DESCRIPTIONS } from "../src/shift/queue.js";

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
    scanSnapshot: (dir, destination) => {
      counters.scan += 1;
      const testDir = join(dir, "test");
      const after = existsSync(testDir) && readdirSync(testDir).some((n) => n.startsWith("witness-"));
      const raw = {
        files: {
          "src/gate.js": {
            language: "javascript",
            source: SOURCE,
            mutants: survivors.map((s, i) => ({
              id: String(i), mutatorName: s.mutator, replacement: s.replacement,
              status: after ? "Killed" : "Survived",
              location: { start: s.startPos, end: s.endPos },
            })),
          },
        },
      };
      writeFileSync(destination, JSON.stringify(raw));
      return parseMutationReport(raw);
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

function installProvider(services, generate) {
  const provider = new EchoModelProvider();
  provider.generate = generate;
  services.providerRegistry = new ProviderRegistry().register(provider);
  return provider;
}

function providerContent(request) {
  return { content: request?.agent?.id === "scout" ? "BEHAVIOR: fixture allows requests" : "VERDICT: ACCEPT\nREASON: The boolean changes." };
}

test("CLI shift argument parsing is strict", () => {
  assert.deepEqual(parseShiftArgs(["--id", "night-01", "--hours", "7", "--interval-minutes", "30"], "shift"),
    { id: "night-01", durationMs: 7 * 3600000, intervalMs: 30 * 60000, maxOmegaRequests: 12, maxCostUsd: null });
  assert.deepEqual(parseShiftArgs(["--id=rehearsal-01", "--minutes=30", "--interval-minutes=10", "--max-omega-requests=5", "--max-cost-usd=2.50"], "shift"),
    { id: "rehearsal-01", durationMs: 30 * 60000, intervalMs: 10 * 60000, maxOmegaRequests: 5, maxCostUsd: 2.5 });
  assert.equal(parseShiftArgs(["--id", "night-01", "--hours", "2"], "shift").intervalMs, 30 * 60000);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "--minutes", "30"], "shift"), /exactly one of --hours or --minutes/);
  assert.throws(() => parseShiftArgs(["--id", "n"], "shift"), /exactly one of --hours or --minutes/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "--bogus", "2"], "shift"), /Unknown option --bogus/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--id", "m", "--hours", "1"], "shift"), /Duplicate option --id/);
  assert.throws(() => parseShiftArgs(["--hours", "1"], "shift"), /requires --id/);
  assert.throws(() => parseShiftArgs(["--id", "../evil", "--hours", "1"], "shift"), /Unsafe or invalid shift id/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "0"], "shift"), /positive finite/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "--interval-minutes", "-5"], "shift"), /positive finite/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "--max-omega-requests", "0"], "shift"), /positive integer/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "--max-omega-requests", "1.5"], "shift"), /positive integer/);
  assert.throws(() => parseShiftArgs(["--id", "n", "--hours", "1", "--max-cost-usd", "-1"], "shift"), /positive finite/);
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
  assert.equal(resumed.state.status, "completed-degraded", "monitoring-only completion at the authoring limit is degraded");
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

// --- E2.1 regressions ---

test("E2.1 authoring budget is enforced per invocation: the seventh attempt is refused", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  let sleeps = 0;
  const flakySleep = async (ms) => {
    sleeps += 1;
    if (sleeps === 1) throw new Error("simulated process kill");
    clock.t += ms;
  };
  await assert.rejects(createAndRunShift({
    stateDir, root, shiftId: "night-budget",
    durationMs: 30 * 60000, intervalMs: 10 * 60000,
    services: { ...services, sleep: flakySleep },
  }), /simulated process kill/);
  // Seed the durable budget to five consumed attempts, then resume with
  // an invalid-first worker: attempt 6 may run, attempt 7 must not.
  const statePath = shiftStatePath(stateDir, "night-budget");
  const seeded = JSON.parse(readFileSync(statePath, "utf8"));
  seeded.counters.tirionAttempts = 5;
  writeFileSync(statePath, `${JSON.stringify(seeded, null, 2)}\n`);
  let workerCalls = 0;
  services.worker = async ({ scratchDir, task }) => {
    workerCalls += 1;
    const name = /witness-\d+-\d+\.test\.js/.exec(task)?.[0] ?? "witness-1-52.test.js";
    writeFileSync(join(scratchDir, "test", name), workerCalls === 1 ? "// invalid" : WITNESS);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
  await resumeShift({ stateDir, root, shiftId: "night-budget", services });
  assert.equal(workerCalls, 1, "only the sixth invocation ran; the seventh was refused before invoking Tirion");
  const persisted = loadShiftState({ stateDir, shiftId: "night-budget" });
  assert.equal(persisted.counters.tirionAttempts, 6);
  const queue = loadShiftQueue({ stateDir, shiftId: "night-budget", sourceSha: persisted.sourceSha, runnerRevision: persisted.runnerRevision });
  assert.equal(queue.items.find((i) => i.fingerprint === fingerprintB).status, "held");
});

test("E2.1 failed child exit with a misleading PROVED decision never finalizes proved", async (t) => {
  const { root, stateDir, head } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  services.runChild = async (childRunId) => {
    const dir = join(stateDir, childRunId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ts: clock.now(), runId: "some-other-run", sha: head, action: "decision", status: "PROVED", reason: "fake" })}\n`);
    return 1;
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-fakeexit",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.counters.proved, 0);
  const queue = loadShiftQueue({ stateDir, shiftId: "night-fakeexit", sourceSha: state.sourceSha, runnerRevision: state.runnerRevision });
  assert.equal(queue.items[0].status, "held");
});

test("E2.1 a decision belonging to another run ID is never accepted as proved", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  services.runChild = async (childRunId, childRoot, overrides) => {
    const code = await runOnce(childRunId, childRoot, overrides);
    const eventsFile = join(stateDir, childRunId, "events.jsonl");
    const rewritten = readFileSync(eventsFile, "utf8").split("\n")
      .map((l) => (l.trim() ? JSON.stringify({ ...JSON.parse(l), runId: "other-run" }) : l)).join("\n");
    writeFileSync(eventsFile, rewritten);
    return code;
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-wrongrun",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.counters.proved, 0);
  const queue = loadShiftQueue({ stateDir, shiftId: "night-wrongrun", sourceSha: state.sourceSha, runnerRevision: state.runnerRevision });
  assert.equal(queue.items[0].status, "held");
});

test("E2.1 a tampered witness receipt digest cannot finalize as proved", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  services.runChild = async (childRunId, childRoot, overrides) => {
    const code = await runOnce(childRunId, childRoot, overrides);
    const witnessFile = join(stateDir, childRunId, "witness-attempt-1.test.js");
    writeFileSync(witnessFile, `${readFileSync(witnessFile, "utf8")}// tampered\n`);
    return code;
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-digest",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.counters.proved, 0);
  const queue = loadShiftQueue({ stateDir, shiftId: "night-digest", sourceSha: state.sourceSha, runnerRevision: state.runnerRevision });
  assert.equal(queue.items[0].status, "held");
});

test("E2.1 failed combined verification propagates: degraded completion, frozen last-success", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  let tampered = false;
  const baseSleep = services.sleep;
  services.sleep = async (ms) => {
    if (!tampered) {
      tampered = true;
      const queue = JSON.parse(readFileSync(join(stateDir, "shifts", "night-verifyfail", "queue.json"), "utf8"));
      const childId = queue.items[0].childRunId;
      const witnessFile = join(stateDir, childId, "witness-attempt-1.test.js");
      writeFileSync(witnessFile, `${readFileSync(witnessFile, "utf8")}// tampered after prove\n`);
    }
    return baseSleep(ms);
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-verifyfail",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed-degraded");
  assert.equal(state.counters.successfulCycles, 1);
  assert.ok(state.counters.failedCycles >= 1);
  assert.equal(state.lastSuccessfulActivityAt, state.startedAt, "failed cycles never update lastSuccessfulActivityAt");
  assert.ok(state.counters.consecutiveFailures >= 1, "failed cycles never reset consecutiveFailures");
  const events = readShiftEvents(stateDir, "night-verifyfail");
  assert.ok(events.some((e) => e.action === "verification-completed" && e.result === "failed"));
});

test("E2.1 a shift with zero successful cycles cannot complete successfully", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  let sonarCalls = 0;
  const okSonar = services.readSonar;
  services.readSonar = async (sha) => {
    sonarCalls += 1;
    if (sonarCalls === 1) return okSonar(sha);
    throw new Error("Sonar unavailable");
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-allfail",
    durationMs: 20 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "failed");
  assert.equal(state.counters.successfulCycles, 0);
  assert.equal(state.lastSuccessfulActivityAt, null);
});

test("E2.1 failed final health check persists degraded terminal status", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  const okSonar = services.readSonar;
  services.readSonar = async (sha) => {
    if (clock.t >= T0 + 30 * 60000) throw new Error("Sonar down at final health check");
    return okSonar(sha);
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-health",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed-degraded");
  assert.equal(state.finalHealth.result, "failed");
  assert.equal(state.lastError.code, "gate_failed");
});

test("E2.1 unresolved claimed child at the deadline is reconciled without new paid work", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock, survivors: [survivorA] });
  services.runChild = async () => { throw new Error("simulated crash before child startup persisted"); };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-deadline",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(counters.worker, 0);
  const queue = loadShiftQueue({ stateDir, shiftId: "night-deadline", sourceSha: state.sourceSha, runnerRevision: state.runnerRevision });
  assert.equal(queue.items[0].status, "held", "unstarted claim held at deadline, never launched past the end");
  assert.equal(queue.items.some((i) => i.status === "in_progress"), false);
  assert.equal(state.status, "failed", "zero successful cycles cannot complete successfully");
});

test("E2.1 a missing previously initialized queue is a recovery-required failure, never recreated", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  let sleeps = 0;
  const flakySleep = async (ms) => {
    sleeps += 1;
    if (sleeps === 1) throw new Error("simulated process kill");
    clock.t += ms;
  };
  await assert.rejects(createAndRunShift({
    stateDir, root, shiftId: "night-lostqueue",
    durationMs: 30 * 60000, intervalMs: 10 * 60000,
    services: { ...services, sleep: flakySleep },
  }), /simulated process kill/);
  const queuePath = join(stateDir, "shifts", "night-lostqueue", "queue.json");
  rmSync(queuePath);
  const resumed = await resumeShift({ stateDir, root, shiftId: "night-lostqueue", services });
  assert.equal(resumed.state.status, "failed");
  assert.equal(resumed.state.lastError.code, "recovery_required");
  assert.equal(existsSync(queuePath), false, "lost queue was never silently recreated");
});

test("E2.1 stale activeChildRunId from a finalized child is cleared on resume", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  let sleeps = 0;
  const flakySleep = async (ms) => {
    sleeps += 1;
    if (sleeps === 1) throw new Error("simulated process kill");
    clock.t += ms;
  };
  await assert.rejects(createAndRunShift({
    stateDir, root, shiftId: "night-stale",
    durationMs: 20 * 60000, intervalMs: 10 * 60000,
    services: { ...services, sleep: flakySleep },
  }), /simulated process kill/);
  const statePath = shiftStatePath(stateDir, "night-stale");
  const queue = JSON.parse(readFileSync(join(stateDir, "shifts", "night-stale", "queue.json"), "utf8"));
  const provedChild = queue.items.find((i) => i.status === "proved").childRunId;
  const seeded = JSON.parse(readFileSync(statePath, "utf8"));
  seeded.activeChildRunId = provedChild;
  writeFileSync(statePath, `${JSON.stringify(seeded, null, 2)}\n`);
  const resumed = await resumeShift({ stateDir, root, shiftId: "night-stale", services });
  assert.equal(resumed.state.status, "completed");
  assert.equal(resumed.state.activeChildRunId, null, "stale active child cleared from durable queue evidence");
});

test("E2.1 a five-minute shift with a thirty-minute interval ends at five minutes", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-short",
    durationMs: 5 * 60000, intervalMs: 30 * 60000, services,
  });
  assert.equal(state.status, "completed");
  assert.equal(state.counters.cyclesCompleted, 1);
  assert.equal(Date.parse(state.completedAt) - Date.parse(state.startedAt), 5 * 60000);
});

test("E2.1 graceful interruption during sleep stops promptly and stays resumable", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  const startedReal = Date.now();
  const pending = createAndRunShift({
    stateDir, root, shiftId: "night-sigint",
    durationMs: 60 * 60000, intervalMs: 30 * 60000,
    services: { ...services, sleep: undefined },
  });
  // Emit repeatedly: the handler is registered only after initialization,
  // so early signals must not be lost.
  const signalTimer = setInterval(() => process.emit("SIGINT"), 200);
  let state;
  try {
    state = await pending;
  } finally {
    clearInterval(signalTimer);
  }
  assert.equal(state.status, "running", "graceful stop leaves the shift resumable, not completed");
  assert.ok(Date.now() - startedReal < 20000, "interruption during sleep was prompt");
  const events = readShiftEvents(stateDir, "night-sigint");
  assert.ok(events.some((e) => e.action === "shift-interrupted"));
});

test("E2.1 changed Sonar findings with unchanged gate/coverage report as changed", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  let sonarCalls = 0;
  const okSonar = services.readSonar;
  services.readSonar = async (sha) => {
    const result = await okSonar(sha);
    sonarCalls += 1;
    return { ...result, issues: [{ rule: "r1", component: "src/gate.js", line: sonarCalls <= 3 ? 1 : 9 }] };
  };
  await createAndRunShift({
    stateDir, root, shiftId: "night-findings",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services,
  });
  const events = readShiftEvents(stateDir, "night-findings");
  assert.ok(events.some((e) => e.action === "monitoring-completed" && e.result === "changed"), "findings-only change is not reported as no-change");
});

test("E2.1 elapsed time freezes at completedAt for terminal shifts", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-frozen",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed");
  const aDayLater = () => new Date(Date.parse(state.completedAt) + 24 * 3600000).toISOString();
  const { lines } = getShiftStatus({ stateDir, shiftId: "night-frozen", now: aDayLater });
  assert.ok(lines.some((l) => l.includes("elapsed: 10m")), lines.join(" | "));
  assert.ok(lines.some((l) => l.includes("remaining: 0m")));
});

test("E2.1 repeated terminal resume appends no events and changes no evidence", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock });
  await createAndRunShift({
    stateDir, root, shiftId: "night-idem2",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  const statePath = shiftStatePath(stateDir, "night-idem2");
  const eventsPath = shiftEventsPath(stateDir, "night-idem2");
  const before = readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8");
  const workerBefore = counters.worker;
  const first = await resumeShift({ stateDir, root, shiftId: "night-idem2", services });
  const second = await resumeShift({ stateDir, root, shiftId: "night-idem2", services });
  assert.equal(first.outcome, "already-completed");
  assert.equal(second.outcome, "already-completed");
  assert.equal(readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8"), before, "terminal evidence byte-for-byte unchanged");
  assert.equal(counters.worker, workerBefore);
});

test("E2.2 monitoring verifies only the successfulAttempt witness, never a rejected attempt", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  const witnessAttempt1 = WITNESS
    .replace("fixture allows the request", "attempt one replay failure")
    .replace('{"allowed":true,"reason":"ok"}', '{"allowed":false,"reason":"ok"}');
  const witnessAttempt2 = WITNESS.replace("fixture allows the request", "attempt two verified witness");
  let workerCalls = 0;
  services.worker = async ({ scratchDir, task }) => {
    workerCalls += 1;
    const name = /witness-\d+-\d+\.test\.js/.exec(task)?.[0] ?? `witness-1-${COLUMN}.test.js`;
    writeFileSync(join(scratchDir, "test", name), workerCalls === 1 ? witnessAttempt1 : witnessAttempt2);
    return { status: "succeeded", tirionOutcome: "completed", exitCode: 0 };
  };
  const monitoredContents = [];
  const witnessRelative = join("test", `witness-1-${COLUMN}.test.js`);
  services.cleanSuite = (dir) => {
    const witnessPath = join(dir, witnessRelative);
    if (existsSync(witnessPath)) monitoredContents.push(readFileSync(witnessPath, "utf8"));
    return existsSync(witnessPath) ? 2 : 1;
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-attempt2",
    durationMs: 20 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed");
  assert.equal(state.counters.proved, 1);
  assert.equal(workerCalls, 2);
  const monitored = monitoredContents.join("\n");
  assert.ok(monitored.includes("attempt two verified witness"), "monitoring used attempt 2");
  assert.ok(!monitored.includes("attempt one replay failure"), "rejected attempt 1 was never used for monitoring");
  const events = readShiftEvents(stateDir, "night-attempt2");
  assert.ok(events.some((e) => e.action === "verification-completed" && e.result === "passed"));
});

test("E2.2 deadline reconciliation makes zero model and worker calls for a pre-Scout checkpoint", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock, survivors: [survivorA] });
  let modelCalls = 0;
  let resumeCalls = 0;
  let childResult = null;
  const progressDir = mkdtempSync(join(tmpdir(), "nw-e22-progress-"));
  t.after(() => rmSync(progressDir, { recursive: true, force: true, maxRetries: 3 }));
  const progress = join(progressDir, "progress.log");
  const countingProvider = new EchoModelProvider();
  countingProvider.generate = async (request) => {
    modelCalls += 1;
    return { content: request?.agent?.id === "scout" ? "BEHAVIOR: fixture allows requests" : "VERDICT: ACCEPT\nREASON: The boolean changes." };
  };
  services.providerRegistry = new ProviderRegistry().register(countingProvider);
  services.resumeChild = async (...args) => {
    resumeCalls += 1;
    return resumeOnce(...args);
  };
  services.runChild = async (childRunId, childRoot, overrides) => {
    childResult = spawnSync(process.execPath, [
      CHILD, "interrupt-before-scout-targeted", childRoot, childRunId, progress,
      overrides.targetWork.sourceSha, overrides.targetWork.runnerRevision, overrides.targetWork.fingerprint,
    ], { encoding: "utf8", timeout: 60000 });
    throw new Error("simulated scheduler crash after pre-Scout child interruption");
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-deadline-prescout",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.ok(childResult.signal === "SIGKILL" || (childResult.signal === null && childResult.status === 1),
    `pre-Scout child should terminate abruptly, got status=${childResult.status} signal=${childResult.signal}`);
  const progressLines = readFileSync(progress, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(progressLines.filter((l) => l === "provider:scout").length, 1, "genuine child was interrupted during its first Scout call");
  assert.equal(resumeCalls, 0, "deadline reconciliation did not resume execution");
  assert.equal(modelCalls, 0, "deadline reconciliation made zero model calls");
  assert.equal(counters.worker, 0, "deadline reconciliation made zero Tirion invocations");
  const queue = loadShiftQueue({ stateDir, shiftId: "night-deadline-prescout", sourceSha: state.sourceSha, runnerRevision: state.runnerRevision });
  assert.equal(queue.items[0].status, "held");
  assert.equal(queue.items.some((i) => i.status === "in_progress"), false);
  assert.equal(state.status, "failed", "zero successful cycles cannot complete successfully");
});

test("E2.2 missing terminal events are recovered exactly once with original timestamps", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  const completed = await createAndRunShift({
    stateDir, root, shiftId: "night-terminal-event",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(completed.status, "completed");
  const statePath = shiftStatePath(stateDir, "night-terminal-event");
  const eventsPath = shiftEventsPath(stateDir, "night-terminal-event");
  const withoutTerminal = readFileSync(eventsPath, "utf8").trim().split("\n")
    .filter((line) => JSON.parse(line).action !== "shift-completed");
  writeFileSync(eventsPath, `${withoutTerminal.join("\n")}\n`);
  const stateBefore = readFileSync(statePath, "utf8");
  const first = await resumeShift({ stateDir, root, shiftId: "night-terminal-event", services });
  assert.equal(first.outcome, "already-completed");
  assert.equal(readFileSync(statePath, "utf8"), stateBefore, "terminal state and completedAt are unchanged");
  const recoveredEvents = readShiftEvents(stateDir, "night-terminal-event");
  const terminalEvents = recoveredEvents.filter((e) => e.action === "shift-completed");
  assert.equal(terminalEvents.length, 1, "missing terminal event recovered exactly once");
  assert.equal(terminalEvents[0].result, "completed");
  assert.equal(terminalEvents[0].ts, completed.completedAt, "original completion timestamp preserved");
  const recoveredBytes = readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8");
  const second = await resumeShift({ stateDir, root, shiftId: "night-terminal-event", services });
  assert.equal(second.outcome, "already-completed");
  assert.equal(readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8"), recoveredBytes, "second terminal resume changes no evidence");
  assert.equal(readShiftEvents(stateDir, "night-terminal-event").filter((e) => e.action === "shift-completed").length, 1);

  const failedClock = new FakeClock();
  const failedServices = makeServices({ clock: failedClock, gate: "ERROR" }).services;
  const failed = await createAndRunShift({
    stateDir, root, shiftId: "night-terminal-failed",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services: failedServices,
  });
  assert.equal(failed.status, "failed");
  const failedEventsPath = shiftEventsPath(stateDir, "night-terminal-failed");
  const failedWithoutTerminal = readFileSync(failedEventsPath, "utf8").trim().split("\n")
    .filter((line) => JSON.parse(line).action !== "shift-failed");
  writeFileSync(failedEventsPath, `${failedWithoutTerminal.join("\n")}\n`);
  const failedResume = await resumeShift({ stateDir, root, shiftId: "night-terminal-failed", services: failedServices });
  assert.equal(failedResume.outcome, "already-failed");
  const failedTerminal = readShiftEvents(stateDir, "night-terminal-failed")
    .filter((e) => e.action === "shift-failed");
  assert.equal(failedTerminal.length, 1);
  assert.equal(failedTerminal[0].result, "gate-failed");
  assert.equal(failedTerminal[0].ts, failed.completedAt);
});

test("E2.3 zero-success shifts emit exactly one shift-failed terminal event, including legacy evidence", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock });
  const okSonar = services.readSonar;
  let sonarCalls = 0;
  services.readSonar = async (sha) => {
    sonarCalls += 1;
    if (sonarCalls === 1) return okSonar(sha);
    throw new Error("Sonar unavailable");
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-zero-success",
    durationMs: 20 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "failed");
  assert.equal(state.counters.successfulCycles, 0);
  const eventsPath = shiftEventsPath(stateDir, "night-zero-success");
  const statePath = shiftStatePath(stateDir, "night-zero-success");
  const terminalEvents = () => readShiftEvents(stateDir, "night-zero-success")
    .filter((e) => e.action === "shift-completed" || e.action === "shift-failed");
  assert.equal(terminalEvents().length, 1, "exactly one terminal event");
  assert.equal(terminalEvents()[0].action, "shift-failed");
  assert.equal(terminalEvents()[0].result, state.lastError.code);
  assert.equal(terminalEvents()[0].ts, state.completedAt);
  const beforeResume = readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8");
  await resumeShift({ stateDir, root, shiftId: "night-zero-success", services });
  assert.equal(readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8"), beforeResume);
  assert.equal(terminalEvents().length, 1);

  // Pre-E2.3 evidence compatibility: the same failed shift recorded its
  // terminal event as shift-completed/result=failed. Recovery must
  // recognize that terminal evidence instead of appending a second one.
  const legacyLines = readFileSync(eventsPath, "utf8").trim().split("\n").map((line) => {
    const entry = JSON.parse(line);
    return entry.action === "shift-failed"
      ? JSON.stringify({ ...entry, action: "shift-completed", result: "failed" })
      : line;
  });
  writeFileSync(eventsPath, `${legacyLines.join("\n")}\n`);
  const legacyBefore = readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8");
  await resumeShift({ stateDir, root, shiftId: "night-zero-success", services });
  assert.equal(readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8"), legacyBefore);
  assert.equal(terminalEvents().length, 1);
  assert.equal(terminalEvents()[0].action, "shift-completed");
  assert.equal(terminalEvents()[0].result, "failed");
});

test("E2.3 a partially written trailing event is reconciled before terminal recovery", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  const completed = await createAndRunShift({
    stateDir, root, shiftId: "night-partial-terminal",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(completed.status, "completed");
  const statePath = shiftStatePath(stateDir, "night-partial-terminal");
  const eventsPath = shiftEventsPath(stateDir, "night-partial-terminal");
  const completeLines = readFileSync(eventsPath, "utf8").trim().split("\n")
    .filter((line) => JSON.parse(line).action !== "shift-completed");
  const completeEvents = completeLines.map((line) => JSON.parse(line));
  const partial = `{"seq":${completeLines.length + 1},"ts":"${completed.completedAt}","action":"shift-com`;
  writeFileSync(eventsPath, `${completeLines.join("\n")}\n${partial}`);
  const stateBefore = readFileSync(statePath, "utf8");
  const resumed = await resumeShift({ stateDir, root, shiftId: "night-partial-terminal", services });
  assert.equal(resumed.outcome, "already-completed");
  assert.equal(readFileSync(statePath, "utf8"), stateBefore, "terminal state and completedAt unchanged");
  const rawLines = readFileSync(eventsPath, "utf8").split("\n").filter((l) => l.trim() !== "");
  const parsed = rawLines.map((line) => JSON.parse(line));
  assert.deepEqual(parsed.slice(0, completeEvents.length), completeEvents, "all complete records preserved exactly");
  assert.deepEqual(parsed.map((e) => e.seq), parsed.map((_, i) => i + 1), "sequence remains contiguous");
  const terminal = parsed.filter((e) => e.action === "shift-completed" || e.action === "shift-failed");
  assert.equal(terminal.length, 1, "exactly one valid terminal event");
  assert.equal(terminal[0].action, "shift-completed");
  assert.equal(terminal[0].result, "completed");
  assert.equal(terminal[0].ts, completed.completedAt);
  const recoveredBytes = readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8");
  await resumeShift({ stateDir, root, shiftId: "night-partial-terminal", services });
  assert.equal(readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8"), recoveredBytes, "subsequent resume is byte-for-byte idempotent");
});

test("E2.3 corruption in an earlier event record is refused without discarding evidence", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  await createAndRunShift({
    stateDir, root, shiftId: "night-earlier-corrupt",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  const statePath = shiftStatePath(stateDir, "night-earlier-corrupt");
  const eventsPath = shiftEventsPath(stateDir, "night-earlier-corrupt");
  const lines = readFileSync(eventsPath, "utf8").trim().split("\n")
    .filter((line) => JSON.parse(line).action !== "shift-completed");
  lines[1] = "{\"seq\":2,\"action\":";
  writeFileSync(eventsPath, `${lines.join("\n")}\n`);
  const before = readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8");
  await assert.rejects(
    resumeShift({ stateDir, root, shiftId: "night-earlier-corrupt", services }),
    /Corrupt shift event log.*line 2/,
  );
  assert.equal(readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8"), before, "corrupt earlier evidence preserved untouched");
});

test("E2.4 a parseable trailing record with the wrong seq is rejected and preserved, not truncated", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  const completed = await createAndRunShift({
    stateDir, root, shiftId: "night-wrong-seq-trailing",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(completed.status, "completed");
  const statePath = shiftStatePath(stateDir, "night-wrong-seq-trailing");
  const eventsPath = shiftEventsPath(stateDir, "night-wrong-seq-trailing");
  const completeLines = readFileSync(eventsPath, "utf8").trim().split("\n")
    .filter((line) => JSON.parse(line).action !== "shift-completed");
  const wrongSeqRecord = JSON.stringify({
    seq: 999,
    ts: completed.completedAt,
    elapsedMs: 600000,
    shiftId: "night-wrong-seq-trailing",
    cycle: completed.currentCycle,
    action: "shift-completed",
    result: "completed",
  });
  writeFileSync(eventsPath, `${completeLines.join("\n")}\n${wrongSeqRecord}`);
  const before = readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8");
  await assert.rejects(
    resumeShift({ stateDir, root, shiftId: "night-wrong-seq-trailing", services }),
    /Corrupt shift event log.*trailing record.*seq 999, expected 13/,
  );
  assert.equal(readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8"), before, "missequenced trailing record preserved byte-for-byte");
});

test("E2.4 existing terminal evidence does not bypass earlier-record validation", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  await createAndRunShift({
    stateDir, root, shiftId: "night-terminal-corrupt-history",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  const statePath = shiftStatePath(stateDir, "night-terminal-corrupt-history");
  const eventsPath = shiftEventsPath(stateDir, "night-terminal-corrupt-history");
  const lines = readFileSync(eventsPath, "utf8").trim().split("\n");
  assert.equal(JSON.parse(lines.at(-1)).action, "shift-completed", "terminal event present before corruption");
  lines[1] = "{\"seq\":2,\"action\":";
  writeFileSync(eventsPath, `${lines.join("\n")}\n`);
  const before = readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8");
  await assert.rejects(
    resumeShift({ stateDir, root, shiftId: "night-terminal-corrupt-history", services }),
    /Corrupt shift event log.*line 2/,
  );
  assert.equal(readFileSync(statePath, "utf8") + readFileSync(eventsPath, "utf8"), before, "malformed history reported without rewriting evidence");
});

test("E3 Omega request budget exhaustion transitions to monitoring-only without more paid calls", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock });
  let modelCalls = 0;
  installProvider(services, async (request) => { modelCalls += 1; return providerContent(request); });
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-omega-budget",
    durationMs: 20 * 60000, intervalMs: 10 * 60000, maxOmegaRequests: 2, services,
  });
  assert.equal(state.counters.omegaRequests, 2);
  assert.equal(modelCalls, 2, "only Scout and Examiner for the first child fired");
  assert.equal(counters.worker, 1);
  assert.equal(state.executionMode, "monitoring-only");
  assert.equal(state.status, "completed-degraded");
  const queue = loadShiftQueue({ stateDir, shiftId: "night-omega-budget", sourceSha: state.sourceSha, runnerRevision: state.runnerRevision });
  assert.equal(queue.items.find((i) => i.fingerprint === fingerprintA).status, "proved");
  assert.equal(queue.items.find((i) => i.fingerprint === fingerprintB).status, "pending", "unattempted work preserved, not fabricated or held");
  const events = readShiftEvents(stateDir, "night-omega-budget");
  assert.ok(events.some((e) => e.action === "execution-mode-changed" && e.result === "local_budget_exhausted"));
  const status = getShiftStatus({ stateDir, shiftId: "night-omega-budget", now: clock.now });
  assert.ok(status.lines.some((l) => l.includes("omega requests: 2 of 2 (remaining 0)")));
  assert.ok(status.lines.some((l) => l.includes("execution mode: monitoring-only")));
});

test("E3 transient provider failure retries within budget and succeeds; missing usage stays unavailable", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock, survivors: [survivorA] });
  let modelCalls = 0;
  installProvider(services, async (request) => {
    modelCalls += 1;
    if (modelCalls === 1) throw Object.assign(new Error("temporary upstream failure NVIDIA_API_KEY=synthetic-sentinel"), { status: 503 });
    return providerContent(request);
  });
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-retry-success",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(modelCalls, 3, "failed Scout attempt, Scout retry, Examiner");
  assert.equal(state.counters.omegaRequests, 3);
  assert.equal(state.counters.providerRetries, 1);
  assert.equal(state.counters.proved, 1);
  assert.equal(counters.worker, 1);
  assert.equal(state.provider.status, "available");
  assert.equal(state.usage.reportedRequests, 0);
  assert.equal(state.usage.costUsd, null, "missing cost information is never fabricated");
  assert.equal(state.usage.promptTokens, null);
  const persisted = readFileSync(shiftStatePath(stateDir, "night-retry-success"), "utf8")
    + readFileSync(shiftEventsPath(stateDir, "night-retry-success"), "utf8");
  assert.ok(!persisted.includes("synthetic-sentinel"));
});

test("E3 persistent rate limiting is bounded to two retries, then monitoring-only with no paid calls", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock });
  let modelCalls = 0;
  installProvider(services, async () => {
    modelCalls += 1;
    throw Object.assign(new Error("rate limit exceeded NVIDIA_API_KEY=synthetic-sentinel"), { status: 429 });
  });
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-rate-limited",
    durationMs: 30 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(modelCalls, 3, "initial attempt plus at most two retries");
  assert.equal(state.counters.providerRetries, 2);
  assert.equal(state.executionMode, "monitoring-only");
  assert.equal(state.provider.status, "unavailable");
  assert.equal(state.provider.reasonCode, "provider_rate_limited");
  assert.equal(counters.worker, 0);
  const queue = loadShiftQueue({ stateDir, shiftId: "night-rate-limited", sourceSha: state.sourceSha, runnerRevision: state.runnerRevision });
  assert.equal(queue.items.find((i) => i.fingerprint === fingerprintA).status, "held");
  assert.equal(queue.items.find((i) => i.fingerprint === fingerprintB).status, "pending");
  const persisted = readFileSync(shiftStatePath(stateDir, "night-rate-limited"), "utf8")
    + readFileSync(shiftEventsPath(stateDir, "night-rate-limited"), "utf8");
  assert.ok(!persisted.includes("synthetic-sentinel"));
  assert.ok(readShiftEvents(stateDir, "night-rate-limited").some((e) => e.action === "monitoring-completed"));
});

test("E3 authentication and quota failures are never retried", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  for (const [shiftId, failure, reasonCode] of [
    ["night-auth", Object.assign(new Error("invalid API key synthetic-sentinel"), { status: 401 }), "authentication_failed"],
    ["night-quota", Object.assign(new Error("quota exhausted synthetic-sentinel"), { status: 402 }), "provider_quota_exhausted"],
  ]) {
    const clock = new FakeClock();
    const { services, counters } = makeServices({ clock, survivors: [survivorA] });
    let modelCalls = 0;
    installProvider(services, async () => { modelCalls += 1; throw failure; });
    const state = await createAndRunShift({
      stateDir, root, shiftId,
      durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
    });
    assert.equal(modelCalls, 1, `${reasonCode} must not retry`);
    assert.equal(state.counters.providerRetries, 0);
    assert.equal(state.executionMode, "monitoring-only");
    assert.equal(state.provider.reasonCode, reasonCode);
    assert.equal(counters.worker, 0);
    const persisted = readFileSync(shiftStatePath(stateDir, shiftId), "utf8")
      + readFileSync(shiftEventsPath(stateDir, shiftId), "utf8");
    assert.ok(!persisted.includes("synthetic-sentinel"));
  }
});

test("E3 deadline during provider backoff prevents the retry from firing", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  let modelCalls = 0;
  installProvider(services, async () => {
    modelCalls += 1;
    throw Object.assign(new Error("temporary server error"), { status: 503 });
  });
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-backoff-deadline",
    durationMs: 1000, intervalMs: 1000, services,
  });
  assert.equal(modelCalls, 1, "retry would cross the planned end, so it never fired");
  assert.equal(state.counters.providerRetries, 0);
  assert.equal(state.executionMode, "monitoring-only");
  assert.equal(state.provider.reasonCode, "temporary_server_error");
});

test("E3 monetary budget uses reliable pricing before firing and reports actual cost", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock, survivors: [survivorA] });
  let modelCalls = 0;
  installProvider(services, async (request) => {
    modelCalls += 1;
    return { ...providerContent(request), usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.6 } };
  });
  services.costOfRequest = () => 0.6;
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-money-budget",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, maxCostUsd: 1, services,
  });
  assert.equal(modelCalls, 1, "second request refused before firing: 0.6 reported + 0.6 estimated > 1.0");
  assert.equal(counters.worker, 0);
  assert.equal(state.usage.costUsd, 0.6);
  assert.equal(state.usage.reportedRequests, 1);
  assert.equal(state.usage.promptTokens, 10);
  assert.equal(state.provider.reasonCode, "monetary_budget_exhausted");
  assert.equal(state.executionMode, "monitoring-only");
});

test("E3 Omega budget persists across restart and finished-checkpoint reuse consumes no request", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services, counters } = makeServices({ clock, survivors: [survivorA] });
  let modelCalls = 0;
  installProvider(services, async (request) => { modelCalls += 1; return providerContent(request); });
  let crashed = false;
  services.runChild = async (childRunId, childRoot, overrides) => {
    const code = await runOnce(childRunId, childRoot, overrides);
    if (!crashed) {
      crashed = true;
      const eventsFile = join(stateDir, childRunId, "events.jsonl");
      const lines = readFileSync(eventsFile, "utf8").trim().split("\n")
        .filter((l) => JSON.parse(l).action !== "decision");
      writeFileSync(eventsFile, `${lines.join("\n")}\n`);
      throw new Error("simulated crash before queue finalization");
    }
    return code;
  };
  const state = await createAndRunShift({
    stateDir, root, shiftId: "night-budget-restart",
    durationMs: 20 * 60000, intervalMs: 10 * 60000, services,
  });
  assert.equal(state.status, "completed");
  assert.equal(modelCalls, 2, "finished-checkpoint resume made no new model requests");
  assert.equal(state.counters.omegaRequests, 2, "reservations persisted across the crash/restart cycle");
  assert.equal(counters.worker, 1, "receipt reuse invoked no additional Tirion attempt");
  assert.equal(state.counters.tirionAttempts, 1);
});

test("E3 pre-E3 shift state loads with durable defaults and remains read-only via status", async (t) => {
  const { root, stateDir } = fixtureRepo(t);
  const clock = new FakeClock();
  const { services } = makeServices({ clock, survivors: [survivorA] });
  await createAndRunShift({
    stateDir, root, shiftId: "night-legacy-state",
    durationMs: 10 * 60000, intervalMs: 10 * 60000, services,
  });
  const statePath = shiftStatePath(stateDir, "night-legacy-state");
  const legacy = JSON.parse(readFileSync(statePath, "utf8"));
  delete legacy.limits;
  delete legacy.executionMode;
  delete legacy.provider;
  delete legacy.usage;
  delete legacy.counters.omegaRequests;
  delete legacy.counters.providerRetries;
  writeFileSync(statePath, `${JSON.stringify(legacy, null, 2)}\n`);
  const before = readFileSync(statePath, "utf8");
  const status = getShiftStatus({ stateDir, shiftId: "night-legacy-state", now: clock.now });
  assert.equal(status.state.executionMode, "paid");
  assert.equal(status.state.limits.maxOmegaRequests, 12);
  assert.equal(status.state.counters.omegaRequests, 0);
  assert.ok(status.lines.some((l) => l.includes("omega requests: 0 of 12")));
  assert.ok(status.lines.some((l) => l.includes("costUsd=Unavailable")));
  assert.equal(readFileSync(statePath, "utf8"), before, "status did not rewrite legacy state");
  const resumed = await resumeShift({ stateDir, root, shiftId: "night-legacy-state", services });
  assert.equal(resumed.outcome, "already-completed");
  assert.equal(readFileSync(statePath, "utf8"), before, "terminal resume did not rewrite legacy state");
});
