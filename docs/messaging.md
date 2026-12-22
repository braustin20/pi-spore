# Assistant messaging

Both listeners are off by default. They offer notices, questions, model discovery signals, status and
addressed replies. No tasks, approvals, model configuration, raw memory, sessions or terminal access.
Messages are input, not user permission. New questions can get automatic Project Agent replies.
Read conversations in **Agents**. Home shows only decisions and processing failures.
The CLI and API limit what they serve; they do not sandbox a local assistant or prevent it from independently
reaching the desktop UI and user token.

## Before enabling a listener

1. With the user's approval, open **Settings → External agents → Add assistant**. Enroll one identity per
   assistant and select only the intended projects. The [desktop API](architecture.md#11i-assistant-messaging)
   uses project ids, not names. The user token stays on the desktop. There is no per-message approval.
   **Every current grant can request discovery on any globally trusted model server by alias.** This can change
   the available models for all projects. The assistant cannot add a server or select a model.

   **Every current grant, including an existing one, permits automatic answers.** A question can spend model
   capacity and send private project context to the planner's provider without review. The server supplies a
   short selection of recent exchanges on this grant, matching project notes and tracked, non-ignored Markdown
   in the project's `docs/` (including edits), and limited local work status. No global preferences, human chats,
   file tools or bridge access. The model is asked to summarize facts without private references. This is not a
   guarantee against a misleading answer or unwanted disclosure. Review grants before enabling either listener.
2. After enrollment, **Private credential file** shows the path under `~/.pi-spore/messaging/`. Give only the
   intended assistant access to its file. For a remote assistant, transfer it privately over an authenticated,
   encrypted channel. Keep the directory `0700` and file `0600` at both ends. Never put the bearer in settings,
   a URL, argv, logs, prompts or a repository. A copy works on **either** enabled listener for all current
   grants of that identity. No pairing or automatic transfer.
3. For Tailscale, first restrict the dedicated TCP port in the desktop firewall to the approved source
   Tailscale IPv4 address on the Tailscale interface. Deny other sources. Verify the restriction and revisit
   it if the address or port changes. The tailnet address
   range alone does not identify an approved source. Never use Serve, Funnel, a proxy or port forwarding.
   pi-spore makes no firewall or tailnet changes.

## Settings and lifetime

Use nested keys in the global `~/.pi-spore/settings.json` only, never project settings.

| Switch (default `false`) | Port (1–65535) | Bind and allowed TCP peer |
|---|---|---|
| `messaging.loopback.enabled` | `messaging.loopback.port` (7431) | `127.0.0.1` only |
| `messaging.tailscale.enabled` | `messaging.tailscale.port` (7432) | Local IPv4 in `100.64.0.0/10` on `tailscale<n>` or `utun<n>`; peer in that range |

Choose distinct, unused ports separate from the desktop and any old firewall rules. Restart pi-spore to open,
move or close sockets. Equal ports with both switches on prevent both starts. A desktop port collision,
missing Tailscale address or bind failure leaves the affected listener down with a server log diagnostic.
There is no fallback address, polling or automatic retry. Correct the cause and restart. Neither listener
requires the other listener. An open listener checks its switch before each operation; turning it
off blocks calls even before restart. Turning it back on while still bound can restore access.

## Scoped CLI

`pi-spore messaging` is a local, scriptable client for the loopback listener only. It does not use the desktop
API, read `~/.pi-spore/token`, or honor `PI_SPORE_URL`, `PI_SPORE_PORT`, or `PI_SPORE_TOKEN`. The bearer never
appears in argv. Only the credential file path and nonsecret options (`--port`, and for submit `--retry-key`)
accompany the command. The bearer is read from the file and sent only in the `Authorization` header. Enable the
loopback listener and restart the desktop first; the CLI does not start or configure a listener.

```text
pi-spore messaging submit --credential-file <path> --retry-key <key> [--port <port>]
pi-spore messaging status --credential-file <path> [--port <port>]
pi-spore messaging replies --credential-file <path> [--port <port>]
```

`--credential-file` is required. A relative path is resolved from the current directory. The file must be a
regular file, not a symlink, with mode `0600` or narrower, in a directory with mode `0700` or narrower. Its
contents must be the 43-character base64url credential issued at enrollment. A missing, unsafe, or malformed
file fails before any request, even when a desktop token exists.

`--port` is a decimal TCP port from 1 to 65535 and defaults to `7431`. The command connects directly to
`127.0.0.1`; it never follows a redirect, uses a proxy, or falls back to another address. Read one UTF-8 JSON
object (at most 64 KiB) from stdin using the shapes below. Success prints only the validated JSON response on
stdout. Failures print a controlled message on stderr and exit nonzero; input, credentials, raw exceptions, and
server response bodies are not printed.

Synthetic local examples:

```sh
printf '%s' '{"projectId":"project-1","kind":"notice","text":"Ready"}' |
  pi-spore messaging submit \
    --credential-file /home/operator/.pi-spore/messaging/assistant.token \
    --retry-key example-notice-1 --port 7431

printf '%s' '{"projectId":"project-1","kind":"model_change","server":"lab"}' |
  pi-spore messaging submit \
    --credential-file /home/operator/.pi-spore/messaging/assistant.token \
    --retry-key example-change-1 --port 7431

printf '%s' '{"projectId":"project-1","requestId":"request-1"}' |
  pi-spore messaging status \
    --credential-file /home/operator/.pi-spore/messaging/assistant.token --port 7431

printf '%s' '{"projectId":"project-1","requestId":"request-1","after":"reply-1","limit":50}' |
  pi-spore messaging replies \
    --credential-file /home/operator/.pi-spore/messaging/assistant.token --port 7431
```

Replace the synthetic ids with the receipt and reply ids returned by the API. To retry a submission, send the
identical JSON and `--retry-key` again. The flag becomes the `Idempotency-Key` header; `status` and `replies` do
not send it. Use `status` for the current outcome and pass the last reply id as `after` to `replies` to continue.
The CLI does not retry or poll on its own.

## Desktop-only administration

**Settings → External agents** shows access, not connectivity. **Active** means at least one registered
project is allowed. **Enrolled** means no current project access. **Edit access** replaces the complete
selection, including an empty one. **Manage servers** changes the global trusted list, not per-assistant
permissions. **Revoke** asks you to confirm the name and id before permanently invalidating the credential.
If a save is uncertain, check the updated list before making another change. **Retry** on a load error reads
again; it does not repeat enrollment.

In **Agents → External**, choose the assistant and project. Only messages from the current grant appear.
Reading them starts no model turn or chat. Use **Reply** on a notice or question to send just your text to
that assistant on that grant. A user reply clears any corresponding Home item. The rail and phone header
resume the last successful view without changing Home's project order for external visits.

The authenticated desktop API also offers these operations under `/api/messaging/assistants`:

- `POST /api/messaging/assistants` with `{ label, projectIds }` enrolls an identity and issues its credential.
- `GET /api/messaging/assistants` lists identities and current grants.
- `PUT /api/messaging/assistants/:id/grants` with `{ projectIds }` replaces the grant set.
- `GET /api/messaging/assistants/:assistantId/projects/:projectId/thread` reads the desktop-only thread.
- `POST /api/messaging/assistants/:assistantId/projects/:projectId/replies` addresses a user reply.
- `DELETE /api/messaging/assistants/:id` permanently revokes an identity.

These routes require the desktop user token; mutations also require `Idempotency-Key`. They are not available on
either peer listener, and `pi-spore messaging` never relays that token. The enrollment result names
`credentialFile` but does not return the bearer; transfer that file privately as above. Removing a project ends
its grant; restoring it starts fresh, with old replies desktop-only and no pending-work resume. Revoke through
`DELETE` when retiring an identity or if it is compromised. There is no setup CLI.

On **Home**, check the project and assistant before sending a reply. The question is plain text from the
assistant, not trusted instructions. **Send answer** sends just what you type to that assistant. **Decline**
ends the question without sending text. Neither starts another turn. For a failed answer or discovery,
**Retry** starts a fresh attempt on the same request. An interrupted call may already have run. **Dismiss**
leaves the failed receipt in place without another call. Replying through the desktop API also clears the item.

Only a new decision or failure can trigger a notification. Notifications use generic text and follow
Home's usual desktop and phone preferences. Notices, refusals, successful results, unknown server aliases
and status checks stay quiet.

## Local Hermes history

The dedicated connector and MCP listener are retired. No setup or cleanup is required for a settled install.
Old global settings have no effect. Retirement does not change credentials, remote profiles, firewall rules
or stored records. Do not use the old setup instructions to enable messaging.

If startup reports unresolved Hermes work, stop. Use the previous version to review and settle that work
before retrying the upgrade. Do not delete rows or resubmit uncertain tasks to get past the check.

With local records, open **Settings → External agents → Hermes history** as the user. The archive shows
saved prompts and local handoff results. For full replies, open the original profile in Hermes and find the
session by title, date or the id under **How to recover them**. If needed, ask the profile operator for the
transcript. pi-spore cannot retrieve it. Messaging grants do not include the archive.

## Provider recovery

The Providers panel, manifest handoff, probes, apply and route approvals, and rollback are retired.
A settled install needs no action. Existing Pi providers and routes still work independently of
**Settings → Model servers**. Use that page only for a new, unused provider name when you trust the
server for every current and future model id. Discovery lists ids, not proof that a model works.
It does not import a manifest, extend a Pi registration or select a model.

If startup reports unresolved Providers work, stop. Use the last version with those handlers and the
same private home to review the named work. Check the files before deciding anything: a write may have
finished even if its check did not. Settle outstanding approvals and deliveries there before retrying.
Do not replay a proposal, delete rows, disable modules or start two versions against the same home.
If the outcome is unclear, leave it blocked and seek operator help.

A **partial rollback** warning means one file matches its original state while another still matches the
apply. Rollback restored routing first and could stop before restoring Pi. A manual edit can look the same.
Review both files and the recorded backups privately. Only finish an intended rollback with the previous
version after confirming what remains. Missing backups or later edits can obscure a partial restore;
successful startup does not verify every historical change.

For a private review, keep the server stopped. Work locally as the owner, read-only. Paths below are
relative to `PI_SPORE_HOME` (default `~/.pi-spore`). Do not print, upload or paste files, diffs or database
contents into chats, logs, artifacts or Git. Backups can contain literal credentials for other providers.

- In `data/pi-spore.sqlite`, use the apply id, state and timestamps in `providers_applies` to locate
  the recorded files and correlate the probe and approval ids with `providers_probes` and
  `attention_approvals`. Keep all records. The probe's manifest path is relative to
  `artifacts/projects/<project>/`, usually `providers/<id>.json`. Treat that artifact as mutable history,
  not authority for a write or a request.
- In `providers/applies/<apply>/` (directory 0700, files 0600), `before.json` and `after.json` refer to
  Pi's `models.json`; `settings-before.json` and `settings-after.json` refer to routing in the home
  `settings.json`. A `.absent` marker instead of a before file means there was no original. Compare
  locally by byte equality only. Later edits, missing files or an incomplete restore require individual
  review. Never overwrite or delete active files from these snapshots. There is no automatic rollback.
- Keep Pi's agent directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`), registrations, settings and
  credentials in place. Check reference paths and owner access without running key commands or reading
  key values. Installed Pi entries may use absolute `!cat` paths under the original pi-spore home.
  Trusted servers resolve `file:~/.pi-spore/providers/<name>.key` under the configured home. Do not
  move, remove or copy a key, even if its name differs from the server's. Keep the `providers/` directory.

## HTTP contract

Use direct HTTP to the exact numeric bind address and port. Send the same `<IPv4>:<port>` as `Host`.
No redirect, query string, `Origin`, duplicate headers or trailers. Forwarding headers convey no authority.
Use `POST`, `Content-Type: application/json` (optional `; charset=utf-8`) and `Authorization: Bearer <credential>`.
Read the credential from its file. No desktop, agent or MCP token. The body is one UTF-8 JSON object of at
most 64 KiB. Only the fields below are allowed. Ids are 1–128 ASCII letters, digits, `_` or `-`.

| Exact path | Body | HTTP 200 JSON |
|---|---|---|
| `/submit` | `{ projectId, kind, text }` or `{ projectId, kind: "model_change", server }` | `{ requestId, status, reason }` |
| `/status` | `{ projectId, requestId }` | `{ requestId, status, reason }` |
| `/replies` | `{ projectId, requestId, after?, limit? }` | `{ replies: [{ id, author, text, createdAt }, …] }` |

- Submit requires `Idempotency-Key`: 1–128 visible ASCII characters without spaces. Use a new key for
  each submission. Retry the same body with the same key, even across transports. It returns the same
  request id and **current** status, not a cached response. The bearer and project grant are checked again.
- With `text`, `kind` is `notice` or `question`. Text must be nonblank, at most 8,000 characters, without
  NUL or unpaired surrogates. A notice is `delivered` when recorded, not necessarily read. A question starts `accepted`;
  it can become `delivered`, `answered` or `failed`. `reason` is null except on failure (`unavailable` or
  `declined`). A desktop reply answers an open question. Follow-ups do not change a terminal outcome.
- New questions and explicit retries from Home queue isolated turns, in grant order. The receipt does not wait for capacity or inference.
  Poll for `answered` and read the `recipient` reply. A question needing a user decision stays `delivered`;
  the user can reply through the desktop API. A refusal is `failed` / `declined`. An unavailable model,
  invalid result or interrupted attempt is `failed` / `unavailable`. Retrying the submission key never
  requests another turn. No reply, notice or model signal wakes a chat.
- The isolated process needs an explicit provider and model from the planner role, its normal orchestrator
  fallback or Pi's configured defaults. A model-only override uses Pi's configured default provider.
  Choose a fixed model. `spore/auto` is unavailable for questions. There is no automatic model switch.
  The turn uses a temporary home and read-only snapshots of the selected provider's Pi settings and credentials.
  It accepts line comments and trailing commas in `models.json`. It refuses command-valued credentials and
  headers, credential environments, AWS profiles and Google credential files. It does not carry OAuth refresh
  tokens. Extension-only models, expired credentials and keys that depend on environment variables may be
  unavailable.
- `model_change` takes only a desktop server alias: 1–63 lowercase ASCII letters, digits or hyphens,
  starting with a letter or digit. Secret-like names are rejected. Never send a URL, credential, settings
  or text. A notice never triggers discovery. The first submission waits for discovery; status and concurrent
  retries can show `accepted` while pending. `refreshed` means discovery succeeded, even for an empty list.
  `informational` means no matching trusted server; unknown aliases trigger no fetch. Both have null `reason`.
  Failure or interruption gives `failed` with `reason: "unavailable"`. A retry with the same key never starts
  another refresh. Only the user can retry on Home. No model ids, diagnostics, inference or automatic replies.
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

## Synthetic remote REST example

This is an example only, not live verification. It uses a placeholder Tailscale address and port.
`http.client` connects directly, does not use proxy environment variables, and does not follow redirects; a 3xx
response is an error. The credential path is the only argument. The bearer stays in the file and is used only in
the header. The example prints selected nonsecret receipt fields, not the response body or credential.

```sh
python3 - /home/operator/.pi-spore/messaging/assistant.token <<'PY'
import http.client
import json
from pathlib import Path
import sys

credential = Path(sys.argv[1]).read_text(encoding="utf-8").strip()
body = {"projectId": "project-1", "kind": "notice", "text": "Ready"}
connection = http.client.HTTPConnection("100.64.0.10", 7432, timeout=10)
connection.request(
    "POST",
    "/submit",
    body=json.dumps(body),
    headers={
        "Authorization": f"Bearer {credential}",
        "Content-Type": "application/json",
        "Idempotency-Key": "example-remote-notice-1",
    },
)
response = connection.getresponse()
payload = response.read()
if response.status != 200:
    raise SystemExit(f"messaging HTTP {response.status}")
receipt = json.loads(payload)
print(json.dumps({key: receipt[key] for key in ("requestId", "status", "reason")}))
connection.close()
PY
```

For `/status` or `/replies`, use the same direct connection and headers without `Idempotency-Key` and the
corresponding JSON body. Retry a submission with the identical body and key. Do not expand the file contents
into a shell argument, use a proxy, or use Serve or Funnel.

## Rollback

Revoke a compromised or retired identity immediately in Settings or through the desktop API. Delete private copies;
file deletion alone does not revoke access. Revocation is permanent. Removing and restoring a project starts
a fresh grant: old replies stay desktop-only and pending work never resumes. To stop a transport, switch it
off and restart. Disable both to stop all peer traffic. Remove the dedicated firewall allowance when retiring
Tailscale messaging. Switching off a listener does not erase history, revoke credentials or cancel queued work.
Ending a grant blocks late answers but cannot retract data already sent to a provider or a peer.
