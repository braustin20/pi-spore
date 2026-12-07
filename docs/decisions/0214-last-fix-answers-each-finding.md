# 0214. The last fix answers each finding

- Status: Accepted
- Date: 2026-12-07
- Requirements: R6.3, R6.5
- Changes: [0209](0209-polish-turn-after-approved-reviews.md) rule 4 (`responses` on a turn other than a polish).
  Narrows [0207](0207-lean-tests-and-lean-comments.md): the adversarial reviewer hunts harm inside the brief's scope.

## Context

Model metrics showed that runs are cut after they have passed. A reviewer can ask for work the brief puts out of
scope, and the last fix, with no review after it, had to do it or ignore it with no record. The polish turn already
lets the worker decline a finding with a reason. The last fix had no such answer.

## Decision

1. A fix turn is **last** when no reviewer member is open in the round after it. The report check computes this
   the same way the fix start does; nothing is stored.
2. Every fix prompt numbers its findings across stages. A last fix with findings tells the worker to fix each
   finding inside the brief's scope, and allows a decline, with one line, of a finding the brief puts out of scope
   or that is wrong. A red gate is always fixed.
3. The numbered findings of a last fix are, for each member in `fix_for` in stage order, every finding of that
   member's live review of the turn's round, of any severity.
4. The last fix's report has `responses` as a polish report does, with the same checks: 400 `bad_report` for a number
   with no finding, a duplicate number, or a decline with no reason; 400 for `responses` on any other turn; one 409
   `missing_responses`, then the next report is taken.
5. Any severity may be declined. The outcome does not change: the gates run once more after a last fix, and a red
   gate fails the run.
6. The end message ends each finding a last fix answered with `. Fixed`, `. Declined: <reason>`, or
   `. No response`. The timeline lists the responses on the fix row.
7. The adversarial reviewer hunts harm inside the brief's scope. A finding outside it is a decline, not a block.

## Consequences

- A finding outside the brief costs no extra run, and the orchestrator reads why it was declined.
- A worker can decline a real finding. The reason is in the end message, and the gates still run.
- Earlier fix passes, which a reviewer checks again, stay as they are.
