import type { WebModule } from "@pi-spore/module-api";

/**
 * The providers module has no page yet. The probe, the apply, the route, and the rollback are server side: what Home
 * shows for them, and the rollback button, come in a later slice (ADR 0205, decisions 6 to 8).
 */
export const providersWeb: WebModule = {
  id: "providers",
  requires: [],
  core: false,
  setup() {},
};
