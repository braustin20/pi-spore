# 0223. Project the first task's knowledge into planner requests

- Status: Accepted; amends [0174](0174-project-planner-chat.md) (tools), [0219](0219-project-status.md)
  (initial orientation) and [0220](0220-portable-project-memory.md) (automatic access); amended by
  [0249](0249-workspace-evidence.md) for explicit workspace reads
- Date: 2026-12-21
- Requirements: R2.8, R3.10, R14.5–7, R16.1

## Context

A new Project Agent conversation should explain a decision without inheriting a transcript. Tools alone let the
planner decide when to disclose private notes to its model, but it may not know what to look for. Putting a
standing summary into every prompt would repeat private material, age badly and make correction harder.

## Decision

Automatically retrieve a small amount of evidence on the first user task of a fresh planner branch. Combine
project identity and a live local work summary with up to three confirmed global preferences and six task
matches. Search only the project's notes, explicit global preferences and tracked, non-ignored Markdown under
`docs/` in the registered Git checkout, including local edits. Skip links. Folder projects keep work and memory
without docs. Use a disposable local index, not conversation history.

Use Pi's `context` event to add separate, untrusted data for that task's model calls only. Don't change the
system rules, user message, delivery queue or session history to carry it. Mark missing or incomplete results
and continue on failure. Further retrieval requires explicit tools: `knowledge_search`, `knowledge_read`,
`memory_read` and `project_status`. Bind new reads to the active planner and its project at the bridge. No
caller-selected project or root. No new write authority, consent or peer policy.

## Consequences

Even an ordinary first question can now send private context to the planner's model provider. Request-only
projection avoids a second stored copy in Pi history, not provider visibility or retention. Replies can reflect
these facts, and explicit tool calls and results are ordinary session history. Forget cannot retract them.

Check originals and applicability. Keep Git authoritative for shared decisions and report conflicts. Retrieval
is not permission to act or publish. Generalize downstream rather than copying private material. This is guidance,
not a scanner. Pi Spore's Memory editor remains the primary way to inspect and change notes without a model.
