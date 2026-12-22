# Amendment 2026-11-26: the dedicated Hermes profile `pi-spore`

> Historical evidence, not current setup instructions. See [ADR 0234](../decisions/0234-retire-hermes.md).

- Date: 2026-11-26
- Amends: [hermes-setup.md](hermes-setup.md) (card Hermes 0.1) and [hermes-protocol.md](hermes-protocol.md)
  (card Hermes 0.2). Those two docs stay as the record of what was planned and probed then. This doc adds newer
  facts and one correction. Where they differ, this doc wins.
- Decision that uses these facts: [ADR 0202](../decisions/0202-hermes-remote-teammate.md).
- Status: **operator setup done on Unraid. Key moved to the desktop and auth probed from the desktop on
  2026-11-25 (card Hermes 0.4). The old `homelab-maintainer` integration key was retired on 2026-11-30 (card
  Hermes 0.5).**

## How each fact is marked

- **operator-reported, verified inside the container**: the operator (Homelab Maintainer, for the user) ran the
  check inside the Hermes container on Unraid on 2026-11-26 and reported the result. No pi-spore agent saw it.
- **operator-reported**: the operator reported a setting or an action. No check result came with it.
- **probed from the desktop**: a live request from the desktop by a card. Card Hermes 0.4 made the first ones, on
  2026-11-25 at 20:29-20:30 -08:00, against Hermes 0.23.3.
- **spike**: a fact from [hermes-protocol.md](hermes-protocol.md), probed on v0.23.3 against `homelab-maintainer`.

No key, token, or `Authorization` value appears in this doc.

## The profile

Operator-reported. Homelab Maintainer made a new profile `pi-spore` for pi-spore. It is not a clone of
`homelab-maintainer`. Do not make it again.

| Item | Value |
|---|---|
| Profile name | `pi-spore` |
| Profile API root | `http://hermes-docker:8642/p/pi-spore` |
| OpenAI-compatible base | `http://hermes-docker:8642/p/pi-spore/v1` |
| Advertised model id | `pi-spore` |
| Desktop key file | `~/.pi-spore/hermes/pi-spore.key`, folder `0700`, file `0600` |

These are the defaults of card Hermes 1.1 (`hermes.url`, `hermes.profile`, `hermes.keyFile`). The old
integration key `~/.pi-spore/hermes/homelab-maintainer.key` from the spike was retired on 2026-11-30. See
[Retired](#retired).

## Key move to the desktop

Card Hermes 0.4, 2026-11-25. The existing `pi-spore` key was moved. No new key was made.

1. Probed from the desktop: no receiving key pair existed. A fresh RSA 4096 pair was made on the desktop with
   `umask 077` in `~/.pi-spore/hermes/transfer/` (folder `0700`, `receive.key` `0600`). Only `receive.pub` left
   the desktop.
2. Operator-reported: Homelab Maintainer encrypted the existing key with RSA-OAEP, SHA-256, MGF1 SHA-256. It sent
   the base64 of the ciphertext and its SHA-256 as chat text, not as an attachment.
3. Probed from the desktop: the SHA-256 of the decoded 512-byte ciphertext **matched**
   (`d7efcde19c90390494492ad19184e5243cec9da3bb6927341800bee5fdee0cb0`).
4. Probed from the desktop: `openssl pkeyutl -decrypt ... -out ~/.pi-spore/hermes/pi-spore.key` wrote the key
   straight to its file, never to stdout. Only its mode and length were checked:

```text
drwx------ <user> ~/.pi-spore/hermes
-rw------- <user> 64 bytes ~/.pi-spore/hermes/pi-spore.key   (no newline, no non-printable bytes)
```

Card Hermes 0.5 deleted the receiving pair and these transfer files on 2026-11-30. See [Retired](#retired).

## What the profile does not have

Operator-reported. Nothing was cloned from `homelab-maintainer` or any other profile:

- no old conversations;
- no memories;
- no skills;
- no bot channels;
- no infrastructure credentials;
- no MCP entries.

The profile uses the shared model logins through Hermes's normal auth. Its only history is the setup tests below.

So the `pi-spore` profile is **not Homelab Maintainer's conversation**. It knows nothing that Homelab Maintainer
knows. No handoff from it to Homelab Maintainer exists.

## Not a sandbox

Operator-reported. The profile isolates **history and config only**. It does not isolate the OS or the file system.
Its terminal runs inside the Hermes container with the `local` backend. It can reach other files in that container.
No doc or UI may say that the profile is a sandbox.

## Auth isolation

Operator-reported, verified inside the container.

| Request | Result |
|---|---|
| `pi-spore` key on `/p/pi-spore/v1/capabilities` | 200 |
| no key on `/p/pi-spore/...` | 401 |
| `pi-spore` key on the default profile's endpoint | 401 |
| `pi-spore` key on `/p/homelab-maintainer/...` | 401 |
| default profile key on `/p/pi-spore/...` | 401 |
| `homelab-maintainer` key on `/p/pi-spore/...` | 401 |

Probed from the desktop (card Hermes 0.4), with the key read from its file:

| Request | Key | Result |
|---|---|---|
| `GET /p/pi-spore/health` | none | 200, `"version": "0.23.3"` |
| `GET /p/pi-spore/v1/capabilities` | `pi-spore` | 200. Every required flag from spike Q1 is `true`. No `clarify` flag. |
| `GET /p/pi-spore/v1/capabilities` | none | 401 `gateway_auth_failed` |
| `GET /p/pi-spore/v1/models` | `pi-spore` | 200, model ids `["pi-spore"]` |
| `GET /p/homelab-maintainer/v1/capabilities` | `pi-spore` | 401 `gateway_auth_failed` |
| `GET /p/pi-spore/v1/capabilities` | `homelab-maintainer` | 401 `gateway_auth_failed` |
| `GET /p/pi-spore/api/sessions?limit=50` | `pi-spore` | 200, 3 sessions, all source `api_server`, none of `homelab-maintainer` |

The capabilities `model` field says `hermes-agent`; `/v1/models` says `pi-spore`. Card 1.1 checks `/v1/models`.

The sessions (ids only, messages not read): `pi-spore-fallback-9f6d53fba0e8`, `pi-spore-setup-4c6b9dec5cd2`,
`pi-spore-setup-d71f82403bbe`. The default profile's endpoint was not probed from the desktop.

## Profile config

Operator-reported.

```yaml
approvals:
  mode: manual
  unattended_mode: deny
  single_query_mode: deny
  cron_mode: deny
command_allowlist: []
terminal:
  backend: local
  cwd: /opt/data/pi-spore-bridge
```

- API toolsets: `terminal` and `clarify` only.
- Hermes docs: `manual` asks for every command Hermes flags as dangerous. With `command_allowlist: []`, no flagged
  command is allowed ahead of time.

## Model routing

Operator-reported, verified inside the container.

- Primary: provider `nous`, model `openai/gpt-6.1-sol`.
- `fallback_providers: [{"provider": "openai-codex", "model": "gpt-6.1-sol"}]`.
- A fresh API request used the fallback and returned `PI_SPORE_FALLBACK_OK`. Its session record showed:
  - `billing_provider: openai-codex`;
  - `model: gpt-6.1-sol`;
  - `gateway_runtime.fallback_active: true`.
- The run API's runtime provider and model fields were **blank** in this build. Blank fields are not proof that
  routing failed. Read the provider and model from the session record.

Probed from the desktop (card Hermes 0.4): `POST /p/pi-spore/v1/runs` "Reply with the word pong and nothing else."
with `Idempotency-Key: pi-spore-migration-ik-1` and session `pi-spore-migration-1` answered 202, then `completed`
with output `pong`. Run runtime provider and model were blank. The session record showed model `gpt-6.1-sol` and no
provider field.

So Codex `gpt-6.1-sol` is the configured **fallback**, not the primary. Hermes owns this routing. pi-spore does not
change it (ADR 0202).

## Approval test

Operator-reported, verified inside the container. Nondestructive, on `pi-spore`, through the raw API (not through
pi-spore):

1. A print-only Python heredoc reached run status `waiting_for_approval`.
2. A pending approval control appeared.
3. `deny` answered HTTP 200.
4. The terminal tool recorded `exit_code=-1` and "BLOCKED: Command denied by user."

So on this profile the approval gate asks, and `deny` blocks.

## Correction of the spike's approval finding

[hermes-protocol.md](hermes-protocol.md) Q5 and Gap 1 say that a flagged `rm -r` ran with no prompt on
`homelab-maintainer`, and call this a security finding. That observation stays true. The conclusion changes:

- `homelab-maintainer` used `approvals.mode: smart` (operator-reported). `smart` can approve a low-risk flagged
  command on purpose. The spike already lists this as one of the skip branches.
- Which branch ran is **not known**. So the run does not by itself prove a bypass.
- Read "the approval system is broken" as: **not proven either way on `homelab-maintainer`**. The open approval items
  are acceptance items of card Hermes 1.5 (below). Gap 1 no longer blocks the phases on the `pi-spore` profile, but
  no phase that runs tools is done until card Hermes 1.5 proves them.

## Not changed

Operator-reported. The setup did not change:

- the Hermes dashboard;
- Tailscale;
- any listener;
- Docker;
- the approval settings of existing profiles.

No desktop MCP connection exists yet.

## Dashboard (port 9119)

Operator-reported, verified inside the container.

- Port 9119 listens on all container interfaces.
- An anonymous request to `/` reaches a login page.
- `/api/status` shows operational metadata.

This proves no auth bypass and no WAN exposure. pi-spore does not use the dashboard. The operator review is card
Hermes 0.6, separate from pi-spore's work.

### Decision (card Hermes 0.6, 2026-11-26)

Probed from the desktop, read-only:

- The container has its own LAN address (`192.168.0.2`) and its own tailnet node (`hermes-docker`). The Unraid
  host publishes no Hermes port.
- Port 9119 answers on both: `/` redirects to `/login`, and `/api/status` answers without login. So any LAN machine
  reaches the login page, with or without Tailscale.
- `/api/status` reports `auth_required: true` and `auth_providers: ["basic"]`. `/api/sessions`, `/api/config`,
  `/api/profiles`, and `/api/logs` answer 401 without login. Auth fails closed on the endpoints tried.
- Port 9120 is refused on both addresses.

The user uses the dashboard from the desktop and the phone. **Decision: keep it as it is.** The home LAN is trusted,
and basic auth guards the dashboard. No bind, Tailscale, or Docker change was made.

Side finding, not acted on by the user's choice: port 8642 also answers on the LAN (401 without a key).

## Not yet verified

Do not mark these done until a card proves them:

- a positive human approval (`once`) that allows only the intended step (card 1.5);
- the approval timeout: an unanswered approval is blocked after `approvals.timeout` (card 1.5);
- approval and clarify round trips through the pi-spore UI (card 1.5);
- a clarify round trip at all: `clarify.request` on `/v1/runs`, then an answer (card 1.5);
- the Hermes-to-Pi MCP listener and its Hermes `mcp_servers` entry (cards 1.3, 1.4, 1.5).

## What happens to the spike's gaps

| Spike gap | Now |
|---|---|
| 1. Dangerous commands run without approval | Corrected above. `deny` blocks on `pi-spore`. The rest is card 1.5. |
| 2. The key reads every session of the profile | Accepted: the `pi-spore` profile holds only pi-spore and setup-test sessions (ADR 0202). |
| 3. Dashboard on 9119 | Card 0.6 decided 2026-11-26: kept on LAN and tailnet behind basic auth. |
| 4. Clarify is off | The `clarify` toolset is on for `pi-spore` (operator-reported). Capabilities still show no `clarify` flag (probed from the desktop). Round trip not verified. |
| 5. Listener needs setup | Still open: cards 1.3 and 1.4. |

The Evidence table of [hermes-setup.md](hermes-setup.md) was never filled in. The spike's probes reached
`homelab-maintainer` from the desktop, so the desktop did reach port 8642 on 2026-11-25. The other checks of that
table (LAN refusal, other tailnet devices, Funnel, the published ports) are still not recorded.

## Retired

Card Hermes 0.5, 2026-11-30. The old `homelab-maintainer` integration key is retired. The user approved each step
first. The user confirmed that no other client used the key.

1. Operator step: the user had Homelab Maintainer remove `API_SERVER_KEY` from `profiles/homelab-maintainer/.env`
   and restart the gateway. No report text was recorded; the probe in item 2 shows the old key no longer works.
2. Probed from the desktop, `GET /v1/capabilities`:

   | Key | Path | Result |
   |---|---|---|
   | old `homelab-maintainer` key | `/p/homelab-maintainer` | 401 |
   | none | `/p/homelab-maintainer` | 401 |
   | `pi-spore` key | `/p/pi-spore` | 200, before and after step 3 |

3. Desktop: `~/.pi-spore/hermes/homelab-maintainer.key` deleted.
4. Desktop: the card Hermes 0.4 files deleted: `transfer/receive.key`, `transfer/receive.pub`,
   `transfer/ciphertext.bin`, `transfer/pi-spore.key.enc.b64`, `transfer/decrypt.err`, and the spike's
   `transfer-rsa3072.pub.pem`. `transfer/mcp.token.enc` and `transfer/unraid-receive.pub` belong to the MCP token
   move and stay. The old sessions on both profiles stay: the user skipped that step.

The `homelab-maintainer` API prefix now refuses every request. The spike docs
[hermes-setup.md](hermes-setup.md) and [hermes-protocol.md](hermes-protocol.md) still name the old key as a record;
their commands against `homelab-maintainer` no longer work.
