# 0236. Share one local messaging thread per project

- Status: Accepted
- Date: 2026-12-22
- Requirements: R16.1, R19.9–13
- Amends [0226](0226-scoped-assistant-messaging.md) for loopback. Clarifies
  [0228](0228-model-change-receipts.md) and [0229](0229-isolated-project-answers.md).

## Context

Per-assistant credentials separate local conversations but require enrollment, project selection and private
file handling for every client. The user wants local scripts to work without setup on a single-user desktop.

## Decision

The bound listener determines access. Both listeners remain off by default. Enabled loopback accepts no
Authorization header. Any client that can reach it may use any registered project, including future ones.
The CLI uses only loopback, without a credential. Reject old authenticated calls rather than silently moving
private messages into a shared conversation. Tailscale still requires a bearer and current project grant.
Do not move old messages, even those originally sent over loopback.

Create one Local thread on the first submission per project. Its internal owner cannot authenticate and
has no setup controls. All local callers share retry keys, recent exchanges and access to replies in that
project. The optional sender is unverified display text. Keep the first label on retry. Messages are not
user authorization. Never mix local and remote thread data.

Local questions can trigger isolated answers. Local model change signals can request discovery on any
trusted server. Check project registration at access, dispatch and publication. Disabling loopback blocks
new calls, not accepted work or desktop history.

## Consequences

There is no local per-client isolation or revocation. A local process can incur charges, disclose private
context to a provider, learn project facts or affect model availability across projects. Keep loopback off
where that is unacceptable. An already-enabled listener gains this scope on upgrade. See the
[operator guide](../messaging.md) before restarting.
