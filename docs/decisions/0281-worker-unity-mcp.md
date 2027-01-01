# 0281. Grant full Unity MCP to a native worker with its own editor

- Status: Accepted. Amends [0011](0011-unity-support.md) and [0280](0280-native-stage-resources.md).
- Requirements: R1.4, R6.4, R10.3–R10.7, R17.3

## Context

Native coding with the editor closed cannot use project-specific Unity tools. A shared relay can select
the wrong editor. Prompting for every tool call interrupts a worker, and a tool allowlist cannot cover
extensions supplied by the project. A Unity editor can execute host code. Closing it loses unsaved work.

## Decision

Treat `unity_mcp = true` in a pinned user workspace worker stage as explicit permission to start and close
an editor for the assigned worktree and use all of that editor's MCP tools without further prompts. Reject
this setting on reviewers, one-file workers, isolated stages, project pipelines and non-Unity worktrees.

Require a new editor with an exclusive lease and a fresh process marker. Check ownership before connecting,
calling tools and closing. Filter the relay by both project path and editor PID. Do not transfer ownership
from a pre-existing editor. Use a Linux pidfd, not a path-based close. Check the launch marker and path
after acquiring the handle, then send SIGTERM through that handle. No SIGKILL, reconnect or replay. Leave the
existing user-editor and gate approvals intact. Close before checking the source tree. Keep independent
review, normal Git protections, mandatory checks and publication decisions separate.

## Consequences

Only use trusted workers, projects, Unity installations and relays. The full tool catalog may execute code
as the host user, not just edit a scene. This is a routing and lifecycle check, not a sandbox. Automatic close
requires Python with Linux pidfd support and can discard unsaved work in the worker editor.
An ambiguous launch, interruption, server restart or failed close may leave an editor open. Unexpected
workspace changes stop the attempt without reverting or adopting them. See [setup](../native-coding.md#full-unity-mcp-for-workspace-workers).
