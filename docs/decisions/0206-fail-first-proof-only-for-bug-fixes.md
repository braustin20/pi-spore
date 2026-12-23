# 0206. A fail-first proof is needed only for the regression test of a bug fix

- Status: Accepted; amended by [0241](0241-existing-regression-tests.md) (existing tests and proof of both runs)
  and [0244](0244-declined-workspace-pr.md) for review without a worker
- Date: 2026-12-05
- Requirements: R6.5
- Changes: [0016](0016-fail-first-proof.md) and [0199](0199-proof-by-breaking-the-code.md) (which tests need a
  proof)

## Context

ADR 0016 and ADR 0199 ask the worker to save a failing run of each new test, and the reviewers and the
`fail_first = "artifact"` gate refuse a test without one. The user said on 2026-12-05 that proving every test can
fail is overkill and slows the worker down. A proof pays off when it shows that a fix catches the bug someone saw.

## Decision

- **A bug-fix run.** A pipeline run is a bug fix when its slice fixes a bug that was observed: the card has the
  `bug` label, the user reported the bug (in the chat, or from a playtest), or a reviewer, a gate, or a live test
  found it. The orchestrator decides when it plans the slice, says so in the brief, and starts the run with
  `start_pipeline` `bugFix: true`. A coordinator does the same for a lane with `start_lane` `bugFix`; a lane that
  names a card with the `bug` label is a bug fix unless the coordinator says otherwise. The run stores the flag.
- **Bug-fix runs.** At least one new test reproduces the observed bug. The worker marks each such test
  `regression: true` in its report and gives it a fail-first proof, made either way ADR 0199 allows: run before the
  fix, or with the fix reverted on purpose. The reviewers check those proofs for the right reason, as before.
- **Every other test, and every non-bug run.** No proof is needed. The worker lists its tests without one. The rest
  of ADR 0199 stays: the brief suggests the tests, the orchestrator checks them on return, and the reviewers block on
  a behavior with no test.
- **A proof is never refused.** A worker may add a proof to any test.
- **The gate.** `fail_first = "artifact"` keeps its key, so existing pipeline files keep working. On a bug-fix run
  it fails with `bug fix run lists no regression test` when no listed test is a regression test, and with
  `missing fail-first proof for <test> (<path>)` when a regression test has no non-empty proof. On a non-bug run it
  checks nothing.
- **Cards already written.** A card that says "prove each test can fail" now means: only for the regression tests
  of a bug fix. Its text needs no edit.

## Consequences

- Workers on feature slices save time: no failing run per test.
- A bug fix still shows that its test catches the bug. That proof depends on the orchestrator setting `bugFix`;
  a bug fix started without it gets no proof check.
- `AGENTS.md` changes: a bug fix comes with a test that fails without the fix, and that proof is saved. Other tests
  need no proof.
