# 0215. Investigate directly by default; reserve helpers for exceptional investigations

- Status: Accepted
- Date: 2026-12-14
- Requirements: R3.3, R3.5, R7.3
- Changes: [0120](0120-orchestrator-chat-and-card-models.md) and [0194](0194-read-only-helpers-for-planner-and-coordinator.md)
  (investigation guidance only)

## Context

The orchestrator, planner, and coordinator were told to start scouts or researchers before reading deeply. Routine code
traces and API lookups therefore waited on a helper, and delegation could duplicate work. On 2026-12-14 the user decided
that these chats should investigate directly with their available tools and ask only for decisions.

## Decision

- Planners, workspace orchestrators, and run coordinators read files, trace calls, and consult external docs directly by
  default, including while interviewing. They ask the user for decisions, not discoverable facts.
- Only an exceptionally large investigation, such as a repo-wide audit or comparison across many sources, may optionally
  use `scout` or `researcher`. Give each helper a distinct question and use its findings rather than duplicating work.
  Routine delegation costs time and can duplicate work.
- The orchestrator uses `subagent`; planners and coordinators use `start_helper`. Existing async-only background
  delivery, no-poll, read-only, tool, and capability boundaries are unchanged. This supersedes only the investigation
  guidance in ADR 0120 and ADR 0194.

## Consequences

- Routine investigations need no helper and can proceed during an interview.
- Exceptionally large investigations remain available without changing permissions, launch, worker, reviewer, or
  implementation delegation.
