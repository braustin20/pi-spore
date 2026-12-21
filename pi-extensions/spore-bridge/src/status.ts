import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import { StringEnum } from "./cards.js";
import type { BridgeClient, BridgeEnv } from "./client.js";

const CardColumn = StringEnum(["backlog", "ready", "in-progress", "review", "done"]);
const WorkspaceState = StringEnum(["active", "parked", "archived"]);
const PipelineRunState = StringEnum(["running", "waiting_user", "passed", "failed", "stopped"]);
const PrState = StringEnum(["open", "closed", "merged"]);
const label = Type.String({ maxLength: 100 });
const group = { maxItems: 20 };
const count = Type.Integer({ minimum: 0 });
const unavailable = Type.Literal("unavailable");
const link = { id: Type.String(), href: Type.String() };
const card = {
  ...link,
  title: label,
  column: CardColumn,
  workspaceId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
};
const workspace = { ...link, name: label, state: WorkspaceState };

const LatestPipeline = Type.Object({
  id: Type.String(),
  pipelineId: Type.String(),
  state: PipelineRunState,
  paused: Type.Boolean(),
  blocked: Type.Boolean(),
  asking: Type.Boolean(),
});

const prerequisite = Type.Union([
  Type.Object({ kind: Type.Literal("card"), ...card, open: Type.Boolean() }),
  Type.Object({ kind: Type.Literal("workspace"), ...workspace, open: Type.Boolean() }),
  Type.Object({ kind: unavailable }),
]);

// Mirror the server's status schema here; spore-bridge does not depend on @pi-spore/shared.
const ProjectStatus = Type.Object({
  projectId: Type.String({ minLength: 1 }),
  decisions: Type.Array(
    Type.Object({
      ...link,
      kind: Type.Union([Type.Literal("question"), Type.Literal("approval")]),
      label,
      workspaceId: Type.String(),
    }),
    group,
  ),
  cards: Type.Array(
    Type.Object({
      ...card,
      blocked: Type.Boolean(),
      prerequisites: Type.Array(prerequisite, { maxItems: 5 }),
      omittedPrerequisites: count,
    }),
    group,
  ),
  workspaces: Type.Array(
    Type.Object({
      ...workspace,
      pipeline: Type.Optional(Type.Object({ ...LatestPipeline.properties, href: Type.String() })),
      prNumber: Type.Optional(Type.Integer()),
    }),
    group,
  ),
  pullRequests: Type.Union([
    unavailable,
    Type.Array(
      Type.Object({
        number: Type.Integer(),
        href: Type.String(),
        state: PrState,
        lastKnown: Type.Literal(true),
        stale: Type.Boolean(),
      }),
      group,
    ),
  ]),
  docs: Type.Union([Type.Literal("docs/index.md"), Type.Literal("missing"), unavailable]),
  omitted: Type.Object({
    decisions: count,
    cards: count,
    workspaces: count,
    pullRequests: count,
  }),
  partial: Type.Boolean(),
});

const ProjectStatusAnswer = Type.Object({ status: ProjectStatus });
const text = (value: string) => [{ type: "text" as const, text: value }];

export function registerProjectStatusTool(
  pi: ExtensionAPI,
  client: BridgeClient,
  env: BridgeEnv,
): void {
  if (env.chatKind !== "planner" || env.helper) return;
  pi.registerTool({
    name: "project_status",
    label: "Project status",
    description:
      "Read this project's current local work status as compact JSON: active cards and direct blockers, workspaces, cached pull requests, open decisions, omissions, partial/stale/unavailable markers, and the verified docs path. It takes no arguments, changes nothing, and never refreshes pull requests from the network.",
    promptSnippet: "Read current project status as JSON",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      const { status } = await client.call(ProjectStatusAnswer, "project-status", {
        ...(signal ? { signal } : {}),
      });
      return { content: text(JSON.stringify(status)), details: status };
    },
  });
}
