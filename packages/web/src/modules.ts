import { actionsWeb } from "@pi-spore/mod-actions/web";
import { agentGraphWeb } from "@pi-spore/mod-agent-graph/web";
import { agentsWeb } from "@pi-spore/mod-agents/web";
import { artifactsWeb } from "@pi-spore/mod-artifacts/web";
import { attentionWeb } from "@pi-spore/mod-attention/web";
import { changesWeb } from "@pi-spore/mod-changes/web";
import { githubPrWeb } from "@pi-spore/mod-github-pr/web";
import { hermesWeb } from "@pi-spore/mod-hermes/web";
import { kanbanWeb } from "@pi-spore/mod-kanban/web";
import { memoryWeb } from "@pi-spore/mod-memory/web";
import { messagingWeb } from "@pi-spore/mod-messaging/web";
import { pipelinesWeb } from "@pi-spore/mod-pipelines/web";
import { projectsWeb } from "@pi-spore/mod-projects/web";
import { runsWeb } from "@pi-spore/mod-runs/web";
import { supervisionWeb } from "@pi-spore/mod-supervision/web";
import { supervisionDispatchWeb } from "@pi-spore/mod-supervision-dispatch/web";
import { supervisionEvidenceWeb } from "@pi-spore/mod-supervision-evidence/web";
import { terminalsWeb } from "@pi-spore/mod-terminals/web";
import { unityWeb } from "@pi-spore/mod-unity/web";
import { usageWeb } from "@pi-spore/mod-usage/web";
import { workspacesWeb } from "@pi-spore/mod-workspaces/web";
import type { WebModule } from "@pi-spore/module-api";

/** Every web module, in a plain list. */
export const webModules: readonly WebModule[] = [
  projectsWeb,
  workspacesWeb,
  agentsWeb,
  attentionWeb,
  actionsWeb,
  unityWeb,
  usageWeb,
  kanbanWeb,
  supervisionWeb,
  supervisionEvidenceWeb,
  supervisionDispatchWeb,
  terminalsWeb,
  changesWeb,
  artifactsWeb,
  memoryWeb,
  githubPrWeb,
  pipelinesWeb,
  runsWeb,
  agentGraphWeb,
  hermesWeb,
  messagingWeb,
];
