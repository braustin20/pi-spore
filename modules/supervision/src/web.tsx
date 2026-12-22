import type { WebModule } from "@pi-spore/module-api";

export const supervisionWeb: WebModule = {
  id: "supervision",
  requires: ["kanban", "projects"],
  core: false,
  setup() {},
};
