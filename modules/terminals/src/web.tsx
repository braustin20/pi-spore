import { WorkspaceViewKey } from "@pi-spore/mod-workspaces/web";
import type { WebModule } from "@pi-spore/module-api";
import type { Workspace } from "@pi-spore/shared";
import { LazyView } from "@pi-spore/ui";
import { lazy } from "react";

const TerminalsTab = lazy(() => import("./tab.js"));

function TerminalsTabView({ workspace }: { workspace: Workspace }) {
  return (
    <LazyView name="Terminals">
      <TerminalsTab workspace={workspace} />
    </LazyView>
  );
}

export const terminalsWeb: WebModule = {
  id: "terminals",
  requires: ["workspaces"],
  core: false,
  setup(host) {
    host.use(WorkspaceViewKey).addTab({
      id: "terminals",
      title: "Terminals",
      order: 10,
      wide: true,
      component: TerminalsTabView,
    });
  },
};
