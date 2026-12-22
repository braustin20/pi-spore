# 0212. The provider flow adds a model to a Pi provider that already exists

- Status: Superseded for trusted servers by [0222](0222-trusted-model-servers.md) and otherwise by
  [0235](0235-retire-providers.md)
- Date: 2026-12-06
- Requirements: R4, R16.3, R19
- Changes: [ADR 0205](0205-provider-apply-and-rollback.md), decision 3

## Context

- ADR 0205 decision 3 refuses a manifest whose `id` names a provider `models.json` already has, and agents may not
  write `models.json`. So a server that swaps in a new model (Strata holds one model at a time) has no approved path
  to register it under the provider Pi already uses.
- The manifest `id` is the Pi provider name. A provider entry carries the user's own `apiKey`, `headers`, `compat`,
  and other models, which can hold secrets and must not change.

## Decision

1. **The manifest id decides.** When `models.json` has a provider named by the manifest `id`, `propose_provider`
   files an add-model approval instead of refusing. No manifest field and no tool parameter is added; the manifest
   stays version 1. The title says which it is: `Add model <model> to existing provider <id> in Pi`.
2. **Strict match, add only.** The existing entry must be an object with a `models` array (else 422
   `provider_config_invalid`), its `baseUrl` must equal the manifest `endpoint` and its `api` the manifest `api`
   (else 409 `provider_mismatch`, naming the field and never a value), and no model in it may have the manifest
   `model` id (else 409 `provider_model_exists`). The flow never replaces or removes a model or changes any other
   field.
3. **One inserted object.** The apply subject carries `existing: true`. Apply then appends `entry.models[0]` to
   `providers.<id>.models` as one `jsonc-parser` array insert and uses no other field of `entry`. Every other byte
   stays. The probe, the Pi checks, the restore on failure, the backups, the rollback, and the route yes work as
   ADR 0205 says.
4. **Keys unchanged.** The probe still reads the manifest `secretRef` (ADR 0204), so the user copies the key into
   `~/.pi-spore/providers/`. The Pi check after the write uses the provider's own `apiKey`.

## Consequences

- A manifest whose `id` is a typo for another provider's name fails the `baseUrl` and `api` match rather than adding
  a model to the wrong server.
- The key exists twice: in the provider's own key file and in pi-spore's providers folder.
- A stale model in the entry stays until the user removes it; this flow never removes one.
- Rollback restores the before bytes, so it removes only the added model.
