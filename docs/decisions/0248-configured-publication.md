# 0248. Certify the configured pipeline for delegated PRs

- Status: Accepted; amends [0246](0246-supervised-publication.md) and
  [0247](0247-eligible-pr-consent.md) for publication evidence.
- Date: 2026-12-23
- Requirements: R9.5–6, R16.3

## Context

A pipeline with adversarial review and passing gates could not certify a PR because it had no stage with
role `reviewer`. Requiring the same steps by name in every pipeline defeats configuration. But earlier
approvals promised independent review and gates, even if a pipeline omits them.

## Decision

Show the rule on the Home offer. Bind it to the decision and each delegated grant. For new offers, require
all steps of the admitted pipeline on the exact outgoing revision, not any particular stage, role or action.
This can mean a worker alone. Verify the full clean comparison, final worker result, all configured approvals,
gates and proofs, and current definitions. A fix or polish invalidates earlier results even on the same head.

Keep unversioned offers and grants under the earlier terms. Also require independent review with verifiable
model strength and passing gates, including fail-first proof for bug fixes. Adversarial review can qualify.
Do not rewrite grants, infer evidence from a pass or fill in missing history. Without enough evidence,
require fresh evidence or new consent.

Keep assignment, inspection, destination, live send and merge checks. Ordinary PR declines retain their
separate rules.

## Consequences

The user can delegate a pipeline without a second opinion or automated checks. The approval makes that
trade-off explicit. Older work can remain blocked even if a new offer would cover it.
