# 0219. Planners read live project status on demand

- Status: Accepted; amends [0174](0174-project-planner-chat.md) and
  [0218](0218-project-agent.md) (chat-only Project Agent view); amended by
  [0223](0223-planner-knowledge.md) (initial orientation),
  [0250](0250-full-project-agents-and-supervision-removal.md) (removed supervision controls from Current work) and
  [0251](0251-phone-current-work.md) (phone placement)
- Date: 2026-12-21
- Requirements: R3.9, R3.10, R11

## Context

A fresh Project Agent chat can lose the context needed to answer what is happening now. The workbench already has a
bounded local status read model, but a planner has no tool that reads it. A saved status snapshot would become stale
and would add a second source of truth.

## Decision

- Add the zero-argument, read-only `project_status` tool to the planner allowlist only. It calls
  `GET /api/bridge/project-status` and returns compact JSON. The bridge derives the project from the authenticated
  planner workspace, never from a request parameter, and refuses ordinary, side, stage, and other non-planner callers.
- The bridge route uses the same `readProjectStatus` closure as `GET /api/workspaces/projects/:projectId/status`.
  Both return the same bounded local facts: stable ids and links, active cards and direct dependencies, related and
  uncarded active workspaces, their latest pipelines, cached pull requests, omissions, partial/stale/unavailable
  markers, and the verified docs path. Open questions and approvals include every workspace of the project,
  including the planner, without their payloads. There is no project selector on the tool, caller-supplied path,
  network PR refresh, new data model, or persisted status memory.
- Fresh planner threads briefly orient the user with this tool before planning and refresh it for current-status
  questions. They follow returned card and source links and use `docs/index.md` only when the status
  verifies it. Empty results are not confused with unavailable information, and Done or archived cards do not prove
  integration.
- The Project Agent chat shows the same local facts in an inline, read-only **Current work** summary, not a Details
  panel. It starts collapsed and refreshes from the workbench status route on changes and on request. Decisions
  link to Home. PR states are last known, not live checks.

## Consequences

Current-work answers come from live local records without new write powers or a lasting status memory. The existing
planner card permissions, launch boundaries, and chat-only identity remain unchanged.
