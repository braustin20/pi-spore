# 0244. Refine a declined workspace PR and review the accumulated changes

- Status: Accepted; amended by [0250](0250-full-project-agents-and-supervision-removal.md) (removed supervision branch),
  [0265](0265-simplify-delegation-and-review.md) and [0271](0271-linked-pipeline-passes.md).
- Date: 2026-12-22
- Requirements: R6.9, R9.5
- Amends [0120](0120-orchestrator-chat-and-card-models.md) and [0162](0162-orchestrator-starts-pipeline-runs.md)
  on who implements, and [0163](0163-card-work-ends-with-a-pr-by-approval.md) on resubmission.
- For review without a worker only, amends [0015](0015-review-rounds.md), [0140](0140-pipeline-stage-agents.md),
  [0178](0178-parallel-reviews-and-early-gates.md) and [0209](0209-polish-turn-after-approved-reviews.md) on
  rounds and fixes, and [0206](0206-fail-first-proof-only-for-bug-fixes.md) on who supplies the manifest.
- Preserves [0227](0227-confirm-the-named-action.md) and [0231](0231-workspace-feedback-and-public-escalations.md).

## Context

A user may decline a PR to work through details with the chat that proposed it. Delegating each adjustment
interrupts that conversation. Letting the author declare the accumulated work ready would lose independent review.

## Decision

Only an actual workspace PR decline qualifies. It grants nothing. Keep feedback in the requesting ordinary chat.
Confirm one named refinement on Home with allowed routes, pipeline and checks before work. The chat may iterate
within it, following explicit preference and otherwise choosing direct edits with quick checks or normal pipeline
work by judgment. Reconfirm material scope, design or pipeline changes. Keep stricter project rules, one writer,
visual comparisons and separate permissions. No new user mode or general permission to implement.

Use the declared pipeline's reviewers and gates on the entire PR. Accept a normal run that checked the exact final
result after decline. Otherwise the requesting chat supplies a cumulative brief and test manifest, including bug
proofs, and requests review without a worker. Return findings instead of fixing, polishing or accepting a revision
request. Repeat after changes. Require independent inspection of omissions and applicable visual checks, tied to
the immutable comparison by digest.

Enforce current evidence across the workspace at agent resubmission and again at approval. Pin the Git push to
the filed commit. Only the same clean commit on the same branch and base can skip repeat review for a directed
text change. Always require fresh publication approval. Initial proposals, supervision and manual publication keep
their existing paths.

## Consequences

Small tweaks need not each pay for a worker. A normal run can pass yet not qualify for publication, for example
after a gates-only last fix. The server checks evidence and identity, not the meaning of feedback, the choice of
pipeline or whether a reviewer really inspected an asset. Those remain explicit agent responsibilities.
