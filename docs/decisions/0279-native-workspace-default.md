# 0279. Default multi-file native workers to workspace edits and host checks

- Status: Accepted. Amends [0277](0277-isolated-native-coding.md). The isolated npm policy in
  [0278](0278-isolated-npm-inputs.md) still applies to explicitly isolated workers.
- Requirements: R1.4, R1.6, R6.2–R6.10, R17.3

## Context

A disposable test namespace requires a second dependency installation and separate approval of lockfiles,
fixtures and native tools. An ordinary worktree already has project setup and configured checks. Running those
checks lets proposed code execute as the host user, including before independent review.

## Decision

When a user pipeline pins a native worker without `file` or `access`, resolve its access to `workspace`.
This combination was previously invalid. No per-project or per-workspace grant is required. Show the effective
access on the stage and bind it to the attempt. Native reviewers in that pipeline default to read-only
exploration of the committed revision. Do not change Pi defaults, one-file workers, explicit isolation,
standalone inline reviewers or existing sessions.

Keep the CLI processes separate from the checkout and the workbench credentials. Use the same scoped
workspace tool and bundled project-wiki skill. Apply each permitted edit immediately to the assigned Git
worktree. Compare pending paths and bytes against the expected edits before and after operations. Run the
project's actual check and test actions in the worktree and repeat mandatory gates after the server commits.
Require the exact tested tree, full independent review and separate publication approval. Preserve interrupted
work without replay or reset. Keep Unity coding and external MCP requests blocked until supported separately.

## Consequences

Only use workspace access where host execution is acceptable. Project commands have the normal host action
environment, network and filesystem permissions. File filtering in the workspace tool is not a sandbox for
those commands. Local watchers can also react to changes. An interrupted worker can leave changes on disk.
Use explicit isolation when host execution is inappropriate. Never fall back from isolated to workspace access.
