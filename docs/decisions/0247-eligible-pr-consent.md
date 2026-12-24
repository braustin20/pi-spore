# 0247. Delegate eligible PRs on the supervision approval

- Status: Accepted; activates and amends [0246](0246-supervised-publication.md). Amends
  [0142](0142-merge-button.md), [0163](0163-card-work-ends-with-a-pr-by-approval.md),
  [0164](0164-merge-when-checks-pass.md), [0237](0237-supervised-card-start.md) and
  [0245](0245-supervision-plan-consent.md) for this choice only. Amended by
  [0248](0248-configured-publication.md).
- Date: 2026-12-23
- Requirements: R9.3–6, R11.11–15, R15.1, R16.3

## Context

With a separate approval for every PR the user can inspect each diff and edit the text before publication.
It also means a chain of routine cards stops for a click at every step, even after the user has reviewed the
exact plan. The user wants the option to decide earlier, before those diffs exist.

## Decision

Offer “Open and merge eligible PRs” on Home, initially off. Show the exact revision, verified github.com
repository, code cards and bases. Recheck the offer at approval. Only an affirmative user decision binds
one new PR per listed code card in the same transaction as the plan grants. Without it the ordinary PR
approvals remain. No other approval, draft, message, agent, replay or discovered PR can supply the choice.

Keep the bindings and guarded launches of 0246. The assigned orchestrator inspects the outgoing work and
text, with independent review and gates on the exact revision. Only pi-spore may merge under this grant.
Refresh evidence before the head-matched merge. Never enable auto-merge. The ordinary agent rule in
[0130](0130-merge-on-the-users-word.md) grants nothing here.

Wait for pending checks or reviews. The assigned chat may classify nonblocking comments. Only routine CI
and bot fixes use the existing watch limit and slot queue. Hold requested changes, unresolved human threads
and uncertainty on Home. Recheck requires the same binding; it cannot adopt a changed head or retry an
uncertain send. Pause holds new actions. End revokes authority. Neither recalls a submitted operation.

## Consequences

Fewer clicks cost the user a last look at each PR. The head match protects commits, not comments arriving
after the final read. Current work shows permission, last observed evidence, unresolved sends and verified
results. Dependents still require fresh proof, not just command success or a card marked Done.
