import Type from "typebox";
import { PromptImage } from "./agents.js";
import { ArtifactInfo } from "./artifacts.js";
import { Workspace, WorkspaceState } from "./workspaces.js";

const strict = { additionalProperties: false } as const;
const workspaceId = Type.String({ minLength: 1, maxLength: 100 });
const offset = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const page = {
  offset: Type.Optional(offset),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
};
const range = { offset, total: offset, nextOffset: Type.Optional(offset) };
const workspace = Type.Pick(Workspace, ["id", "projectId", "name", "state", "planner"], strict);
const artifact = Type.Pick(ArtifactInfo, ["path", "bytes", "updatedAt"], strict);
const sha256 = Type.String({ pattern: "^[0-9a-f]{64}$" });

export const FindWorkspaces = Type.Object(
  {
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    state: Type.Optional(WorkspaceState),
    ...page,
  },
  strict,
);
export const FoundWorkspaces = Type.Object({
  projectId: Type.String(),
  workspaces: Type.Array(workspace, { maxItems: 25 }),
  ...range,
});

export const ListWorkspaceArtifacts = Type.Object({ workspaceId, ...page }, strict);
export const WorkspaceArtifacts = Type.Object({
  workspace,
  artifacts: Type.Array(artifact, { maxItems: 25 }),
  omitted: offset,
  ...range,
});

export const ReadWorkspaceArtifact = Type.Object(
  {
    workspaceId,
    path: Type.String({ minLength: 1, maxLength: 255 }),
    offset: Type.Optional(offset),
    sha256: Type.Optional(sha256),
  },
  strict,
);
export const WorkspaceArtifact = Type.Union([
  Type.Object(
    { workspace, artifact, sha256, text: Type.String({ maxLength: 8192 }), ...range },
    strict,
  ),
  Type.Object({ workspace, artifact, sha256, image: PromptImage }, strict),
]);
