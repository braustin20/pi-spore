# 0246. Bind optional publication consent to one new PR per code card

- Status: Accepted; narrowly amends [0163](0163-card-work-ends-with-a-pr-by-approval.md),
  [0237](0237-supervised-card-start.md) and [0245](0245-supervision-plan-consent.md) for delegated
  publication. Extends [0238](0238-supervision-claims-and-leases.md). Activated and amended by
  [0247](0247-eligible-pr-consent.md). Amended by [0248](0248-configured-publication.md).
- Date: 2026-12-23
- Requirements: R9.1–6, R11.11–13, R15.1, R16.3

## Context

Asking on Home for each PR repeats a decision the user wants to make once for a fixed set of cards. But
approving a plan is not approval to publish its contents. A general GitHub grant could expose other work or
apply to a different repository, a replacement PR or work done after the user stopped the plan.

## Decision

Only a distinct, explicit choice on the user's Home approval can delegate publication through pi-spore.
It covers one new workspace PR per selected code card on that exact project and version, repository and
approved base. Record it with the plan decision, not in the draft. Bind it through the grant digest to the
permanent isolated claim, workspace, branch and assigned orchestrator. No inheritance from other versions,
old approvals, messages, plan coverage, discovery or replay. Never adopt existing, unrelated, reopened or
replacement PRs. Non-code results, ordinary approvals and Runs do not change.

Require live assignment, generation and lease checks immediately before each send. Pause stops new operations;
Resume requires fresh checks, not reuse of old handles. End permanently revokes remaining authority. Do not
fall back to ordinary agent permissions on denial. Revocation cannot recall a submitted operation.

**Before activation:** internal consent binding, eligibility checks, one publication and reviewed updates.
Only tests supply an affirmative decision. No production choice or delegated merge. Keep the per-PR approval, agent merge
rule ([0130](0130-merge-on-the-users-word.md)), confirmed Merge ([0142](0142-merge-button.md)) and individual
merge-when-ready choice ([0164](0164-merge-when-checks-pass.md)) in force.

Require assigned orchestrator confirmation of the exact diff, text and images for scope
and privacy, independent review and passing gates on the clean outgoing head, a verified destination and a
durable record of the one creation and PR identity. Updates must match that still-open original PR.

**Activation requirements:** a combined Home opt-in must explicitly cover merge too. Re-read the exact PR, reviewed head, base, checks,
reviews, conflicts and feedback before merging; dispatch only against that head. Never enable auto-merge.
Revalidate after Pause. Hold uncertainty on Home rather than guessing, retrying a possible effect or adopting
a discovered match.

## Consequences

Fewer clicks mean an earlier decision, before the actual diff exists. Narrow bindings and fresh checks cost
more state and can block legitimate work, including after interruption. This is preferable to publishing or
merging something the user did not authorize.
