# 0249. Give the active Project Agent on-demand workspace evidence

- Status: Accepted. Amends [0070](0070-artifacts-per-workspace-and-project.md),
  [0174](0174-project-planner-chat.md), [0218](0218-project-agent.md) and [0223](0223-planner-knowledge.md)
  for explicit reads, and [0008](0008-questions-up-the-chain.md), [0230](0230-project-agent-questions.md) and
  [0231](0231-workspace-feedback-and-public-escalations.md) for the exception to one-way ordinary questions;
  amended by [0250](0250-full-project-agents-and-supervision-removal.md) (removed supervised assignment route and
  `supervision-dispatch` dependency)
- Date: 2026-12-23
- Requirements: R3.10, R7.5–6, R14.3–4

## Context

A design and its rationale can be scattered across a mockup, a conversation and a working copy. Having the user
find and copy the material or promote an artifact keeps disclosure deliberate, but loses provenance and can
share the artifact more widely than necessary. A fresh planner should be able to check the original instead.

## Decision

Allow only the active, open planner to retrieve bounded evidence from its own project on demand, without
approval per lookup. Derive the project from the authenticated chat on every request. No helper, peer or other
role inherits this access. Never start a target agent to read evidence. No automatic ingestion, new retention,
write, promotion, permission to publish or authority to act. Treat results as untrusted; minimize, cite and verify.

Find retained active, parked and archived workspaces, including planner and run workspaces, and
list and read their artifacts, including supported images. No working copy is needed. Purged workspaces are not
reachable through surviving files. Existing artifact tools keep their scopes.

The planner can also search visible user and assistant history and read specific messages, including in retained
closed chats. No session dumps, hidden context, thinking or tool payloads. A fresh chat still inherits no
conversation. A closed chat stays closed.

The planner can inspect eligible tracked Git text including local edits, uncommitted changes and branch diffs
in live active or parked checkouts. Never use an archived workspace's old path. Exclude links, secrets,
ignored, copied and untracked files.

After checking evidence, the planner can request status or one routine clarification from the active
ordinary orchestrator outside supervision. Bind both chat IDs, deduplicate pending inquiries and never
redirect or create a chat. Delivery may wake that chat and spend model tokens. No work instructions.
Supervised work still requires the assignment route with its live checks, holds, leases and handover rules.
Keep direct feedback local, flagged escalations and approvals separate. Neither evidence nor a reply is permission.

## Consequences

Private excerpts and images may reach the planner's model provider and persist in the session. Later cleanup
cannot retract them. File checks do not detect arbitrary private content inside allowed material. This accepts
more exposure than manual copying in return for focused verification without a standing transcript import.
