# 0238. Keep dispatch claims separate from active leases

- Status: Accepted; amends the slot binding in [0237](0237-supervised-card-start.md);
  amended by [0245](0245-supervision-plan-consent.md); extended by [0246](0246-supervised-publication.md)
- Date: 2026-12-22
- Requirements: R11.11–13

## Context

A fixed slot in a grant ties up capacity while a card waits for a PR or decision. Deleting the claim to
free that slot risks a second copy or brief. Treating a start receipt as permission to return could also
restart work after the user stopped the plan.

## Decision

Keep one permanent claim per dispatch reference, card and workspace. Bind the exact version, project,
agreed limit, ordered members and grant digests independently of the draft. For a new predecessor in the
plan, bind its reference and resolve its workspace only from the completed dispatch receipt. Grant identity
does not change when a slot changes hands.

Reserve a separate active lease with the claim before setup. Keep uncertain reservations for inspection.
Only completed starts can release a lease. Each return gets a new durable ticket. Eligible returns have
priority in ticket order over fresh work. Recheck live authority and capacity before admitting a return.
Existing claims keep their receipts and occupy capacity; migration creates no authority.

Only the user may pause, resume or end a plan. Every transition invalidates in-flight admissions. Pause
keeps returns waiting. Resume allows fresh checks, not automatic consent. End permanently revokes plan
authority. Pending input must remain for explicit manual continuation under ordinary approvals, never an
automatic fallback. Neither Pause nor End cancels running local work.

## Consequences

An answer may wait behind other work rather than continuing immediately. The extra durable state preserves
order and replay without preempting another card. A receipt alone grants neither live coverage nor publication.
There is still no production issuer, scheduler or integration with delivery and retry queues.
