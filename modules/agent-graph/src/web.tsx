import { AgentsWebKey } from "@pi-spore/mod-agents/web";
import { RunViewKey } from "@pi-spore/mod-runs/web";
import { WorkspaceViewKey } from "@pi-spore/mod-workspaces/web";
import type { WebModule } from "@pi-spore/module-api";
import { stageGroups } from "@pi-spore/shared";
import { LazyView, SporeLogo } from "@pi-spore/ui";
import { lazy } from "react";
import { parallelLanes } from "./lanes.js";

const RunGraph = lazy(() => import("./run-graph.js"));

const AgentGraph = lazy(() =>
  import("./canvas.js").then(({ AgentGraph }) => ({ default: AgentGraph })),
);

/** The agent graph's web side: the live canvas in the workspace directory's Graph view. */
export const agentGraphWeb: WebModule = {
  id: "agent-graph",
  requires: ["workspaces", "agents", "runs"],
  core: false,
  setup(host) {
    const { useUserWaits } = host.use(AgentsWebKey);
    const Landing = ({ projectId }: { projectId?: string | undefined }) => (
      <LazyView name="Agent graph">
        <AgentGraph projectId={projectId} useUserWaits={useUserWaits} />
      </LazyView>
    );
    host.use(WorkspaceViewKey).setLanding(Landing, { label: "Agent graph", icon: SporeLogo });
    host.use(RunViewKey).setGraph((input, tone) => {
      const lanes = input.run && parallelLanes(input.run.lanes);
      if (
        input.pipeline
          ? !stageGroups(input.pipeline.stages).some((group) => group.length > 1)
          : !lanes
      )
        return null;
      return (
        <LazyView name="Run graph">
          <RunGraph input={input} lanes={lanes} tone={tone} />
        </LazyView>
      );
    });
  },
};
