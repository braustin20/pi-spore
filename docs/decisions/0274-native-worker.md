# 0274. Accept a scoped native worker proposal, not a writable agent session

- Status: Accepted; amends [0006](0006-declared-pipelines.md), [0270](0270-runtime-sessions.md) and
  [0273](0273-native-review.md)
- Requirements: R1.4, R4.4, R6, R17.3

## Context

A native worker needs source and a way to change it. Mounting the checkout or exposing shell and Git tools
would also give it access to unrelated files, local settings and unreviewed side effects. A restart could
repeat a write. A receipt cannot prove that an agent finished or that checks ran on its proposed change.

## Decision

Keep Pi as orchestrator and default. Allow a separately named user pipeline to pin a one-shot Antigravity
worker, its model, effort and one existing source file. Refuse a project pipeline collision rather than run
a different worker with the same name. Keep the isolated CLI and read-only reviewers. Pass the worker the
brief, committed file and applicable instructions. Its only workbench call proposes a replacement, never
a verdict. Authorize one exact call and hold it in memory through normal shutdown.

Spore owns the write and commit. Bind them to the live attempt, clean assigned worktree, branch and pinned
inputs. Run the project's check and test before committing only the proposed bytes. Record the resulting
head with the worker report. Require independent review and the pipeline gates on that revision, whether
the reviewer uses Pi or a separate native session. No new model or publication authority follows.

## Consequences

This gives up general editing, multi-file tasks and interactive recovery. The CLI cannot run project code,
but the trusted project actions run on the host and may execute the proposed code before review. Use only
where that is acceptable. Git and SQLite do not share a transaction. Interruption can leave a local edit,
an index change or an unreported commit. Never replay or undo it automatically. Inspect the workspace
before starting another pass.
