# Spike: which login keeps the Codex usage poll working

- Date: 2026-12-14
- Method: read the shape and the expiry claims of `~/.codex/auth.json` and `~/.pi/agent/auth.json` with a script that
  printed no token; ask `GET https://chatgpt.com/backend-api/wham/usage` with each login and print only the status;
  read pi-ai's `openai-codex` OAuth code; read pi-spore's service log.
- Question: why does the poll (ADR 0153) often answer 401 while the user is logged in to Codex, and can another login
  stay fresh?

## Answer

- **The Codex CLI token lasts 10 days.** Its `exp` claim is 240 hours after `iat`. The Codex CLI and the Codex app
  (its app-server daemon shares `~/.codex/auth.json`) refresh it only when they run. When neither has run for 10 days
  the token in the file is dead, and the poll answers 401 every minute until one of them runs. On 2026-12-14 the
  service log showed 401 at 09:15 and again after a restart at 15:39; at 16:20 the Codex app started and rewrote
  `auth.json` with a new 10-day token, and the poll answered 200 from then on.
- **Pi's `openai` login still answers 401**, with or without a `ChatGPT-Account-ID` header. Its token is for
  `api.openai.com/v1`, from a different OAuth client, and lasts 1 hour. This is the login the user has in Pi.
- **The user has no Pi `openai-codex` login**, so it was not checked live. From pi-ai's code
  (`auth/oauth/openai-codex.js`): it uses the same OAuth client as the Codex CLI, stores `access`, `refresh`,
  `expires` (epoch ms), and `accountId` under `openai-codex` in `<agent-dir>/auth.json`, and refreshes lazily: only
  when a Pi process uses an `openai-codex` model after `expires` has passed. Its token is almost surely the same kind
  as the Codex CLI's and would answer 200, but it goes stale the same way when no Pi process uses Codex.
- **`openai-codex` responses carry plan windows.** Spike Q11: `x-codex-*` headers on SSE and `codex.rate_limits`
  events on WebSocket, which the usage tap already reads. While pi-spore uses `openai-codex`, the poll matters less.

## What it means for the fix

- A second login helps only when it was used more recently than the Codex CLI. Neither login can be kept fresh
  without a refresh, which ADR 0153 rules out.
- The poll can tell an expired token from a rejected one without a request: the expiry is in the file.

## Result

- User decision, 2026-12-14: keep the Codex CLI login only, and make the poll expiry-aware. It reads the token's `exp`
  claim, sends nothing once it has passed, and says on which day the login expired and to open Codex or run `codex`
  once. A 401 for a token that has not expired says the login was rejected and to run `codex login`.
