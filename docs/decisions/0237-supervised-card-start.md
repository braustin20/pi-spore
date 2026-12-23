# 0237. One user authorization for a supervised start and plan

- Status: Accepted; narrowly amends [0100](0100-agent-cards-and-approvals.md),
  [0162](0162-orchestrator-starts-pipeline-runs.md) and [0227](0227-confirm-the-named-action.md);
  amended by [0238](0238-supervision-claims-and-leases.md), [0245](0245-supervision-plan-consent.md),
  [0246](0246-supervised-publication.md) and [0247](0247-eligible-pr-consent.md) for delegated PRs
- Date: 2026-12-22
- Requirements: R3.4, R3.10, R6, R11.8–12, R16.3

## Context

A separate Home decision for every card start and every plan repeats decisions the user can make once for
specific work. Granting blanket project access instead would let a later edit or a planner's interpretation
expand that consent. A crash during setup could also turn a retry into a second working copy or brief.

## Decision

Only the user can authorize an exception to individual start and plan confirmation. It covers routine work
on an exact immutable version and member, within the named scope, checks and allowed pipelines. It requires
an independent, active server record. A proposal, card, message, memory or successful evidence check is not
permission. Changed scope, design, models, Unity and other consequential decisions stay with the user. Reviews,
gates and separate publication and merge permissions still apply. Ordinary starts and confirmations do not change.

The internal dispatcher consumes a reference for one new isolated workspace. It binds the request to the
approved member, target, model, prerequisites and slot before setup. Only proven setup may be resumed. Commit
the card link, move, worker brief and completion receipt together. Never infer completion from a workspace row.

The bound orchestrator records the detailed plan and checks live coverage before relying on that consent.
Only an exact match replaces the ordinary confirmation. The pipelines service independently rechecks the
active grant and current bindings at admission. It limits starts to that member's pipeline IDs and approved
worker model, and cuts to the same grant's runs. The orchestrator must compare prose, stop on ambiguity and
bring changes to the user. A chat answer cannot override a denial.

There is **no production issuer**. Only test fixtures supply authorization. Neither planner tools nor agents
can dispatch.

## Consequences

We trade repeated approvals for durable authorization and revalidation. A stale grant, uncertain copy or failed
setup can occupy a slot and require manual inspection. This is safer than starting another copy or deleting work.
Replay cannot enqueue another brief, but delivery to Pi remains at least once.
