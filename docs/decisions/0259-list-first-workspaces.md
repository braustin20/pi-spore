# 0259. Workspace routes open a directory first

- Status: Accepted
- Date: 2026-12-25
- Requirements: R2.2, R5.7, R5.8, R7.1
- Amends: [0176](0176-live-agent-graph.md) for the landing view only

## Context

The live graph shows how agents work together. It is not a complete workspace directory: it leaves out
parked and archived workspaces, and a new workspace can have no agent yet. With a common sidebar and a
phone drawer, the same Workspaces links need to lead to a predictable list, even on a small screen.

## Decision

`#/workspaces` and `#/workspaces/in/<project>` show grouped lists. Graph adds `?view=graph` to either route;
List removes it. Both are links, so either view can be bookmarked and Back restores the preceding view and
filter. No browser preference overrides the link. Without the graph module the directory still works.
Creation, workspace, chat and tool links keep their meanings. The graph module still owns the canvas,
subscriptions, filters and positions.

## Consequences

Existing bare bookmarks now show the list. Seeing the live topology takes one more action, or a graph
bookmark. Finding a workspace no longer requires loading or navigating the canvas.
