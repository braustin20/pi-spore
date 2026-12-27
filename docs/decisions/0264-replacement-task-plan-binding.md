# 0264. Bind only a proven replacement after a task Home decline

- Status: Accepted; supplements [0263](0263-task-pr-authority.md)
- Date: 2026-12-26
- Requirements: R9.5, R9.7, R11.4, R11.8, R16.3

## Context

A task confirmation sent to Home can be explicitly declined. The existing selection rule treats that negative as
a permanent block, so a later, separately approved replacement cannot bind new work. Treating every negative as a
replacement would instead let legacy feedback or an unlinked approval acquire authority. Launch and cumulative
review need durable, server-owned evidence tied to an exact approved plan ID.

## Decision

- Supplement 0263 without changing its grant, scope, ownership, revocation, publication or review rules. Only a
  validated Home confirm step with `yes === false` for a task marks a decline going forward. Legacy negative
  resolutions and free text, including the text “No”, remain feedback and never form a replacement prefix.
- During serialized confirm submission, the server records the immediately preceding task request ID only when
  that request is already answered, marked as a Home No with a Home ID, and matches the project, workspace,
  requester chat, start approval, primary card and optional run. Callers cannot supply this link, and replay does
  not change it.
- Before the first valid Yes, selection requires every task prefix member to be answered, current and identically
  bound, with an unbroken predecessor link in stored task request order. Missing, conflicting, stale, failed,
  pending or ambiguous evidence blocks. The first valid Yes may use either the planner or Home path. Return only
  approved plans without prefix metadata, retain approved amendments, and keep later declines blocking. Neither
  timestamps nor order alone proves a replacement, and no later Yes binds work retroactively.
- Keep all existing artifact, currentness, launch, independent cumulative review and gate checks. A decline alone
  grants nothing.

## Consequences

The user can correct a declined proposal without losing a valid replacement, but must give a fresh explicit Yes
and complete the exact review. Older records cannot be distinguished reliably from feedback, so they remain
unavailable rather than being backfilled. Rejecting missing or ambiguous evidence favors proof over availability:
some otherwise usable historical work stays manual, while no authority is inferred from incomplete records.
