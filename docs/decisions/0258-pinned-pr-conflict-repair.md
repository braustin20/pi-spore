# 0258. Only a verified implementation task may merge the pinned PR base

- Status: Accepted; amended by [0260](0260-verified-legacy-conflict-recovery.md)
- Date: 2026-12-25
- Requirements: R7.4, R9.2, R9.3

## Context

A PR can conflict with its base after publication. A worker normally cannot merge. A lane of a finished run
starts at the integration tip, so its usual diff would show the incoming base changes but could hide the loss
of the PR's own work. A prose exception alone would neither identify the allowed merge nor detect a moved tip.

## Decision

Reserve the first line of the approved brief for this request, using full Git commit IDs:

```text
PR-conflict: {"number":42,"base":"main","baseOid":"…","headOid":"…"}
```

Only a fresh implementation with independent review, check and test can use it. The request is not permission.
Pipelines verifies the tracked open PR, remote tips and owned clean worktrees and persists the target with the
run. Only the server-confirmed task may merge that base commit into its own branch at that head. The worker
rechecks immediately before merging. It stops for stale or ambiguous evidence, unrelated edits or a product
choice. It must not rewrite, publish, merge into base or merge the PR.

The result must join the original head and pinned base in that order. Only reviewed linear fixes may follow.
Review both comparisons and run the gates on the exact final revision. No cut or revise can inherit the task.
For a finished run the PR belongs to the run workspace. Recheck before integrating the reviewed lane commit
and before committing its staged tree. Keep the existing green-only, nonforce push to that PR (ADR 0165).
Ordinary publication permissions do not change.

## Consequences

This costs extra Git and GitHub reads. If evidence is missing or the target changes, stop rather than retarget.
If the remaining review rounds cannot cover a fix, the pipeline cannot pass it. Server checks control task
permission and acceptance, not shell access. Independent review still judges whether both edits survived.
