# 0231. Planner supervision drafts are durable but inert

- Status: Accepted; amends [0174](0174-project-planner-chat.md) (planner output and authority)
- Date: 2026-12-21
- Requirements: R3.10, R11, R16.3

## Context

The planner previously wrote cards and scoped memory, but no other durable output. A supervision proposal is a
structured, non-card record that can outlive the chat and be reviewed after a fresh planner starts. That changes a
hard-to-reverse planner authority boundary: the trade-off is minimal durable write access in exchange for useful
cross-chat review, not permission to execute the proposal.

A future Home approval could cover the exact cards, scope, dependencies, checks, allowed pipelines, and adjustable
active limit (default two), with a reasoned overlap order for likely conflicts before approval and separate isolated
workspaces and pull requests. No such consent flow is implemented here.

## Decision

1. Only the authenticated active planner chat can call the supervision bridge routes. The server derives the
   registered project and actor from that caller, never from request fields, and validates the strict shared request
   schemas. Helpers, other roles, inactive chats, and other projects are refused.
2. A proposal write requires the tool call id as its `Idempotency-Key`. The server scopes the key to the agent and
   hashes the body. The same call returns the original version before resolving its label again; changed reuse is
   rejected. Versions are immutable, and a revision names an exact prior version and its fixed member ids.
3. A review reads the latest version or one exact `versionId` within the caller's project. A fresh active planner
   chat can therefore review an earlier version without inheriting its conversation. Review returns the saved draft
   and current material changes for those fixed ids, keeping outside progress separate from dependency changes.
4. The saved record contains minimized structured summaries and comparison digests, not raw card bodies, private
   notes, local checkout paths, transcripts, or actor and receipt metadata. The planner is told to omit private
   notes, personal identifiers, machine details, secrets, and raw transcripts. This is privacy guidance, not a
   semantic prose filter. Tool results and proposals can still be visible to the planner's model provider and chat
   history.
5. Saving and reviewing are inert. They do not edit the board, file an approval, start or schedule work, change a
   model, or grant execution, publication, external-assistant, or merge authority. Any future consent or dispatch
   must revalidate the exact version against current facts and obtain separate permission; a saved version or a
   clean review is not consent. The existing card-edit confirmation and question and escalation rules remain in
   force.

## Consequences

The planner gains durable, reviewable output across chats while keeping its narrow write boundary. The cost is a
new kind of persistent planner authority and possible provider or session retention of proposal text, so minimization
and explicit revalidation remain necessary. Replay makes retries safe without turning a retry into a new decision.
No future consent, scheduling, or dispatch capability is claimed as shipped.
