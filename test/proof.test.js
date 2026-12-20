import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMutation, cleanSuite, confirmKill, prepareSnapshot, replayWitness, scanSnapshot } from "../src/mutation/proof.js";

const SRC = "export function add(a, b) { return a + b; }\n";
const COL = SRC.indexOf("+") + 1;
const SURVIVOR = { file: "src/gate.js", status: "Survived", original: "+", replacement: "-",
  startPos: { line: 1, column: COL }, endPos: { line: 1, column: COL + 1 } };
const WITNESS = 'import assert from "node:assert/strict";import { test } from "node:test";import { add } from "../src/gate.js";test("adds", () => assert.equal(add(2, 3), 5));\n';
const FAKE_STRYKER = `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const cfg = JSON.parse(readFileSync("fixture.json", "utf8"));
const source = cfg.source ?? readFileSync("src/gate.js", "utf8");
const col = source.indexOf("+") + 1;
const mutant = { id: "0", mutatorName: "BinaryOperator", replacement: "-", status: cfg.status ?? "Killed", location: { start: { line: 1, column: col }, end: { line: 1, column: col + 1 } } };
const report = { files: { "src/gate.js": { source, mutants: [mutant] } } };
mkdirSync("reports/mutation", { recursive: true });
writeFileSync("reports/mutation/mutation.json", JSON.stringify(report));
`;

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "nw-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("applyMutation applies a one-line survivor and rejects drift", () => {
  assert.match(applyMutation(SRC, SURVIVOR), /return a - b;/);
  const bad = [
    { ...SURVIVOR, status: "Killed" }, { ...SURVIVOR, file: "src/other.js" },
    { ...SURVIVOR, replacement: "+" }, { ...SURVIVOR, endPos: { line: 2, column: 1 } },
    { ...SURVIVOR, startPos: { line: 1, column: COL + 1 }, endPos: { line: 1, column: COL + 2 } },
  ];
  for (const survivor of bad) assert.throws(() => applyMutation(SRC, survivor), /single-line|no longer matches/);
});

test("confirmKill requires exactly the same mutant, now killed", () => {
  const survivor = { fingerprint: "f", original: "+" };
  const killed = { fingerprint: "f", original: "+", status: "Killed" };
  assert.doesNotThrow(() => confirmKill({ mutations: [killed] }, survivor));
  const bad = [[], [killed, killed], [{ ...killed, original: "-" }], [{ ...killed, status: "Survived" }]];
  for (const mutations of bad) assert.throws(() => confirmKill({ mutations }, survivor), /same surviving mutation/);
});

test("cleanSuite rejects an empty suite, then counts a real pass", (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  assert.throws(() => cleanSuite(dir), /No passing tests/);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "src/gate.js"), SRC);
  writeFileSync(join(dir, "test/sample.test.js"), WITNESS);
  assert.equal(cleanSuite(dir), 1);
});

test("replayWitness passes on original and fails only by assertion on the mutant", (t) => {
  const evidence = { source: SRC, survivor: SURVIVOR };
  const out = replayWitness(tmp(t), evidence, "test/witness.test.js", WITNESS);
  assert.match(out, /# fail 1/);
  const weak = WITNESS.replace("add(2, 3), 5", "add(0, 0), 0");
  assert.throws(() => replayWitness(tmp(t), evidence, "test/witness.test.js", weak), /Witness must fail by assertion/);
});

function snapshotDir(t, cfg) {
  const dir = tmp(t);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "node_modules/@stryker-mutator/core/bin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "src/gate.js"), SRC);
  writeFileSync(join(dir, "fixture.json"), JSON.stringify(cfg));
  writeFileSync(join(dir, "node_modules/@stryker-mutator/core/bin/stryker.js"), FAKE_STRYKER);
  return dir;
}

test("scanSnapshot returns parsed mutants and stores raw output on a source match", (t) => {
  const dir = snapshotDir(t, {});
  const parsed = scanSnapshot(dir, join(dir, "saved.json"));
  assert.deepEqual([parsed.counts.total, parsed.counts.Killed, parsed.survivors.length], [1, 1, 0]);
  assert.equal(JSON.parse(readFileSync(join(dir, "saved.json"), "utf8")).files["src/gate.js"].source, SRC);
});

test("scanSnapshot rejects source mismatch, holds, and Pending mutants", (t) => {
  const cases = [
    [{ source: SRC.replace("+", "-") }, /Stryker source mismatch/],
    [{ status: "Timeout" }, /Incomplete mutation run/],
    [{ status: "Pending" }, /Incomplete mutation run/],
  ];
  for (const [cfg, pattern] of cases) {
    const dir = snapshotDir(t, cfg);
    assert.throws(() => scanSnapshot(dir, join(dir, "saved.json")), pattern);
  }
});

test("prepareSnapshot refuses an unknown sha and creates nothing", (t) => {
  const root = tmp(t);
  const dest = join(root, "snap");
  assert.throws(() => prepareSnapshot(root, dest, "0".repeat(40)), /Snapshot failed|Process interrupted/);
  assert.equal(existsSync(dest), false);
});
