# 0204. A versioned, secret-free provider manifest hands a ready inference service to the desktop

- Status: Superseded for trusted servers by [0222](0222-trusted-model-servers.md) and otherwise by
  [0235](0235-retire-providers.md)
- Date: 2026-11-28
- Requirements: R4, R16.3, R19
- Builds on: [ADR 0202](0202-hermes-remote-teammate.md) (decision 3.3, "the provider setup handoff, a separate
  later capability with its own ADR"), [ADR 0070](0070-artifacts-per-workspace-and-project.md),
  [ADR 0141](0141-router-ladders.md)

## Context

- Inference services run on the user's Unraid server. The server side (prepare the service, check it) is done
  there. The desktop side (register the provider in Pi, route to it from pi-spore) is done on the desktop.
- The two sides need one exact, checked format between them. It must hold no secret: it travels through artifacts,
  chats, and approvals, which pi-spore never fills with secrets (AGENTS.md).
- The Hermes profile `pi-spore` has no infrastructure credentials, and only the `terminal` and `clarify` toolsets
  (ADR 0202). No approved mechanism exists for a pi-spore handoff to Homelab Maintainer, which manages the services.
  So today a person relays the result (card Hermes 3.3).
- Pi registers a compatible endpoint in `models.json` (or through an extension) with a `baseUrl`, an `api` dialect,
  an `apiKey` source, and model ids. Pi's dialect names include `openai-completions` and `openai-responses`
  (`KnownApi` in `@earendil-works/pi-ai`, Pi's `docs/models-configuration.md`).
- pi-spore's router reads its local targets from `~/.pi-spore/settings.json`, `router.localTargets`: model,
  thinking, context window, budget, concurrency, health URL (`pi-extensions/router/src/settings.ts`).
- Desktop code (card Hermes 3.2) will read the key the manifest names and send it to the manifest's endpoint. A
  manifest that could name any key could make the desktop send, for example, `OPENAI_API_KEY` to a foreign host.

## Decision

1. **A provider manifest, version 1.** A JSON object, checked by the TypeBox schema `ProviderManifest` in
   `packages/shared/src/provider-manifest.ts`, through `parseProviderManifest`. Fields:
   - `manifestVersion`: `1`.
   - `id`: a lowercase slug, unique per manifest. `supersedes`: optional, the `id` of the manifest it replaces.
   - `createdAt`: UTC ISO 8601. `createdBy`: the agent or profile that wrote it, a lowercase slug.
   - `endpoint`: the base URL Pi calls, `http://` or `https://`, on the tailnet or LAN. No user info, no query, no
     fragment.
   - `api`: `openai-completions` or `openai-responses`, Pi's names. Another dialect needs a schema change.
   - `model`: the exact served model id, as the server lists it in its model list. Required, not empty.
   - `tested`: `at` (UTC ISO 8601), `contextWindow`, `maxOutput`, `concurrency`, `outputTokensPerSecond`, and
     `prompts` (1 to 10 test prompts that were used).
   - `capabilities`: `streaming`, `tools`, `reasoning`, `images`. Each is `true` only if the writer tested it.
   - `health`: `url` (same URL rules as `endpoint`) and `warmupSeconds`.
   - `secretRef`: see decision 3.
   - `notes`: optional plain text, at most 2,000 characters.
2. **Fixed rules, not free text.**
   - Readiness is one rule for every manifest: `health.url` answers 2xx, the model list contains `model`, and a
     1-token generation works. Code can check a fixed rule; it cannot check free text.
   - Rollback follows from `supersedes`. With it: restore the manifest it names. Without it: remove this provider.
     There is no separate `rollback` field, so the two can never disagree.
3. **`secretRef` is a name, in one folder only.** It is `none` (the server takes no key) or
   `file:~/.pi-spore/providers/<name>.key`, with `<name>` a lowercase slug. `~/.pi-spore` means pi-spore's home
   (`PI_SPORE_HOME` overrides it). Environment variables and other paths are refused. So a manifest can only name
   keys that the user put in that folder for providers.
4. **No secret value anywhere.** Before the schema check, every string in the object (field values, array items,
   and the strings of unknown fields) is checked for things that look like a key value: known key prefixes
   (`sk-`, `ghp_`, `github_pat_`, `hf_`, `xox?-`, `glpat-`, `AKIA`, `AIza`), PEM private keys, JWTs,
   `Bearer <token>`, `key=value`-style secrets, and long opaque runs of letters and digits. A hit refuses the whole
   manifest. Field names are checked too. The error names the JSON path, never the value. A value nested more
   than 8 levels deep is refused, so a deep value cannot overflow the stack.
5. **Fail loudly.** Unknown fields are refused at every level. A `manifestVersion` other than 1 is refused with
   "Unsupported provider manifest version <n>; pi-spore reads version 1".
6. **Where it travels: a project artifact.** The manifest is the file `providers/<id>.json` in the **project**
   artifacts (ADR 0070). The writer hands it to the user, and the user saves it there. A later ADR may carry it in a
   Hermes-to-Pi handoff (card Hermes 1.3) instead.
7. **Two layers, and a manifest changes neither.**
   - Layer 1, Pi's provider registration: Pi's own config (`models.json` or an extension). Card Hermes 3.2 changes
     it only after the user's first yes on Home.
   - Layer 2, pi-spore's routing: `router.localTargets` (or a tier) in `~/.pi-spore/settings.json`. Card Hermes 3.2
     changes it only after a second, separate yes.
   - A manifest is data. Reading or saving one changes no config and no routing. Approvals come from the user on
     Home only, never from Hermes or a Pi agent.

## Consequences

- Card Hermes 3.2 (probe, propose, apply, rollback) and card Hermes 3.3 (the server-side runbook) share one checked
  format. Neither can add a field without a schema change and a new version.
- A manifest can be read, stored, and shown in full. It holds no secret.
- The user must put each provider key in `~/.pi-spore/providers/` by hand. That is on purpose.
- The secret check can refuse an honest string, such as a model id that is a long hash. The writer then changes
  the string; a model served under such an id needs a schema change.
- Version 2, if it comes, needs a new ADR. pi-spore keeps refusing every version it does not read.
- Not decided here: the apply logic, the probe, the files Pi's registration lives in, and any model choice.
