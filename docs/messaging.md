# Assistant messaging

Both listeners are off by default. They offer only notices, questions, status and addressed replies.
No tasks, approvals, model changes, raw memory, sessions or terminal access. Messages are input, not user
permission. There is no messaging CLI, UI or automatic responder yet. This API limits what it serves; it
does not sandbox a local assistant or prevent it from independently reaching the desktop UI and user token.

## Before enabling a listener

1. With the user's approval, enroll one identity per assistant and grant only the intended projects through
   the [desktop API](architecture.md#11i-assistant-messaging). The user token stays on the desktop. There is
   no per-message approval. Use the project id, not its name.
2. The enrollment result names a private credential file under `~/.pi-spore/messaging/`. Give only the
   intended assistant access to its file. For a remote assistant, transfer it privately over an authenticated,
   encrypted channel. Keep the directory `0700` and file `0600` at both ends. Never put the bearer in settings,
   a URL, argv, logs, prompts or a repository. A copy works on **either** enabled listener for all current
   grants of that identity. No pairing or automatic transfer.
3. For Tailscale, first restrict the dedicated TCP port in the desktop firewall to the approved source
   Tailscale IPv4 address on the Tailscale interface. Deny other sources. Verify the restriction and revisit
   it if the address or port changes. This is a separate rule from the Hermes MCP rule. The tailnet address
   range alone does not identify an approved source. Never use Serve, Funnel, a proxy or port forwarding.
   pi-spore makes no firewall or tailnet changes.

## Settings and lifetime

Use nested keys in the global `~/.pi-spore/settings.json` only, never project settings.

| Switch (default `false`) | Port (1–65535) | Bind and allowed TCP peer |
|---|---|---|
| `messaging.loopback.enabled` | `messaging.loopback.port` (7431) | `127.0.0.1` only |
| `messaging.tailscale.enabled` | `messaging.tailscale.port` (7432) | Local IPv4 in `100.64.0.0/10` on `tailscale<n>` or `utun<n>`; peer in that range |

Choose distinct, unused ports separate from the desktop and Hermes MCP ports. Restart pi-spore to open,
move or close sockets. Equal ports with both switches on prevent both starts. A desktop port collision,
missing Tailscale address or bind failure leaves the affected listener down with a server log diagnostic.
There is no fallback address, polling or automatic retry. Correct the cause and restart. Neither listener
requires Hermes or the other listener. An open listener checks its switch before each operation; turning it
off blocks calls even before restart. Turning it back on while still bound can restore access.

## HTTP contract

Use direct HTTP to the exact numeric bind address and port. Send the same `<IPv4>:<port>` as `Host`.
No redirect, query string, `Origin`, duplicate headers or trailers. Forwarding headers convey no authority.
Use `POST`, `Content-Type: application/json` (optional `; charset=utf-8`) and `Authorization: Bearer <credential>`.
Read the credential from its file. No desktop, agent or MCP token. The body is one UTF-8 JSON object of at
most 64 KiB. Only the fields below are allowed. Ids are 1–128 ASCII letters, digits, `_` or `-`.

| Exact path | Body | HTTP 200 JSON |
|---|---|---|
| `/submit` | `{ projectId, kind, text }` | `{ requestId, status, reason }` |
| `/status` | `{ projectId, requestId }` | `{ requestId, status, reason }` |
| `/replies` | `{ projectId, requestId, after?, limit? }` | `{ replies: [{ id, author, text, createdAt }, …] }` |

- Submit requires `Idempotency-Key`: 1–128 visible ASCII characters without spaces. Use a new key for
  each submission. Retry the same body with the same key, even across transports. It returns the same
  request id and **current** status, not a cached response. The bearer and project grant are checked again.
- `kind` is `notice` or `question`. Text must be nonblank, at most 8,000 characters, without NUL or unpaired
  surrogates. A notice is `delivered` when recorded, not necessarily read. A question starts `accepted`;
  it can become `delivered`, `answered` or `failed`. `reason` is null except on failure (`unavailable` or
  `declined`). A desktop reply answers an open question. Follow-ups do not change a terminal outcome.
- Poll replies in insertion order. `author` is `user` or `recipient`. `createdAt` is Unix time in milliseconds.
  Pass the last reply id as `after` to continue exclusively. `limit` is an integer from 1 to 100 (default 50).
  No push, WebSockets, setup, thread browsing, user reply or recipient transitions on these ports.

Application errors are JSON `{ error: { code } }` with no input or diagnostics:

| HTTP | Codes |
|---|---|
| 400 | `ambiguous_headers`, `missing_key`, `bad_request` (encoding, JSON or schema) |
| 401 | `unauthorized` (missing or malformed bearer header) |
| 403 | `bad_peer`, `bad_host`, `bad_origin` |
| 404 | `not_found` (path), `message_not_found` (unknown credential, no current grant, inaccessible request or cursor) |
| 405 | `bad_method` |
| 413 | `body_too_large` |
| 415 | `bad_content_type` |
| 422 | `idempotency_mismatch` (changed submission or key from an ended grant) |
| 429 | `rate_limited` (120 requests per minute per listener, counted before authentication) |
| 500 | `internal` |
| 503 | `listener_off`, `project_unavailable` |

## Rollback

Revoke a compromised or retired identity immediately through the desktop API. Delete private copies;
file deletion alone does not revoke access. Revocation is permanent. Removing and restoring a project starts
a fresh grant: old replies stay desktop-only and pending work never resumes. To stop a transport, switch it
off and restart. Disable both to stop all peer traffic. Remove the dedicated firewall allowance when retiring
Tailscale messaging. Switching off a listener does not erase history or revoke credentials.
