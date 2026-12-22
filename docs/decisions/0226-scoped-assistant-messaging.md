# 0226. One messaging grant per assistant and project

- Status: Accepted; amended by [0229](0229-isolated-project-answers.md) (automatic project answers)
  and [0236](0236-shared-local-messaging.md) (credential-free shared loopback and CLI).
  [0234](0234-retire-hermes.md) retires the separate connector without changing messaging grants or listeners.
- Date: 2026-12-21
- Requirements: R1.2, R1.6, R3.10, R16.1, R16.2, R19.9–11
- Supersedes [0202](0202-hermes-remote-teammate.md) in part, only for the new messaging channel.

## Context

The user wants to exchange messages with the assistants they already use, locally and over the tailnet.
The Hermes connector uses a dedicated profile with its own sessions and an MCP task path. Each incoming task
needs the user's acceptance. Reusing that path would require a separate assistant or grant access to the usual
assistant's sessions, and would treat a question like a request to run work.

## Decision

- The desktop user grants an assistant access once per project, not once per message. A separate bearer identifies
  the assistant. Neither a label nor text from a peer conveys authority. Allow only messages, questions and replies.
  No tasks, approvals, model configuration, raw memory, Hermes sessions or terminal. The Project Agent and its
  permissions do not change ([0218](0218-project-agent.md)).
- Persist each grant with its own id. Removing a project from the grant set ends that grant. Adding it again
  starts fresh. The desktop keeps history, but a new grant must never resume old work or expose earlier replies.
  Revoking an assistant permanently ends all its grants. Enroll again with a new identity and credential.
- Store only a verifier in SQLite. Create the credential in a fresh private file under the app home. Return the
  location, never the bearer. The operator transfers it privately. No automatic pairing or secret export.
- Setup, storage, desktop replies, the scoped CLI and the [peer API](../messaging.md) are built.
  The API uses two independent listeners, one on loopback and one on the desktop's Tailscale address,
  on separate ports, both off by default. Both accept only messaging credentials, with the same scope.
  No Serve or Funnel. The operator must separately restrict
  the Tailscale port to the approved source in the desktop firewall, as in [0203](0203-hermes-mcp-port-locked-by-desktop-firewall.md).
  pi-spore makes no network changes. Desktop authentication and phone access stay as in
  [0143](0143-phone-over-tailscale-serve.md).

## Consequences

The usual assistant can participate without giving pi-spore a profile key. In exchange for fewer prompts, a
stolen bearer can act within all its current grants until revoked. Check the current grant on each operation,
including replay. The CLI and API limit what they offer, not what a process can do. A local process can still
reach the desktop UI and its user token independently. There is no process sandbox.

The existing Hermes connector, dedicated profile, per-request acceptance, MCP port and firewall rule remain
unchanged. [Q19](../open-questions.md#hermes) remains open.
