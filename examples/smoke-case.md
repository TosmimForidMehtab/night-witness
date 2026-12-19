# Smoke case: stale gate results must not authorize a review

Subject: `evaluateGate` in `src/gate.js`.

Documented behavior to protect:

- A quality gate may authorize review only for the exact commit under review.
- A green (`OK`) result recorded for a different, older commit SHA must be
  rejected as stale — a success for an older commit must never authorize
  today's change.
- A missing expected or actual SHA must be rejected, not treated as a match.
- Any status other than exactly `OK` must be rejected.

Scout: pick the single behavior above whose violation would be most harmful
if a future edit accidentally dropped the corresponding check, and propose
one concrete input that exposes it (status, expectedSha, actualSha, and the
expected decision + reason).

Examiner: verify Scout's claim against `src/gate.js` itself. Accept only if
the behavior is really implemented as described and the proposed input
really distinguishes correct behavior from the dropped-check behavior.
Otherwise hold the case and say why.
