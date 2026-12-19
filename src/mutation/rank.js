/**
 * Deterministic ranking of surviving mutants.
 *
 * Ranking is a triage aid, not evidence: it orders genuine survivors by
 * how decision-critical the mutated construct is (weights below), with a
 * stable file/line/column/fingerprint tie-break so the same report always
 * ranks identically. Only parser-produced "Survived" records should be
 * passed in — NoCoverage and hold statuses are excluded by the caller.
 */

export const MUTATOR_WEIGHTS = {
  ConditionalExpression: 5,
  BinaryOperator: 5,
  EqualityOperator: 4,
  ArithmeticOperator: 4,
  LogicalOperator: 4,
  AssignmentExpression: 3,
  UnaryOperator: 3,
  UpdateOperator: 3,
  StringLiteral: 2,
  BooleanLiteral: 2,
  BlockStatement: 2,
  MethodCall: 2,
  OptionalChaining: 2,
};

export function mutatorWeight(mutator) {
  return MUTATOR_WEIGHTS[mutator] ?? 1;
}

/**
 * Dedupe by fingerprint (keeping the first occurrence), attach a weight,
 * and sort by weight desc, then file/line/column/fingerprint asc.
 * Returns a new array; the input is not mutated.
 */
export function rankSurvivors(survivors) {
  const seen = new Set();
  const ranked = [];
  for (const survivor of survivors ?? []) {
    if (!survivor || typeof survivor.fingerprint !== "string") continue;
    if (seen.has(survivor.fingerprint)) continue;
    seen.add(survivor.fingerprint);
    ranked.push({ ...survivor, weight: mutatorWeight(survivor.mutator) });
  }
  ranked.sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    if (a.file !== b.file) return String(a.file).localeCompare(String(b.file));
    if (a.line !== b.line) return (a.line ?? 0) - (b.line ?? 0);
    if (a.column !== b.column) return (a.column ?? 0) - (b.column ?? 0);
    return String(a.fingerprint).localeCompare(String(b.fingerprint));
  });
  return ranked;
}

/** The top-ranked survivor, or null when there are none. Never fabricates one. */
export function selectSurvivor(rankedSurvivors) {
  return rankedSurvivors?.[0] ?? null;
}
