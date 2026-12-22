# 0234. Retire the dedicated Hermes connector and keep local history

- Status: Accepted
- Date: 2026-12-22
- Requirements: R1.2, R1.6, R19.1–11
- Supersedes the remaining dedicated integration in [0202](0202-hermes-remote-teammate.md) and the listener
  decision in [0203](0203-hermes-mcp-port-locked-by-desktop-firewall.md). Clarifies the scope of
  [0226](0226-scoped-assistant-messaging.md).

## Context

The user accepted remote messaging and model discovery. Keeping the separate connector for old chats would
retain access to an entire remote profile. Turning it off by default would leave a second task channel that
old settings could reopen. Removing every trace would lose history and risk abandoning unfinished work.

## Decision

Remove the connector, MCP listener, actions, tools, bridge and old URLs. Keep the module identity and migrations.
Before module setup or job recovery, refuse startup on unresolved work, even if the module is disabled. Use
an earlier version with the handlers to settle it. Do not replay, delete or mark work resolved on upgrade.

Offer only a read-only view of local records under Settings → External agents, authenticated with the user
token. No agent or peer access. Do not use old settings or credentials. Do not change installed files,
remote profiles, network rules or stored data. [Q19](../open-questions.md#hermes) remains open.

Scoped messaging keeps its own grants, listeners, firewall requirements and limits. It does not inherit
tasks, approvals, session access or authority from the retired channel. Peer input is not user permission.
Provider setup is separate.

## Consequences

Old links and tool calls no longer work. The desktop can show saved prompts and local handoff results, not
fetch full replies. Recovery depends on access to the original profile and what it retained. A blocked upgrade
requires the previous version. Retirement neither revokes an old credential nor closes an old firewall rule.
