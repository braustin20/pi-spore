import { AgentsWebKey } from "@pi-spore/mod-agents/web";
import { ArtifactsWebKey } from "@pi-spore/mod-artifacts/web";
import { AttentionWebKey } from "@pi-spore/mod-attention/web";
import type { WebModule } from "@pi-spore/module-api";
import { parse, SUPERVISION_APPROVAL, SupervisionPlans } from "@pi-spore/shared";
import { PlanReview } from "./plan-review.js";
import { counts, Progress } from "./progress.js";

export const supervisionDispatchWeb: WebModule = {
  id: "supervision-dispatch",
  requires: ["agents", "artifacts", "attention", "supervision", "supervision-evidence"],
  core: false,
  setup(host) {
    const attention = host.use(AttentionWebKey);
    attention.addApprovalView(SUPERVISION_APPROVAL, (props) => (
      <PlanReview {...props} DeclineNote={attention.DeclineNote} />
    ));
    const { ArtifactView } = host.use(ArtifactsWebKey);
    host.use(AgentsWebKey).setCurrentWork({
      topic: (projectId) => `supervision-dispatch:plans:${projectId}`,
      async read(projectId) {
        const body = await host.api.get(
          `supervision-dispatch/projects/${encodeURIComponent(projectId)}/plans`,
        );
        const plans = parse(SupervisionPlans, body, "supervision plans");
        if (plans.some((plan) => plan.projectId !== projectId)) throw new Error("Wrong project");
        if (!plans.length) return;
        return {
          summary: counts(plans),
          details: (refresh) =>
            plans.map((plan) => (
              <Progress
                key={plan.versionId}
                plan={plan}
                refresh={refresh}
                ArtifactView={ArtifactView}
              />
            )),
        };
      },
    });
  },
};
