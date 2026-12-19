import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMutationReport } from "../src/mutation/parse.js";
import { mutatorWeight, rankSurvivors, selectSurvivor } from "../src/mutation/rank.js";

// Synthetic Stryker-shaped fixture for parser/ranking unit tests only.
// These objects are test inputs, never presented as genuine scan results;
// live numbers come only from `npm run scan` (reports/mutation/mutation.json).

function fixtureReport() {
  return {
    schemaVersion: "1.0",
    files: {
      "src/gate.js": {
        language: "js",
        source: "if (actual !== expected) {\n  return false;\n}\n",
        mutations: [
          {
            id: "0",
            status: "Killed",
            mutator: "EqualityOperator",
            sourceFilePath: "src/gate.js",
            startPos: { line: 1, column: 12 },
            endPos: { line: 1, column: 14 },
            replacement: "===",
            lineNumber: 1,
            columnNumber: 12,
          },
          {
            id: "1",
            status: "Survived",
            mutator: "ConditionalExpression",
            sourceFilePath: "src/gate.js",
            startPos: { line: 1, column: 1 },
            endPos: { line: 1, column: 28 },
            replacement: "true",
            lineNumber: 1,
            columnNumber: 1,
          },
          {
            id: "2",
            status: "Survived",
            mutator: "StringLiteral",
            sourceFilePath: "src/gate.js",
            startPos: { line: 2, column: 10 },
            endPos: { line: 2, column: 17 },
            replacement: '""',
            lineNumber: 2,
            columnNumber: 10,
          },
          {
            id: "3",
            status: "NoCoverage",
            mutator: "UnaryOperator",
            sourceFilePath: "src/gate.js",
            startPos: { line: 2, column: 3 },
            endPos: { line: 2, column: 9 },
            replacement: "",
            lineNumber: 2,
            columnNumber: 3,
          },
          {
            id: "4",
            status: "Timeout",
            mutator: "BinaryOperator",
            sourceFilePath: "src/gate.js",
            startPos: { line: 1, column: 5 },
            endPos: { line: 1, column: 6 },
            replacement: "+",
            lineNumber: 1,
            columnNumber: 5,
          },
        ],
      },
    },
  };
}

test("parser classifies statuses and computes counts/score from a Stryker-shaped report", () => {
  const parsed = parseMutationReport(fixtureReport());
  assert.equal(parsed.counts.total, 5);
  assert.equal(parsed.counts.Killed, 1);
  assert.equal(parsed.survivors.length, 2);
  assert.equal(parsed.noCoverage.length, 1);
  assert.equal(parsed.holds.length, 1);
  assert.equal(parsed.holds[0].status, "Timeout");
  // mutation-testing-metrics: detected = Killed + Timeout = 2;
  // valid = detected + Survived + NoCoverage = 5 (NoCoverage counts undetected).
  assert.equal(parsed.mutationScore, 0.4);
  assert.equal(parsed.mutationScoreBasedOnCoveredCode, 0.5);
  assert.equal(parsed.totalDetected, 2);
  assert.equal(parsed.totalValid, 5);
  assert.equal(parsed.totalInvalid, 0);
  const conditional = parsed.survivors.find((s) => s.mutator === "ConditionalExpression");
  assert.equal(conditional.file, "src/gate.js");
  assert.equal(conditional.original, "if (actual !== expected) {");
  assert.match(conditional.fingerprint, /^src\/gate\.js:1:1:1:28:ConditionalExpression:/);
});

test("parser rejects malformed reports instead of summarizing them", () => {
  assert.throws(() => parseMutationReport(null), /Invalid mutation report/);
  assert.throws(() => parseMutationReport({}), /Invalid mutation report: missing or invalid 'files'/);
  assert.throws(() => parseMutationReport({ files: [] }), /Invalid mutation report/);
  assert.throws(() => parseMutationReport({ files: { "a.js": {} } }), /mutants must be an array/);
  assert.throws(
    () => parseMutationReport({ files: { "a.js": { mutations: [{ mutator: "X" }] } } }),
    /missing a status|missing startPos/,
  );
});

test("parser handles an empty mutations array honestly (score NaN, no survivors)", () => {
  const parsed = parseMutationReport({ files: { "src/gate.js": { mutations: [] } } });
  assert.equal(parsed.counts.total, 0);
  // Mirrors mutation-testing-metrics: score is NaN when there are no valid mutants.
  assert.ok(Number.isNaN(parsed.mutationScore));
  assert.ok(Number.isNaN(parsed.mutationScoreBasedOnCoveredCode));
  assert.deepEqual(parsed.survivors, []);
  assert.equal(selectSurvivor(rankSurvivors(parsed.survivors)), null);
});

test("parser also reads the genuine Stryker v10 shape (mutants/mutatorName/location)", () => {
  // Field names as observed in a real v10 reports/mutation/mutation.json.
  const report = {
    files: {
      "src/gate.js": {
        language: "javascript",
        source: "const a = x.trim();\n",
        mutants: [
          {
            id: "7",
            mutatorName: "MethodExpression",
            replacement: "x",
            status: "Survived",
            location: { start: { line: 1, column: 11 }, end: { line: 1, column: 19 } },
          },
          {
            id: "8",
            mutatorName: "BooleanLiteral",
            replacement: "true",
            status: "Killed",
            location: { start: { line: 1, column: 1 }, end: { line: 1, column: 6 } },
          },
        ],
      },
    },
  };
  const parsed = parseMutationReport(report);
  assert.equal(parsed.survivors.length, 1);
  assert.equal(parsed.survivors[0].mutator, "MethodExpression");
  assert.equal(parsed.survivors[0].file, "src/gate.js");
  assert.equal(parsed.survivors[0].line, 1);
  assert.equal(parsed.survivors[0].original, "x.trim()");
});

test("score matches mutation-testing-metrics across every status", () => {
  const mk = (id, status) => ({
    id: String(id),
    mutatorName: "StringLiteral",
    replacement: "\"\"",
    status,
    location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
  });
  const statuses = ["Killed", "Timeout", "Survived", "NoCoverage", "RuntimeError", "CompileError", "Ignored", "Pending"];
  const report = {
    files: {
      "src/gate.js": {
        language: "javascript",
        source: "x\n",
        mutants: statuses.map((s, i) => mk(i, s)),
      },
    },
  };
  const parsed = parseMutationReport(report);
  // detected = Killed + Timeout = 2; undetected = Survived + NoCoverage = 2;
  // valid = 4; invalid = RuntimeError + CompileError = 2; Ignored/Pending excluded.
  assert.equal(parsed.totalDetected, 2);
  assert.equal(parsed.totalUndetected ?? parsed.survivors.length + parsed.noCoverage.length, 2);
  assert.equal(parsed.totalValid, 4);
  assert.equal(parsed.totalInvalid, 2);
  assert.equal(parsed.mutationScore, 0.5);
  assert.equal(parsed.mutationScoreBasedOnCoveredCode, 2 / 3);
  assert.equal(parsed.survivors.length, 1);
  assert.equal(parsed.noCoverage.length, 1);
  assert.equal(parsed.holds.length, 3); // Timeout + RuntimeError + CompileError

  // All-NoCoverage: valid = 1, detected = 0 -> score 0, covered-based score 0 (metrics `|| 0`).
  const noCovOnly = parseMutationReport({
    files: { "src/gate.js": { language: "javascript", source: "x\n", mutants: [mk(0, "NoCoverage")] } },
  });
  assert.equal(noCovOnly.mutationScore, 0);
  assert.equal(noCovOnly.mutationScoreBasedOnCoveredCode, 0);
});

test("ranking weights mutators, dedupes by fingerprint, and is stable", () => {
  const parsed = parseMutationReport(fixtureReport());
  const ranked = rankSurvivors([...parsed.survivors, parsed.survivors[0]]);
  assert.equal(ranked.length, 2); // duplicate fingerprint removed
  assert.equal(ranked[0].mutator, "ConditionalExpression");
  assert.equal(ranked[0].weight, 5);
  assert.equal(ranked[1].mutator, "StringLiteral");
  assert.equal(selectSurvivor(ranked).fingerprint, ranked[0].fingerprint);
  assert.equal(mutatorWeight("SomethingUnknown"), 1);
  // Input array order/content is not mutated by ranking.
  assert.equal(parsed.survivors[0].weight, undefined);
});

test("ranking tie-breaks by file then line then column", () => {
  const mk = (file, line, column) => ({
    fingerprint: `${file}:${line}:${column}:1:2:StringLiteral:""`,
    file,
    line,
    column,
    mutator: "StringLiteral",
  });
  const ranked = rankSurvivors([mk("b.js", 1, 1), mk("a.js", 9, 1), mk("a.js", 2, 5), mk("a.js", 2, 3)]);
  assert.deepEqual(
    ranked.map((r) => `${r.file}:${r.line}:${r.column}`),
    ["a.js:2:3", "a.js:2:5", "a.js:9:1", "b.js:1:1"],
  );
});
