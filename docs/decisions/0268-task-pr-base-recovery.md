# 0268. Repeat task PR review once after a clean base advance

- Status: Accepted.
- Date: 2026-12-28
- Requirements: R6.4, R9.7
- Amends: [0263](0263-task-pr-authority.md) and [0265](0265-simplify-delegation-and-review.md).

## Context

Another PR can land during final review or inspection. The old comparison no longer qualifies, even if the
worktree did not change. Falling back to the user every time interrupts delegated work. Reusing the review or
letting a decision follow a moving base would authorize a comparison nobody inspected.

## Decision

For an unpublished, unclaimed delegated task, the server may start one fresh review-only run for the same
owner after proving that only the base advanced. Require the original grant, destination, task scope, exact
clean head, lane coverage, evidence and review requirements. Keep legacy plan restrictions. Require Git to
prove ancestry from the reviewed base and a clean, nonempty integration of the pinned commits. Never change
the checkout or run an implementation stage to recover.

Reserve the attempt durably per task workspace. Supersede an outstanding proposal without a decline, cancel
its delivery and discard its inspection. Run cumulative independent review and all gates on the unchanged head
against the new pinned base. A passing replacement may refile the original text, not inherit the decision.
Without an earlier proposal, the owner still files it. Require a fresh delivery, full read and explicit decision
within the original ceiling. Do not retry a failed review, a second advance or an uncertain publication.
Takeover, revocation and cancellation still win. No new authority to send, push, merge or repair conflicts.

## Consequences

This costs another review and gate run, bounded to one automatic attempt. A clean Git merge is a mechanical
check, not a judgment of compatibility. The gates run on the reviewed branch, not a synthetic merge commit.
An external writer can still move a tip after verification. Publication keeps its own exact-tip checks.
