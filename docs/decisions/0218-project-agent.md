# 0218. One Project Agent per project, with separate planner chats

- Status: Accepted; changes only the entry and identity in [0174](0174-project-planner-chat.md);
  amended by [0219](0219-project-status.md) (live status and chat-only summary),
  [0220](0220-portable-project-memory.md) (Memory editor beside Chat),
  [0249](0249-workspace-evidence.md) (explicit workspace reads), and
  [0250](0250-full-project-agents-and-supervision-removal.md) (full Pi capabilities and Markdown guidance)
- Date: 2026-12-21
- Requirements: R2.8, R3.10, R5.7

## Context

“Plan” under Workspaces made planning look like a single conversation tied to a piece of work. The user wants
one place to return to for each project, even after starting over with an empty conversation.

## Decision

The project id identifies its Project Agent. Project Agents lists every registered project without opening one.
Choosing a project or its Project Agent shortcut under Workspaces opens the same chat-only view. Old links to
its planner workspace or a specific chat still work.

Keep the unique, lazily created planner workspace named `Plan`. Its `planner` chats keep their ids, sessions,
permissions and model and effort choices. New chat creates an empty conversation, not a fork. It can read the
project through the existing tools. Viewing an inactive conversation does not activate it. Make active switches
back to that conversation. Closed chats stay closed and subject to retention ([0110](0110-closing-chats.md),
[0121](0121-retention.md)).

## Consequences

A permanent session could carry every discussion forward, but it would also carry stale assumptions into fresh
work. Here the project persists without keeping a model running. A decision that only appears in an earlier chat
must be revisited there or recorded in project material such as a card. No permissions change, including the
restrictions on helpers ([0194](0194-read-only-helpers-for-planner-and-coordinator.md)). Model and effort
inheritance stay as in [0175](0175-planner-model-and-early-picks.md) and [0215](0215-role-thinking-in-pi-settings.md).
