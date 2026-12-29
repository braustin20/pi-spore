# 0273. Permit a one-shot native Antigravity reviewer

- Status: Accepted; amends [0270](0270-runtime-sessions.md); amended for workers by [0274](0274-native-worker.md)
- Requirements: R1.4, R4.4, R6, R17.3

## Context

A Pi model using a provider is not the provider's native agent. Running another agent in a worktree would
expose the checkout, copied files and local tools. Treating its first tool result as a verdict would let a
failed or cancelled session pass review.

## Decision

Keep Pi as the default and the only worker and orchestrator. Only a user pipeline can explicitly select
Antigravity for a fresh reviewer. This is a narrow exception to R1.4 and the v1 exclusion of other agent
CLIs, not a general runtime picker. Pin its native model and effort. Never route, substitute, resume or replay.
Use the official ACP CLI in a disposable Linux mount and process namespace with a dedicated login seed,
no worktree or ambient tool configuration, and no client file or terminal capabilities. Pass a bounded
committed comparison inline. Trust the CLI to handle its own credentials and enforce permission checks;
do not rely on its sandbox flag to hide host files.

Expose just the existing workbench report tool over a session-local authenticated relay. Permission to make
one matching call is not permission to change the project or publish anything. Keep its validated arguments
in memory. Invoke the existing report operation only after the matching prompt ends normally, the session
closes and the process exits successfully. Revalidate the live attempt and revision. Keep the usual
independent review, gates, correction history and publication checks.

## Consequences

An interrupted attempt loses its provisional submission. A new attempt needs a fresh agent. There is no
native transcript to resume. This trades interactive investigation, portability and access to large or
omitted files for a narrow review surface. Use Pi for work needing artifact inspection or more context.
The CLI needs network access and a separate compatible login. This is not a VM or a defense against a
malicious CLI, compromised account or hostile local user.
