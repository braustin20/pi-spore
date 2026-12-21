import type { WebModule } from "@pi-spore/module-api";

export const messagingWeb: WebModule = {
  id: "messaging",
  requires: ["projects", "agents", "memory", "workspaces"],
  core: false,
  setup() {},
};
