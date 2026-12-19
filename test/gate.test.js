import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateGate } from "../src/gate.js";

test("allows only an OK gate for the exact commit under review", () => {
  assert.deepEqual(
    evaluateGate({ status: "OK", expectedSha: "abc123", actualSha: "abc123" }),
    { allowed: true, reason: "ok" },
  );
});

test("a green result for an older commit is stale, never an authorization", () => {
  assert.deepEqual(
    evaluateGate({ status: "OK", expectedSha: "new456", actualSha: "old111" }),
    { allowed: false, reason: "stale-sha" },
  );
});

test("missing SHAs are rejected, including non-string values", () => {
  assert.equal(evaluateGate({ status: "OK", actualSha: "abc" }).reason, "missing-sha");
  assert.equal(evaluateGate({ status: "OK", expectedSha: "abc" }).reason, "missing-sha");
  assert.equal(
    evaluateGate({ status: "OK", expectedSha: 42, actualSha: "42" }).reason,
    "missing-sha",
  );
  assert.equal(evaluateGate().reason, "missing-sha");
});

test("any status other than exactly OK is rejected", () => {
  for (const status of ["ERROR", "WARN", "ok", "", undefined]) {
    assert.deepEqual(
      evaluateGate({ status, expectedSha: "abc", actualSha: "abc" }),
      { allowed: false, reason: "gate-not-ok" },
    );
  }
});

test("surrounding whitespace on SHAs is ignored", () => {
  assert.equal(
    evaluateGate({ status: "OK", expectedSha: " abc ", actualSha: "abc" }).allowed,
    true,
  );
});
