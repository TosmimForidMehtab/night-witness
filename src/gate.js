/**
 * The one pure decision function Night Witness watches in Milestone A.
 *
 * A quality-gate result may authorize review only when it is for the exact
 * commit under review. A green result for an older commit must never
 * authorize today's change.
 *
 * @param {{status?: unknown, expectedSha?: unknown, actualSha?: unknown}} input
 * @returns {{allowed: boolean, reason: string}}
 *   reason is one of: "ok" | "missing-sha" | "stale-sha" | "gate-not-ok"
 */
export function evaluateGate({ status, expectedSha, actualSha } = {}) {
  const expected = typeof expectedSha === "string" ? expectedSha.trim() : "";
  const actual = typeof actualSha === "string" ? actualSha.trim() : "";

  if (!expected || !actual) {
    return { allowed: false, reason: "missing-sha" };
  }
  if (actual !== expected) {
    return { allowed: false, reason: "stale-sha" };
  }
  if (status !== "OK") {
    return { allowed: false, reason: "gate-not-ok" };
  }
  return { allowed: true, reason: "ok" };
}
