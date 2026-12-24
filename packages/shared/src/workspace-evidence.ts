import Type, { type Static } from "typebox";
import { PromptImage } from "./agents.js";
import { ArtifactInfo } from "./artifacts.js";
import { ChangeComparison, ChangeStatus } from "./changes.js";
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

const chatId = Type.String({ minLength: 1, maxLength: 100 });
const entryId = Type.String({ pattern: "^[a-zA-Z0-9_-]{1,100}$" });
const role = Type.Union([Type.Literal("user"), Type.Literal("assistant")]);
const reference = Type.Object({ entryId, position: offset, proof: sha256 }, strict);
const cursor = Type.Object({ chatId, resume: Type.Optional(reference) }, strict);
export const SearchWorkspaceChats = Type.Object(
  {
    workspaceId,
    chatId: Type.Optional(chatId),
    query: Type.String({ minLength: 1, maxLength: 120, pattern: "\\S" }),
    cursor: Type.Optional(cursor),
  },
  strict,
);
export const WorkspaceChatMatches = Type.Object({
  workspace,
  chat: Type.Optional(Type.Object({ chatId, closed: Type.Boolean() }, strict)),
  coverage: Type.Union([
    Type.Literal("complete"),
    Type.Literal("partial"),
    Type.Literal("missing"),
    Type.Literal("unavailable"),
    Type.Literal("changed"),
    Type.Literal("truncated"),
  ]),
  matches: Type.Array(
    Type.Object(
      { reference, role, excerpt: Type.String({ maxLength: 400 }), offset, total: offset },
      strict,
    ),
    { maxItems: 10 },
  ),
  nextCursor: Type.Optional(cursor),
});
export const ReadWorkspaceMessage = Type.Object(
  { workspaceId, chatId, reference, offset: Type.Optional(offset) },
  strict,
);
export const WorkspaceMessage = Type.Object(
  {
    workspace,
    chatId,
    closed: Type.Boolean(),
    reference,
    role,
    text: Type.String({ maxLength: 8192 }),
    ...range,
  },
  strict,
);

const scope = Type.Union([
  Type.Literal("source"),
  Type.Literal("uncommitted"),
  Type.Literal("line"),
]);
const query = Type.String({ minLength: 1, maxLength: 120, pattern: "\\S" });
const path = Type.String({ minLength: 1, maxLength: 512 });
const continuation = { offset: Type.Optional(offset), sha256: Type.Optional(sha256) };
export const FindWorkspaceFiles = Type.Object(
  { workspaceId, scope, query: Type.Optional(query), ...continuation },
  strict,
);
export type FindWorkspaceFiles = Static<typeof FindWorkspaceFiles>;
export const ReadWorkspaceFile = Type.Object({ workspaceId, scope, path, ...continuation }, strict);
export type ReadWorkspaceFile = Static<typeof ReadWorkspaceFile>;

const revision = ChangeComparison.properties.from;
const checkout = { workspace, scope, head: revision, from: Type.Optional(revision), sha256 };
const file = { path, oldPath: Type.Optional(path), status: Type.Optional(ChangeStatus) };
export const FoundWorkspaceFiles = Type.Object(
  {
    ...checkout,
    files: Type.Array(Type.Object(file, strict), { maxItems: 25 }),
    coverage: Type.Union([
      Type.Literal("complete"),
      Type.Literal("partial"),
      Type.Literal("truncated"),
    ]),
    offset,
    nextOffset: Type.Optional(offset),
  },
  strict,
);
export type FoundWorkspaceFiles = Static<typeof FoundWorkspaceFiles>;
export const WorkspaceFile = Type.Object(
  {
    ...checkout,
    ...file,
    ...range,
    text: Type.String({ maxLength: 8192 }),
  },
  strict,
);
export type WorkspaceFile = Static<typeof WorkspaceFile>;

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
