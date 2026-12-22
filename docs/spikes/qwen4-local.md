# Spike: Qwen4-35B-A3B on the local RTX 4090 (card Qwen 4 bench 1)

> Historical evidence, not setup instructions. The [Providers workflow](../decisions/0235-retire-providers.md)
> is retired. See [private recovery](../messaging.md#provider-recovery).

Date: 2026-12-04. Card: "Qwen 4 bench 1" (plan `qwen4-bench`).

Question: does Qwen4-35B-A3B run on this desktop through an up-to-date Strata, and does it work with Pi?

Answer: yes. Streaming, tool calls, and thinking on and off work. Decode is about 165 to 190 tokens per second
with the MTP draft layer. It is added to Pi as a new provider, `strata-desktop`. The worker routing does not change.

## Machine

- RTX 4090 (24 GiB), Ryzen 9 7950X3D, 62 GB RAM, Linux (CachyOS).
- The desktop uses about 3.4 GiB of VRAM before any model loads.

## Versions

| Part | Version |
| --- | --- |
| Strata Terminal (`strata --version`) | 0.2.27, build 0.1.74.2 |
| Engine | `strata-q4-lite` 0.1.74, `linux-x86_64-cuda-cuda13` |
| Model | Qwen4-35B-A3B, Unsloth UD-IQ4_XS, server id `qwen4-35b-a3b-ud-iq4_xs` |

The latest release on 2026-12-04 was 0.2.27, not 0.2.26. It changes no engine; the Qwen 4 engine is still the one
from 0.2.26.

## Update path

The Terminal install, not a new checkout.

- The installer puts the Terminal in `~/.local/share/strata/terminal/<version>` and links `~/.local/bin/strata`.
  It checks the SHA-256 and the signed feed. It touches nothing outside those two places.
- The old checkout `~/LocalLLM/Strata/` (v0.2.11) is not changed. Its `git status` is the same as
  before.
- The Terminal reads the data folder from `~/.config/strata/settings.json`: `~/LocalLLM/Strata-data`.
  New files go in new folders there. Every old file in that folder has the same size and time as before.

Install, after reading `install.sh`:

```sh
curl -fsSL https://github.com/Niko1221/Strata/releases/latest/download/install.sh -o install.sh && sh install.sh
```

Update later with `strata update`.

## Pack

`strata launch --plan` at 64k context, port 8090, local only:

| Pack | Download | Plan warning |
| --- | --- | --- |
| Compact (`.strata`) | 23.4 GB | none |
| Balanced (`.strata`) | 34.5 GB | "may run slower" |
| UD-IQ4_XS (Unsloth GGUF) | 34.9 GB (33.9 model + 1.0 MTP) | none |

The plan's sizes include the PLE n-gram table (11.5 GB at q4), so Balanced is 34.5 GB, not 22.64 GB.

The user chose UD-IQ4_XS. It has no warning, it is Unsloth's pick for 24 GB, and it is the same kind of file as the
Qwen 3.8 Flash Next worker on Unraid. Pictures are off: in 0.2.27, UD builds with pictures on stop at load.

On disk: 50 GB in `Strata-data/models/qwen4-35b-a3b/` (the 20.5 GB weights, the 11.5 GB PLE shard, and a 19.9 GB
prepared trunk), plus 0.8 GB in `Strata-data/packs/qwen4-35b-a3b-ud-iq4_xs/`. The engine is in
`~/.local/share/strata/components/`. The first launch took about 7 minutes: 613 MB engine, 32 GB model at about
110 MB/s, then a one-time preparation.

## Launch

The key lives in `~/.pi-spore/providers/strata-desktop.key`, mode `0600`. It goes to Strata through an environment
variable, never in argv.

First start, which also downloads and saves the preset:

```sh
STRATA_DESKTOP_KEY="$(cat ~/.pi-spore/providers/strata-desktop.key)" \
  strata launch --family qwen4-35b-a3b --model ud-iq4_xs --context 128k --vision off --effort high \
  --tune skip --access local --port 8090 --api-key-env STRATA_DESKTOP_KEY \
  --save-preset qwen4-ud-iq4xs-128k --no-tui --yes
```

Start, after that:

```sh
STRATA_DESKTOP_KEY="$(cat ~/.pi-spore/providers/strata-desktop.key)" \
  strata launch --preset qwen4-ud-iq4xs-128k --api-key-env STRATA_DESKTOP_KEY --no-tui --yes
```

Stop:

```sh
strata launch --stop --preset qwen4-ud-iq4xs-128k
```

Status: `strata launch --status`. Engine log: `~/.local/state/strata/launch/qwen4-ud-iq4xs-128k.engine.log`.

What Strata chose: `--max-context 131072`, `--kv int8`, `--batch 3`, the MTP draft layer (926 MiB of VRAM), the PLE
table in RAM, and an expert cache sized to the free VRAM (about 14.6 GiB). Not all experts fit on the card; the
decode hit rate of the expert cache was 97 to 99.6 percent.

Sampling: the server default is `--effort high` (thinking on). Unsloth's sampling (temperature 1.0, top_p 0.95,
top_k 20, min_p 0) is set per request; the smoke and speed scripts sent it. Pi does not send these.

### Readiness

`GET /health` needs no key. It answers 200 as soon as the HTTP server is up, so the ready check is the body:
`"loaded": true`. The body also names the model, the family `qwen4`, and `max_context`.
`/v1/models` without a key answers 401.

### Rough edges

- `strata launch` prints the first 10 characters of the API key in its summary ("API key sq4-…••••"). Do not put
  that output in a chat or log. In this spike it reached the chat once, so the key was replaced and the server
  restarted with the new one.
- Strata keeps a copy of the key in its own files: `~/.config/strata/launch-presets/qwen4-ud-iq4xs-128k.json` and
  `~/.local/state/strata/launch/qwen4-ud-iq4xs-128k.json`, both mode `0600`. `strata launch --show-key` prints it.
- `strata connect pi --write` would replace the existing `strata` provider (port 8080) in `~/.pi/agent/models.json`
  and set it as Pi's default model. Never use `--write` here. `--check` alone writes nothing.
- The engine reads the PLE table from a file named `Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf`, though the pack
  is UD-IQ4_XS. That is how Strata ships it; it worked.
- With `--mtp off`, Strata still drafts with "suffix drafts" (a small n-gram guesser), so the draft counts are not
  zero.

## Smoke tests

All on 2026-12-04, against `http://127.0.0.1:8090/v1`.

| Test | Result |
| --- | --- |
| `strata connect pi --check --preset qwen4-ud-iq4xs-128k` | PASS prompt ("pong"), PASS tool call (`get_weather` with `{"city": "Paris"}`) |
| Streamed reply | PASS: 57 chunks, first token 0.2 s, `finish_reason: stop` |
| Tool call (`read_file`, streamed) | PASS: `{"path":"/etc/hostname"}`, valid JSON, `finish_reason: tool_calls` |
| Tool call (`add_numbers`, the manifest prompt) | PASS: `{"a":2,"b":3}` |
| Thinking on (`reasoning_effort: high`, and the default) | PASS: separate `reasoning_content`, `reasoning_tokens` > 0 |
| Thinking off (`reasoning_effort: none` or `off`, or `chat_template_kwargs.enable_thinking: false`) | PASS: no reasoning, `reasoning_tokens: 0` |
| Model id in `/v1/models` | `qwen4-35b-a3b-ud-iq4_xs`, context 131072, text input only |
| Long prompt | PASS: 107,675 prompt tokens, answered in 21.9 s |
| 3 requests at once | PASS: 3 × 300 tokens in 3.4 s, about 268 tok/s together (151 tok/s for one) |

## Speed

One request at a time, thinking off, 512 output tokens at most, a fresh prompt each time (pi-spore TypeScript
source). Speeds are from the server's `timings`. VRAM is the whole card after the request, desktop included.

| Prompt tokens | MTP | Prompt tok/s | Decode tok/s | Time to first token | Drafts accepted | VRAM used |
| --- | --- | --- | --- | --- | --- | --- |
| 7,219 | on | 4,378 | 188.7 | 1.7 s | 234 of 350 | 23,509 MiB |
| 29,789 | on | 4,705 | 182.7 | 6.4 s | 228 of 313 | 23,501 MiB |
| 58,431 | on | 3,648 | 164.8 | 16.1 s | 208 of 308 | 23,514 MiB |
| 7,223 | off | 4,942 | 140.4 | 1.5 s | 6 of 22 (suffix) | 23,498 MiB |
| 29,789 | off | 5,415 | 136.5 | 5.5 s | 7 of 37 (suffix) | 23,532 MiB |
| 58,428 | off | 5,211 | 132.6 | 11.3 s | 0 of 28 (suffix) | 23,487 MiB |

- MTP adds about 25 to 35 percent decode speed. Prompt reading is a little faster without it.
- Time to load: about 15 s for the model, 17 to 19 s for the whole `strata launch` with the model already on disk.
- Strata fills the card: about 23.5 of 24 GiB in use, at every context size.

### The GPU is shared

- A Unity editor or Unity gates on this desktop use the same card. Strata sizes its expert cache to the VRAM that is
  free when it starts. If Unity starts after Strata, one of them may run out of video memory. If Strata starts
  while Unity is open, its cache is smaller and decode is slower. Stop the Qwen 4 server before heavy Unity work.
- The old local `strata` server (port 8080, Qwen 3.8 Flash Next) and this one do not fit on the card together. Run one
  at a time. The worker on Unraid is not affected.

## Pi provider

- Pi provider name: `strata-desktop`. It names the desktop's Strata server on port 8090, not the model.
- Manifest: project artifact `providers/strata-desktop.json`, with
  `secretRef: file:~/.pi-spore/providers/strata-desktop.key`. It passed `parseProviderManifest`.
- It went to Pi through `propose_provider`. The probe passed and the user approved it on Home on 2026-12-04.
  Pi lists `strata-desktop/qwen4-35b-a3b-ud-iq4_xs`, and a Pi run streamed text and called the `read` tool. Pi
  reads the key with `!cat`, so `models.json` holds no key value.
- The provider flow (ADR 0205) gives one provider one model, and it never changes an existing provider. If this
  server later serves another model, that model needs a new manifest and a new provider name.
- History: the first name was `strata-qwen4`. The user rolled it back (with its route entry) and asked for a name
  that is not tied to the model.
- Not changed by the spike: the `strata` and `unraid-strata` providers, and `~/.pi-spore/settings.json` (the
  router's `localTargets`). Their checksums were the same as before the spike.
- After that, the user approved a separate route change. It adds `strata-desktop/qwen4-35b-a3b-ud-iq4_xs` as a
  second entry in `localTargets` (context 131072, budget 0.5, concurrency 3). The `unraid-strata` entry stays first
  and is not changed. A new session uses the first local target that Pi lists, so the worker still goes to Unraid.

## Next

The Qwen 4 server is stopped at the end of this spike, so the GPU is free. Cards 2 and 3 compare Qwen 4 with
Qwen 3.8 Flash Next on real work. Start the server with the start command above first.
