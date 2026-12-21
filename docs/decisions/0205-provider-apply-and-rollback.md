# 0205. pi-spore probes a manifest's provider, applies it to Pi after one yes, routes to it after a second

- Status: Accepted; decision 3 changed by [0212](0212-provider-flow-adds-a-model-to-an-existing-provider.md) (a
  matching existing provider gains a model); superseded only for trusted model servers by
  [0221](0221-trusted-model-servers.md)
- Date: 2026-11-29
- Requirements: R4, R16.3, R19
- Builds on: [ADR 0204](0204-provider-manifest.md) (decision 7, the two layers), [ADR 0100](0100-agent-cards-and-approvals.md),
  [ADR 0070](0070-artifacts-per-workspace-and-project.md), [ADR 0141](0141-router-ladders.md)

## Context

- ADR 0204 gives a checked, secret-free provider manifest. It leaves open the probe, the apply, the files, and the
  rollback (card Hermes 3.2).
- Pi registers a compatible endpoint in `models.json` in Pi's agent folder (`PI_CODING_AGENT_DIR`, or
  `~/.pi/agent`), under `providers.<name>`: `baseUrl`, `api`, `apiKey`, `models[]`. `apiKey` takes a literal, a
  `$NAME` variable, or `!command` output (Pi's `docs/models-configuration.md`). Strata is not in `models.json`: an
  extension registers it.
- `models.json` can hold other providers' literal keys. A diff or a log of it can leak them.
- The router reads `router.localTargets` from `~/.pi-spore/settings.json`. With no `localTargets` in the file, the
  built-in default list (Strata) applies. A file that names one new target replaces that default.
- A health 200 or a model list proves little. A model can list and still fail to stream or to call a tool.

## Decision

1. **A `providers` module.** `modules/providers` (`@pi-spore/mod-providers`) owns this flow. It requires
   `attention` and `artifacts`. It does not need Hermes, so it is not in `modules/hermes`.
2. **Probe.** pi-spore's code reads `providers/<id>.json` from the project artifacts, checks it with
   `parseProviderManifest`, and resolves `secretRef`. A missing key file is refused with an error that names the
   ref, never a value. Then it probes with `fetch`: `health.url` answers 2xx; the model list contains `model`; one
   streaming generation gives non-empty text and a sane token count; one tool call for a tiny test tool gives valid
   JSON arguments. Every probe and its times are stored. Any failed check fails the probe.
3. **pi-spore builds the change.** The agent calls `propose_provider` with the manifest path. pi-spore's code builds
   the `models.json` entry from the manifest. The agent does not write config. The Pi provider name is the manifest
   `id`. A name `models.json` already has is refused. This flow never changes or removes an existing provider.
4. **Pi reads the key file itself.** The entry's `apiKey` is `!cat '<absolute path of the key file>'`, or `none`
   for `secretRef: none`. The path is pi-spore's providers folder plus a slug, so it holds no shell syntax. No key
   value is in a file pi-spore writes, in a backup of the new entry, or in a diff.
5. **The diff hides every key.** Edits to `models.json` and `settings.json` are minimal text edits, so the rest of
   each file keeps its bytes. The diff shown on Home is made from views where every `apiKey` and `headers` value is
   `<redacted>`.
6. **Yes 1: apply.** A `provider-apply` approval on Home shows the diff and the probe result. On approve,
   pi-spore's code backs up `models.json`, writes it, and checks it through Pi: `pi --list-models` lists the model,
   and a short `pi --mode json` run with the model streams text and makes one `read` tool call. On any failure it
   restores the backup and reports. Nothing changes before the approve.
7. **Yes 2: route.** Only after a good apply, a separate `provider-route` approval adds a target to
   `router.localTargets` with the tested `contextWindow` and `concurrency`. The target is built from the apply
   subject, which is what the probe tested and what the user said yes to, and never from the manifest artifact: a
   project file any agent can rewrite between the two yeses must not decide what gets routed. If the file has no
   `localTargets`, the new list is the default list plus the new target, so Strata stays, and a model already on that
   effective list is refused, since the router would use the first target for it and ignore the new one. `settings.json`
   is backed up first, and the route is recorded on the apply row before that file is written, so a file holding a
   routed change is always one the rollback of decision 8 knows how to undo. Yes 1 never changes routing.
8. **Backups and rollback.** Each apply keeps the bytes of each file before and after its write, under
   `~/.pi-spore/providers/applies/<applyId>/`, mode 0600. Rollback, a user action, restores the "before" bytes. It
   refuses, naming the file, if the file changed since the apply wrote it, so it never undoes other edits. A file that
   already holds its before bytes counts as restored, so a rollback that could not finish the first time can finish
   the second, and the refusal that names the file says to roll back the newer apply first when the change was
   pi-spore's own.
9. **Only the user decides.** The approvals and the rollback take the user's token only. No Hermes call and no Pi
   agent can approve, route, or roll back. pi-spore starts or stops no service.

## Consequences

- The user puts each key in `~/.pi-spore/providers/` by hand (ADR 0204). Pi runs `cat` on it through a shell for
  each request that needs the key.
- The backups of `models.json` hold whatever keys the file held before. They stay in pi-spore's home, mode 0600, and
  never go into artifacts, logs, or approvals.
- A superseding manifest adds a new provider. The old one stays until the user removes it. So ADR 0204's rollback
  rule holds: rolling back an apply removes the provider it added, and with `supersedes` the old provider is still
  there to use.
- Not decided here: live proof against a real server (card Hermes 3.4), and any removal of a provider.
