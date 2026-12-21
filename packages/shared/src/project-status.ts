import Type, { type Static } from "typebox";
import { CardColumn } from "./kanban.js";
import { PipelineRunState } from "./pipelines.js";
import { PrState } from "./pull-requests.js";
import { WorkspaceState } from "./workspaces.js";

export const STATUS_LIMIT = 20;
export const PREREQUISITE_LIMIT = 5;
export const STATUS_LABEL_LENGTH = 100;
const label = Type.String({ maxLength: STATUS_LABEL_LENGTH });
const group = { maxItems: STATUS_LIMIT };
const count = Type.Integer({ minimum: 0 });
const unavailable = Type.Literal("unavailable");
const link = { id: Type.String(), href: Type.String() };
const card = {
  ...link,
  title: label,
  column: CardColumn,
  /** Absent for an unlinked card, null for an unavailable workspace. */
  workspaceId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
};
const workspace = { ...link, name: label, state: WorkspaceState };

export const LatestPipeline = Type.Object({
  id: Type.String(),
  pipelineId: Type.String(),
  state: PipelineRunState,
  paused: Type.Boolean(),
  blocked: Type.Boolean(),
  asking: Type.Boolean(),
});
export type LatestPipeline = Static<typeof LatestPipeline>;

const prerequisite = Type.Union([
  Type.Object({ kind: Type.Literal("card"), ...card, open: Type.Boolean() }),
  Type.Object({ kind: Type.Literal("workspace"), ...workspace, open: Type.Boolean() }),
  Type.Object({ kind: unavailable }),
]);

export const ProjectStatus = Type.Object({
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
      prerequisites: Type.Array(prerequisite, { maxItems: PREREQUISITE_LIMIT }),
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
  omitted: Type.Object({ decisions: count, cards: count, workspaces: count, pullRequests: count }),
  partial: Type.Boolean(),
});
export type ProjectStatus = Static<typeof ProjectStatus>;

export const ORIENTATION_LIMIT = 3;
const sample = { maxItems: ORIENTATION_LIMIT };
export const ProjectOrientation = Type.Object({
  projectId: ProjectStatus.properties.projectId,
  name: label,
  docs: ProjectStatus.properties.docs,
  openDecisions: count,
  cards: Type.Array(
    Type.Pick(ProjectStatus.properties.cards.items, ["id", "title", "column", "blocked"]),
    sample,
  ),
  workspaces: Type.Array(
    Type.Object({
      id: Type.String(),
      name: label,
      state: WorkspaceState,
      pipeline: Type.Optional(PipelineRunState),
      prNumber: Type.Optional(Type.Integer()),
    }),
    sample,
  ),
  cachedPullRequests: Type.Union([count, unavailable]),
  omitted: Type.Pick(ProjectStatus.properties.omitted, ["cards", "workspaces"]),
  partial: Type.Boolean(),
});
export type ProjectOrientation = Static<typeof ProjectOrientation>;
