import { actionsModule } from "@pi-spore/mod-actions/server";
import { agentGraphModule } from "@pi-spore/mod-agent-graph/server";
import { agentsModule } from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { bridgeModule } from "@pi-spore/mod-bridge/server";
import { changesModule } from "@pi-spore/mod-changes/server";
import { githubPrModule } from "@pi-spore/mod-github-pr/server";
import { hermesModule } from "@pi-spore/mod-hermes/server";
import { kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { messagingModule } from "@pi-spore/mod-messaging/server";
import { pipelinesModule } from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { providersModule } from "@pi-spore/mod-providers/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import { supervisionModule } from "@pi-spore/mod-supervision/server";
import { supervisionDispatchModule } from "@pi-spore/mod-supervision-dispatch/server";
import { supervisionEvidenceModule } from "@pi-spore/mod-supervision-evidence/server";
import { terminalsModule } from "@pi-spore/mod-terminals/server";
import { unityModule } from "@pi-spore/mod-unity/server";
import { usageModule } from "@pi-spore/mod-usage/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { ServerModule } from "@pi-spore/module-api";
import { hermesRetirementBlocker, providersRetirementBlocker } from "./retirement.js";

/** Every server module, in a plain list. Order matters only between modules with no dependency between them. */
export const serverModules: readonly ServerModule[] = [
  projectsModule,
  vcsGitModule,
  vcsFolderModule,
  workspacesModule,
  artifactsModule,
  memoryModule,
  unityModule,
  agentsModule,
  actionsModule,
  attentionModule,
  bridgeModule,
  usageModule,
  kanbanModule,
  supervisionModule,
  supervisionEvidenceModule,
  supervisionDispatchModule,
  terminalsModule,
  changesModule,
  githubPrModule,
  pipelinesModule,
  runsModule,
  agentGraphModule,
  { ...hermesModule, retirementBlocker: hermesRetirementBlocker },
  messagingModule,
  { ...providersModule, retirementBlocker: providersRetirementBlocker },
];
