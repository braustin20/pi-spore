# 0271. Keep explicit corrections in one pipeline history

- Status: Accepted
- Date: 2026-12-28
- Requirements: R6.3, R6.4, R6.9, R6.10, R7
- Amends [0158](0158-revise-lane-is-a-fix-pass.md), [0162](0162-orchestrator-starts-pipeline-runs.md),
  [0244](0244-declined-workspace-pr.md) and [0265](0265-simplify-delegation-and-review.md).

## Context

Starting another single-pass job for each correction used to reset progress and make requested changes look
like unrelated failures. A count of jobs says nothing about how much of the final change was reviewed.

## Decision

Keep each pass addressable. Store its root and, for a correction, the exact predecessor. Only the owner can
extend the tip of their own history, even across intervening tasks. One predecessor has at most one successor.
A review may cover several explicitly named contributors without linking their histories. Pin the selected
review at filing and verify its scope again at publication. Never group by chat, workspace,
time or title. Legacy runs stand alone. A fresh worker does not break the link. Always use fresh reviewers.

A reviewer requesting changes ends the pass, not the task. With green gates report Changes requested and wait
for the owner. No automatic repair. Red gates still fail. Preserve strict conflict repair rules and the existing
limits on attributed disagreements and diagnostic exceptions.

A full independent approval with recorded passing mandatory checks on the identical clean head, base and scope
is cumulative. Reuse it even after several corrections or a change to PR prose. Missing or partial evidence
requires fresh review and gates. Revalidate at publication. Neither linking nor reuse grants any new authority.

## Consequences

One history projection serves both tabs. Pass IDs still resolve to the original chats, findings and checks.
This adds durable links and evidence checks instead of rewriting jobs or guessing history on upgrade. Older
passing badges without sufficient evidence cannot certify publication.
