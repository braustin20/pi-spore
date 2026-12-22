import type { WebModule } from "@pi-spore/module-api";

export const supervisionDispatchWeb: WebModule = {
  id: "supervision-dispatch",
  requires: ["supervision", "supervision-evidence"],
  core: false,
  setup() {},
};
