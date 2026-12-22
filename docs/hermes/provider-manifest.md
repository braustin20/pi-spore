# Runbook: check a provider on the server and write its manifest

> Historical instructions only. Do not run these steps or copy keys. The workflow is
> [retired](../decisions/0235-retire-providers.md). See [private recovery](../messaging.md#provider-recovery).

Card Hermes 3.3. [ADR 0204](../decisions/0204-provider-manifest.md) (the manifest) and
[ADR 0205](../decisions/0205-provider-apply-and-rollback.md) (the desktop probe and apply).

**Status, 2026-11-30: tried on Strata. Every check passes with the 1024-token caps.** Card Hermes 3.4 used it to
write a manifest and ran it through the desktop probe, apply, and rollback. See [Tries](#tries).

Homelab Maintainer checks one inference service that already runs on Unraid. It writes a provider manifest, version
1. The user relays the manifest to pi-spore by hand. pi-spore probes the service again from the desktop, and the user
approves each change on Home.

## Who does what

| Who | Does | Never does |
| --- | --- | --- |
| The user | Gives Homelab Maintainer [the prompt](#the-prompt), reads the reply, saves the manifest, puts the key file on the desktop, approves on Home | Pastes a key value into a chat or a manifest |
| Homelab Maintainer | Runs read-only checks against one running service, writes the check report and the manifest | Stops, restarts, or changes a service; downloads or installs a model; changes approvals |
| pi-spore | Reads the manifest, probes it from the desktop, files the approvals | Starts or stops a service; applies anything without the user's yes |

There is no automatic handoff, in either direction:

- The Hermes profile `pi-spore` is not Homelab Maintainer. It has no infrastructure credentials, and only the
  `terminal` and `clarify` toolsets (ADR 0202). Do not use `ask_hermes` for this check.
- No approved mechanism sends a task from pi-spore to Homelab Maintainer. A later ADR may add one. Until then, the
  user carries the prompt there and the manifest back.

## Rules

These rules are also in the prompt.

1. **Read-only.** The check only sends HTTP requests to a service that already runs. It does not stop, restart,
   replace, or reconfigure Strata or any other service. A change like that is a separate request from the owner,
   approved there, not here.
2. **No model download.** Downloading or installing a model (Radiance, Qwen 4, or any other) is a separate owner
   request with its own approvals. This runbook does not do it. If the wanted model is not served yet, stop and say
   so.
3. **No secret values.** `secretRef` is a name only: `none`, or `file:~/.pi-spore/providers/<name>.key`. A key value
   never goes into the manifest, the report, a chat, a log, or the shell history. pi-spore refuses a manifest with a
   string that looks like a key, and names the field.
4. **Approvals stay on.** Do not change the approval settings of any Hermes profile for this.
5. **Write down what was tested.** A capability is `true` only if a check proved it. A number comes from a check or
   from the service's config, and the report says which.

## Steps for the user

1. **Pick the service.** It must already run and serve the model. Note its name, for example "the llama.cpp server
   that serves Strata".
2. **Ask Homelab Maintainer.** Copy [the prompt](#the-prompt) into a Homelab Maintainer chat. Fill in the three
   `<...>` values at the top. Approve its commands as usual. They must all be read-only; refuse any other.
3. **Read the reply.** It has a check report and one JSON manifest. Look for:
   - every check `pass`, or the manifest left out with the reason;
   - no key value anywhere;
   - `endpoint` and `health.url` reachable from the desktop (tailnet or LAN), not `localhost`.
4. **Put the key file on the desktop.** Skip this if `secretRef` is `none`. Otherwise make the file it names, mode
   0600, and put the key in with an editor, so the key is not in the shell history:

   ```sh
   mkdir -p ~/.pi-spore/providers
   install -m 600 /dev/null ~/.pi-spore/providers/<name>.key
   "$EDITOR" ~/.pi-spore/providers/<name>.key
   ```

   `~/.pi-spore` is pi-spore's home (`PI_SPORE_HOME` overrides it). The file holds the key on one line.
5. **Save the manifest as a project artifact.** Its path is `providers/<id>.json` in the project artifacts
   (ADR 0204, decision 6). Use one of these:
   - In a workspace or planner chat of the project, paste the manifest and say: "Save this as the project artifact
     `providers/<id>.json` and call `propose_provider` with it." This is the card Hermes 3.2 flow.
   - Or save the file by hand at `~/.pi-spore/artifacts/projects/<project id>/providers/<id>.json`, then ask a chat to
     call `propose_provider` with `providers/<id>.json`.
6. **Approve on Home.** pi-spore probes the service from the desktop: health, the model list, one streaming
   generation, one tool call. If the probe fails, nothing is filed and the chat hears which check failed. If it
   passes, Home shows an "Add provider" approval (yes 1, Pi's `models.json`). When Pi already has a provider with
   the manifest `id`, the same endpoint, and the same api, it is an "Add model" approval that adds only the model. After a good apply, Home shows a
   separate "Route spore/auto" approval (yes 2, `router.localTargets`). Each yes is its own decision.
7. **Write down the try.** Add a row to [Tries](#tries).

## The prompt

Copy all of this into Homelab Maintainer. Fill in the three values at the top first.

````text
Task: check one running inference service and write a pi-spore provider manifest, version 1.

Service: <which service, for example "the llama.cpp server that serves Strata">
Model: <the model it should serve>
Manifest id: <lowercase slug, for example strata-qwen-2026-11-30>

Rules. Follow all of them. If one blocks the task, stop and tell me which one.
1. Read-only. Only send HTTP requests to the service as it runs now. Do not stop, restart, replace, update, or
   reconfigure this or any other service, Strata included. If a check needs a change, stop and ask me; that is a
   separate request with its own approval.
2. Do not download or install any model. If the model is not served, stop and say so.
3. Never print, log, or write a key value. Not in the report, not in the manifest, not in a command line I can read.
   Read the key into a shell variable from where the service keeps it, and use the variable.
4. Do not change approval settings on any profile.
5. Write down what you tested and how. Mark a capability true only if a check below proved it.

Set these in your shell (KEY only if the service takes a key; else leave it empty and drop the -H lines):
  BASE=<the OpenAI-compatible base URL as the desktop reaches it, on the tailnet or LAN, ending in /v1>
  HEALTH=<the health URL, as the desktop reaches it>
  MODEL=<the exact model id from check 2>
  KEY=<read from the service's config or secret store; never echo it>

Checks. Run them in order. Record pass or fail, and the numbers.
1. Health answers 2xx, with no key:
   curl -sS -o /dev/null -w '%{http_code}\n' "$HEALTH"
2. Model list. Copy the exact served id, character for character:
   curl -sS "$BASE/models" -H "Authorization: Bearer $KEY" | jq -r '.data[].id'
3. One streaming generation. It must stream text, and its usage must report 1 to 1024 completion tokens. The cap is
   1024, so a model that reasons first still has room for text:
   curl -sS -N "$BASE/chat/completions" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
     -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"Say OK.\"}],\"stream\":true,\"stream_options\":{\"include_usage\":true},\"max_tokens\":1024}"
4. One tool call. It must return a call to add_numbers with integer a and b. The cap is 1024 tokens, so a model
   that reasons first still has room for the call:
   curl -sS "$BASE/chat/completions" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
     -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"Use the add_numbers tool to add 2 and 3. Do not answer in words.\"}],\"max_tokens\":1024,\"tool_choice\":\"required\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"add_numbers\",\"description\":\"Add two integers\",\"parameters\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"integer\"},\"b\":{\"type\":\"integer\"}},\"required\":[\"a\",\"b\"],\"additionalProperties\":false}}}]}"
5. Context. Read the context one request gets from the service config (llama.cpp: --ctx-size divided by
   --parallel). Then send one request whose prompt is about 75% of it, and record usage.prompt_tokens. If you
   cannot run it, say so; the number then comes from the config only.
6. Concurrency. Read the slot count from the config (llama.cpp: --parallel). Run that many copies of check 3 at
   once. All must pass. Record the number that passed.
7. Speed. Ask for about 256 tokens once (no stream). Record output tokens per second from the server timings
   (llama.cpp: timings.predicted_per_second), or completion_tokens divided by the generation time.
8. Reasoning and images. Mark reasoning true only if a reply carried separate reasoning (for example
   reasoning_content). Mark images true only if a request with an image worked. Otherwise false.
9. Warm-up. Take the seconds from service start to health 2xx from the logs of the last start. Do not restart
   anything to measure it. If the logs do not show it, use 0 and say so in notes.

If check 1, 2, 3, or 4 fails, write no manifest. Report what failed.

Output.
A. A check report: each check, pass or fail, the numbers, and the command shape you used (no key).
B. Which key the desktop needs: none, or where on the server the key lives (its name or location, never its
   value). I will copy it to the desktop myself.
C. One JSON object, exactly this shape. No other fields. No comments.
{
  "manifestVersion": 1,
  "id": "<manifest id from the top>",
  "createdAt": "<now, UTC, like 2026-11-30T14:05:00Z>",
  "createdBy": "homelab-maintainer",
  "supersedes": "<the id of the manifest this replaces; leave this field out if none>",
  "endpoint": "<BASE>",
  "api": "openai-completions",
  "model": "<MODEL, exact>",
  "tested": {
    "at": "<when you ran the checks, UTC>",
    "contextWindow": <check 5>,
    "maxOutput": <largest output you allow per request; not more than contextWindow>,
    "concurrency": <check 6>,
    "outputTokensPerSecond": <check 7>,
    "prompts": ["Say OK.", "Use the add_numbers tool to add 2 and 3. Do not answer in words."]
  },
  "capabilities": { "streaming": <check 3>, "tools": <check 4>, "reasoning": <check 8>, "images": <check 8> },
  "health": { "url": "<HEALTH>", "warmupSeconds": <check 9> },
  "secretRef": "<none, or file:~/.pi-spore/providers/<lowercase-name>.key>",
  "notes": "<optional, plain text, at most 2000 characters: what was tested and how, and anything from config only>"
}

Field rules:
- id, createdBy, supersedes: lowercase letters, digits, and dashes, starting with a letter or digit, at most 63.
- Times: UTC ISO 8601 with a Z.
- endpoint and health.url: http:// or https://, no user:password@, no ?query, no #fragment.
- api: openai-completions for /v1/chat/completions. Use openai-responses only if you tested /v1/responses instead.
- secretRef: only none or file:~/.pi-spore/providers/<name>.key. It is a file name on the desktop, not the key.
  No env: values, no other paths.
- No string may look like a key: no sk-, hf_, ghp_ style values, no "Bearer ...", no "token: ..." or
  "api_key=..." pairs, no runs of 32 or more letters and digits. pi-spore refuses the whole manifest if one does.
````

## Fill the fields

How each field maps to the checks, and what pi-spore does with it.

| Field | From | Used for |
| --- | --- | --- |
| `endpoint` | The base URL, ending in `/v1` | The desktop probe calls `<endpoint>/models`, `/chat/completions` or `/responses`; Pi's `baseUrl` |
| `api` | The API the checks used | Pi's dialect, and the probe's request shape |
| `model` | Check 2, exact | The probe looks for it in the model list; Pi's model id |
| `tested.prompts` | The prompts the checks used | The probe sends the first one as its streaming check, so keep it tiny |
| `tested.contextWindow` | Check 5 | Pi's `contextWindow`; the router target's window |
| `tested.maxOutput` | Config | Pi's `maxTokens` |
| `tested.concurrency` | Check 6 | The router target's sessions at once |
| `tested.outputTokensPerSecond` | Check 7 | Shown with the probe; not routed on today |
| `capabilities` | Checks 3, 4, 8 | `reasoning` sets Pi's `reasoning` and the router's thinking; `images` adds image input |
| `health` | Check 1 and 9 | The probe's first check, with no key; the router's health URL |
| `secretRef` | Reply part B | The desktop reads the key from that file; Pi reads it with `!cat` |
| `supersedes` | An older manifest of the same service, if any | Rollback: restore that one instead of removing the provider |

## Sample manifest

This sample passes the schema. `packages/shared/src/provider-manifest.test.ts` reads this block and checks it, so
keep it valid when you edit it.

<!-- provider-manifest-sample -->
```json
{
  "manifestVersion": 1,
  "id": "strata-qwen-2026-11-30",
  "createdAt": "2026-11-30T14:05:00Z",
  "createdBy": "homelab-maintainer",
  "endpoint": "http://unraid.tailnet.example:8080/v1",
  "api": "openai-completions",
  "model": "qwen3-coder-30b-a3b-instruct-q4_k_m",
  "tested": {
    "at": "2026-11-30T13:50:00Z",
    "contextWindow": 65536,
    "maxOutput": 8192,
    "concurrency": 2,
    "outputTokensPerSecond": 38.4,
    "prompts": ["Say OK.", "Use the add_numbers tool to add 2 and 3. Do not answer in words."]
  },
  "capabilities": { "streaming": true, "tools": true, "reasoning": false, "images": false },
  "health": { "url": "http://unraid.tailnet.example:8080/health", "warmupSeconds": 45 },
  "secretRef": "file:~/.pi-spore/providers/strata.key",
  "notes": "llama.cpp server. Context: --ctx-size 131072 with --parallel 2; one 49000-token prompt passed. Concurrency: 2 streams at once passed. Warm-up from the last start in the logs."
}
```

## Tries

One row per try with Homelab Maintainer. Write what was missing if it did not work. No key values.

| Date | Service and model | Result | Missing or changed |
| --- | --- | --- | --- |
| 2026-11-30 | Strata, `qwen3.8-flash-next-unsloth-ud-q4_k_xl` | Checks 1 to 3 passed. Check 4 failed. No manifest. Read-only; no key printed; no service or profile changed. | Check 4 answered 200 but used all 64 tokens (`finish_reason: length`) with no tool call. Check 3 showed separate reasoning, so the model likely spent the 64 tokens on reasoning. This does not prove Strata cannot call tools. The desktop probe had the same 64-token cap. Both caps are now 1024 tokens. Checks 5 to 9 not run. |
| 2026-11-30 | Strata, `qwen3.8-flash-next-unsloth-ud-q4_k_xl` | Checks 1 to 5, 7, and 8 passed. Check 6 failed. Check 9 not measured. No manifest. Read-only; no key printed; no service or profile changed. | Tool check passed with the 1024 cap: 117 tokens, `add_numbers` with a 2 and b 3. Check 6 (one copy of check 3, one slot) used all 32 tokens on reasoning with no text. Check 3 had passed with 26 tokens, so the 32 cap passes only by luck. The stream caps in the prompt and the desktop probe are now 1024 tokens. |
| 2026-11-30 | Strata, `qwen3.8-flash-next-unsloth-ud-q4_k_xl` | Checks 3 and 6 again, with the 1024 caps: both passed. Check 3: 23 completion tokens. Check 6: 1 of 1 slots, 36 completion tokens (above the old 32 cap). No reasoning override. Checks-only run, so no manifest. | Concurrency 1 proves one slot, not parallel requests. Check 9 not measured; the manifest uses `warmupSeconds: 0` and says so in `notes`. |
| 2026-11-30 | Strata, `qwen3.8-flash-next-unsloth-ud-q4_k_xl` | Checks 1 to 8 passed. Check 9 not measured. Manifest `strata-manifest-test` written; card Hermes 3.4 probed, applied, and rolled it back. Read-only; no key printed; no service or profile changed. | Context 196,529-token prompt passed. Images true. `maxOutput` 1024 is a client cap. See [Phase 3](../spikes/hermes-acceptance.md#phase-3-the-provider-flow-on-the-real-machines-card-hermes-34). |
