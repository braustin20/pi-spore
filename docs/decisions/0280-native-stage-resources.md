# 0280. Select installed CLI logins, fixed Context7 requests and Unity source access

- Status: Accepted. Amends [0273](0273-native-review.md), [0276](0276-native-codex.md),
  [0277](0277-isolated-native-coding.md) and [0279](0279-native-workspace-default.md).
- Requirements: R1.4, R6.2–R6.10, R10.4–R10.7, R17.3

## Context

A second CLI installation and login are difficult to maintain. Inheriting a user's entire profile would
also load arbitrary tools, settings and credentials. Neither CLI can enforce a fixed public documentation
query. Unity can run changed code when an editor imports scripts.

## Decision

Let a pinned multi-file stage in a user pipeline select `cli = "installed"`. Trust the installed provider
binary with its own login, not a profile directory. Check a fixed version without the login. Mount only a
private login file read-only. Keep dedicated installations as the default and never switch on error.

For workspace stages, broker one configured Context7 query through the existing scoped operation. Send
only the user-selected public arguments, not agent text or files. Bind both settings to stage evidence.

Allow Unity workspace source editing with the editor closed. Refuse a worktree with a Unity lock, preserve
asset metadata and keep the existing test gates and close approvals. Do not provide a live editor or grant
access through a global MCP profile. Keep explicit isolation offline for project actions.

## Consequences

Users must trust installed binaries and keep logins current. Personal account usage may be billed.
Context7 requests disclose the configured public query to an external service. Workers cannot choose their
own documentation searches. A lock check cannot prevent a user from opening Unity during an edit. As with
host checks, use trusted worktrees only. See [setup and limits](../native-coding.md).
