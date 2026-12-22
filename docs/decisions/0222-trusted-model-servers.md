# 0222. Trust one model server rather than approving each model

- Status: Accepted; clarified by [0235](0235-retire-providers.md)
- Date: 2026-12-21
- Requirements: R17.4, R19.5
- Supersedes [0204](0204-provider-manifest.md), [0205](0205-provider-apply-and-rollback.md) and
  [0212](0212-provider-flow-adds-a-model-to-an-existing-provider.md) only for servers the user trusts this way.

## Context

A server can swap its loaded model often. Probing and approving each model gives evidence that it works, but
requires another manifest and Pi configuration change for every swap. A running Pi process can still list the
old models. The OpenAI model list gives ids, not proof of chat capabilities, safe limits or prices.

## Decision

The user can trust a fixed HTTP(S) API root under its own unused Pi provider name in global desktop settings.
The user attests that **all current and future ids** support streaming text chat and tools through OpenAI chat
completions. One profile supplies context and output limits and either free use or common token prices. There is
no inferred capability, image input or reasoning mode. The only credential option is a desktop provider key file.
Changing the trust requires removing the server and adding it again.

Only the desktop discovers models. It requests just that root's `/models`, never follows a redirect and takes
only the ids. It writes a separate atomic snapshot under pi-spore's home so even a Pi probe without a bridge token
can read it. Refreshes happen on setup, on stale demand, by explicit request or by an authorized signal naming
an already trusted server. A signal cannot supply settings. A failure keeps history for display but disables new
selection. A valid empty list means the server now offers no models.

## Consequences

A newly listed id needs neither a manifest nor another approval. The user trusts the operator to keep the shared
profile true. A misconfigured or compromised server can advertise an unsuitable model; discovery does not test
health, generation or tools. The separate manifest flow for per-model proof or extending a Pi provider is retired.
Neither discovery nor trust changes manual providers, role choices, defaults, chats or routing. A peer cannot
grant trust.
