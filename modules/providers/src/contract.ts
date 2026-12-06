import type { ProviderProposer } from "@pi-spore/mod-bridge/server";
import { defineInterface } from "@pi-spore/module-api";
import type { ProviderProbe } from "@pi-spore/shared";

/**
 * The desktop side of a provider manifest (ADR 0205): the probe, and the proposal that files the `provider-apply`
 * approval. Routing to an applied provider and rolling an apply back come later.
 */
export interface Providers extends ProviderProposer {
  /**
   * Runs every readiness check of the manifest's provider, in order, and stores the result with its times. It stops
   * at the first failed check, so a failed probe is stored with fewer than four checks.
   *
   * `manifestPath` is the manifest's path in the project artifacts, such as `providers/strata.json`. Throws 404 for
   * an unknown project or manifest, 422 `bad_manifest` for a manifest that does not parse, 422
   * `provider_key_missing` when `secretRef` names a key file that is not there or cannot be read, and 422
   * `provider_key_invalid` when that file holds more than one line of plain text. The message never holds a key.
   */
  probe(projectId: string, manifestPath: string): Promise<ProviderProbe>;
  /**
   * Probes the manifest for the caller's project and, when every check passed, files a `provider-apply` approval with
   * the exact `models.json` change and its redacted diff. It writes no file. When `models.json` already has a
   * provider with the manifest's id, endpoint, and api, the change adds the manifest's model to it. Throws 422
   * `provider_probe_failed` (nothing filed) with each check's name and detail, 409 `provider_mismatch` when the
   * existing provider's `baseUrl` or `api` is not the manifest's, 409 `provider_model_exists` when it already has the
   * manifest's model, and 422 `provider_config_invalid` for a `models.json` that is not a JSON object, is not valid
   * UTF-8, has a `providers` value that is not an object, or has a provider entry with no `models` array or with the
   * same key twice.
   */
  propose: ProviderProposer["propose"];
}

export const ProvidersKey = defineInterface<Providers>("providers", "providers");
