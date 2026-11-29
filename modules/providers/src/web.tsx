import type { WebModule } from "@pi-spore/module-api";

/**
 * The providers module has no page yet. Slice 1 is the probe alone: the apply and route approvals, and the rollback,
 * are what a later slice puts on Home (ADR 0205, decisions 6 to 8).
 */
export const providersWeb: WebModule = {
  id: "providers",
  requires: [],
  core: false,
  setup() {},
};
