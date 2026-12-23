# 0245. Bind supervision consent to one reviewed version

- Status: Accepted; amends [0237](0237-supervised-card-start.md) and
  [0238](0238-supervision-claims-and-leases.md) (production issuer) and
  [0219](0219-project-status.md) (planned user controls in Current work);
  amended by [0246](0246-supervised-publication.md) and [0247](0247-eligible-pr-consent.md) for delegated PRs
- Date: 2026-12-22
- Requirements: R3.4, R3.10, R11.8–14, R15.1, R16.3

## Context

One decision can replace many card starts and routine plan confirmations. A mutable selection or a grant based
on a planner's account of the decision could authorize work the user never reviewed. Repeated confirmations
would avoid long-lived permission but defeat delegation. A durable grant needs a fixed identity and a way to
stop future starts and returns without cancelling work already underway.

## Decision

Allow one production issuer inside supervision-dispatch. File an attention approval for an exact project-local
version, not a label query or the latest proposal. Only the user may decide it. The user can change only the
positive active limit. Recheck the proposal, current facts, targets, pipelines and exact predecessor bindings.
Require a revision for missing terms or material changes. A normal prerequisite wait is not a missing term.

Commit the decision, plan and ordered grants together. Use the existing scheduler, permanent claims, leases,
coverage and user controls. A decline, draft, chat answer or retry grants nothing. No change to ordinary work,
Runs, model consent, publication or merge approvals.

Keep decisions on Home. Allow user-only Pause, Resume and End in the Project Agent's Current work summary;
the status tool stays read-only. The issuer is internal for now. The review view, Current work controls and
planner request tool are not part of this change.

## Consequences

Consent survives thread changes and restart. New requests require fresh checks, and an unavailable or changed
binding can prevent approval. The scheduler must still recheck evidence and admission before acting. End
revokes future authority, not work already done or operations already sent.
