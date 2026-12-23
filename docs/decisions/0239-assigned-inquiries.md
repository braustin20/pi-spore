# 0239. Route clarification by supervised assignment

- Status: Accepted; supersedes only the one-way and origin rules for supervised exchanges in
  [0008](0008-questions-up-the-chain.md), [0230](0230-project-agent-questions.md) and
  [0231](0231-workspace-feedback-and-public-escalations.md); amends the planner allowlist in
  [0174](0174-project-planner-chat.md); amended by [0240](0240-resolution-reports.md) and
  [0248](0248-workspace-evidence.md) for planned ordinary inquiries outside supervision
- Date: 2026-12-22
- Requirements: R3.5, R3.10, R7.5–6, R11.11–14, R16.3

## Context

Live records can leave a routine question about an assignment unanswered. Waiting for the original chat
can strand that question after a handover. General chat addressing would let a planner direct unrelated work.

## Decision

After checking live facts, the active planner can request status or one clarification for an exact authorized
version and card. Only the current ordinary orchestrator of the assigned workspace can reply by request ID.
Neither role can select a destination. Deduplicate pending inquiries and keep receipts across restarts.

Bind both directions of Project Agent consultation to the same project, version, member, dispatch reference,
grant digest and workspace. Only these exchanges follow a verified replacement. Check both active roles and
live assignment before accepting a request, sending it or accepting a reply. Work deliveries still need a
lease. A replacement receives no plan or pipeline authority. The original dispatch receipt does not change.

Keep ordinary results with their origin. Keep direct feedback, flagged escalation, separate approvals and
all other role boundaries. This changes neither who may authorize work nor how Home decisions are made.

## Consequences

A handover can repeat a prompt, not a committed answer. Advice stays with the work instead of becoming a
project rule. A stale binding or unavailable destination can delay delivery. This costs more checks than
chat forwarding, but no transcript access, new permission, polling or general messaging channel is needed.
