import { AgentsWebKey } from "@pi-spore/mod-agents/web";
import { WorkspaceViewKey } from "@pi-spore/mod-workspaces/web";
import type { WebModule } from "@pi-spore/module-api";
import { LazyView, SporeLogo } from "@pi-spore/ui";
import { lazy } from "react";

const AgentGraph = lazy(() =>
  import("./canvas.js").then(({ AgentGraph }) => ({ default: AgentGraph })),
);

/** The agent graph's web side: the live canvas on the workspaces landing page. */
export const agentGraphWeb: WebModule = {
  id: "agent-graph",
  requires: ["workspaces", "agents"],
  core: false,
  setup(host) {
    const { useUserWaits } = host.use(AgentsWebKey);
    const Landing = ({ projectId }: { projectId?: string | undefined }) => (
      <LazyView name="Agent graph">
        <AgentGraph projectId={projectId} useUserWaits={useUserWaits} />
      </LazyView>
    );
    host.use(WorkspaceViewKey).setLanding(Landing, { label: "Agent graph", icon: SporeLogo });
  },
};
