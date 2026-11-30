import { AttentionWebKey } from "@pi-spore/mod-attention/web";
import { SettingsPageKey } from "@pi-spore/mod-projects/web";
import type { WebModule } from "@pi-spore/module-api";
import { approvalViews } from "./approval-views.js";
import { ProvidersSection } from "./settings-section.js";

/**
 * Home shows the two provider approvals, and Settings lists every apply with its rollback (ADR 0205, decisions 6
 * to 8).
 */
export const providersWeb: WebModule = {
  id: "providers",
  requires: ["attention", "projects"],
  core: false,
  setup(host) {
    const attention = host.use(AttentionWebKey);
    const views = approvalViews(attention.DeclineNote);
    attention.addApprovalView("provider-apply", views.apply);
    attention.addApprovalView("provider-route", views.route);
    host
      .use(SettingsPageKey)
      .addSection({ id: "providers", order: 25, component: ProvidersSection });
  },
};
