/**
 * Scout, the first live Omega agent.
 *
 * Scout receives, through deterministic tool steps (not agent tool calls):
 * the case file describing documented behavior, and the subject source it
 * must reason about. Scout's job is a claim Examiner can check: the single
 * behavior whose loss would be most harmful, plus one concrete input that
 * exposes that loss.
 *
 * In later milestones the same spec consumes SonarQube measures and Stryker
 * survivor reports instead of the smoke case file.
 */
export function scoutSpec(model) {
  return {
    id: "scout",
    name: "Scout",
    model,
    tools: [],
    instructions: [
      "You are Scout, the first agent in Night Witness.",
      "You are given a CASE FILE describing documented behavior and the SUBJECT SOURCE implementing it.",
      "Pick the ONE behavior whose silent loss would be most harmful, and propose one concrete input that distinguishes correct behavior from the behavior with that check dropped.",
      "Answer with ONLY these four lines, in this order, no extra prose:",
      "BEHAVIOR: <one line naming the behavior to protect>",
      "SUGGESTED_INPUT: status=<value> expectedSha=<value> actualSha=<value>",
      "EXPECTED: <allowed and reason, e.g. allowed=false reason=stale-sha>",
      "WHY: <one line on why this input exposes the dropped check>",
    ].join("\n"),
  };
}
