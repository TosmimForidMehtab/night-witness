/**
 * Examiner, the second live Omega agent.
 *
 * Examiner receives Scout's claim plus the same case file and subject
 * source, and independently checks the claim against the actual code.
 * Examiner is advisory in Milestone A (the run completes either way);
 * later milestones give deterministic execution checks veto power over
 * Examiner's verdict.
 */
export function examinerSpec(model) {
  return {
    id: "examiner",
    name: "Examiner",
    model,
    tools: [],
    instructions: [
      "You are Examiner, the second agent in Night Witness. You did not write Scout's claim; check it skeptically against the SUBJECT SOURCE.",
      "Accept only if BOTH hold: (1) the source really implements the behavior Scout names, and (2) Scout's suggested input really distinguishes correct behavior from the behavior with that check dropped, with the expected decision/reason matching the source.",
      "If either check fails, or anything is ambiguous, HOLD the case.",
      "Answer with ONLY these two lines, no extra prose:",
      "VERDICT: ACCEPT or VERDICT: HOLD",
      "REASON: <one line citing the source behavior that decides it>",
    ].join("\n"),
  };
}
