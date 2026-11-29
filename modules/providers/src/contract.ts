import { defineInterface } from "@pi-spore/module-api";
import type { ProviderProbe } from "@pi-spore/shared";

/**
 * The desktop side of a provider manifest (ADR 0205). Slice 1 is the probe only: applying a manifest, routing to it,
 * and rolling it back come later.
 */
export interface Providers {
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
}

export const ProvidersKey = defineInterface<Providers>("providers", "providers");
