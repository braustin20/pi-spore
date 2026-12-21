import Type, { type Static } from "typebox";

export const MEMORY_MAX_BYTES = 64 * 1024;
export const MEMORY_APPROVAL = "memory-change";
export const MEMORY_GLOBAL_TEXT_LIMIT = 500;
export const MemoryId = Type.String({ pattern: "^[0-9A-Z]{26}$" });
export const MemoryScope = Type.Union([Type.Literal("project"), Type.Literal("global")]);
export type MemoryScope = Static<typeof MemoryScope>;

const strict = { additionalProperties: false };
const text = Type.String({ pattern: "\\S" });
const version = Type.String({ pattern: "^[0-9a-f]{64}$" });
const fields = { title: text, conditions: Type.String(), body: text };

export const CreateMemoryRequest = Type.Object({ scope: MemoryScope, ...fields }, strict);
export type CreateMemoryRequest = Static<typeof CreateMemoryRequest>;
export const CorrectMemoryRequest = Type.Object({ version, ...fields }, strict);
export type CorrectMemoryRequest = Static<typeof CorrectMemoryRequest>;
export const ForgetMemoryRequest = Type.Object({ version }, strict);
export type ForgetMemoryRequest = Static<typeof ForgetMemoryRequest>;

const save = { action: Type.Literal("save") };
const correct = { action: Type.Literal("correct"), id: MemoryId, version };
const forget = { action: Type.Literal("forget"), id: MemoryId, version };
export const MemoryProposal = Type.Union([
  Type.Object({ ...save, scope: MemoryScope, ...fields }, strict),
  Type.Object({ ...correct, scope: MemoryScope, ...fields }, strict),
  Type.Object({ ...forget, scope: MemoryScope }, strict),
]);
export type MemoryProposal = Static<typeof MemoryProposal>;

const project = Type.Literal("project");
const directProject = { scope: project, requestId: MemoryId, ...fields };
const directGlobal = {
  scope: Type.Literal("global"),
  requestId: MemoryId,
  text: Type.String({ pattern: "\\S", maxLength: MEMORY_GLOBAL_TEXT_LIMIT }),
};
const lesson = Type.Union([
  Type.Object({ kind: Type.Literal("report"), runId: MemoryId, turnId: MemoryId }, strict),
  Type.Object({ kind: Type.Literal("planner"), citation: text, explanation: text }, strict),
]);
export const BridgeMemoryRequest = Type.Union([
  MemoryProposal,
  Type.Object({ ...save, ...directProject }, strict),
  Type.Object({ ...correct, ...directProject }, strict),
  Type.Object({ ...save, ...directGlobal }, strict),
  Type.Object({ ...correct, ...directGlobal }, strict),
  Type.Object({ ...forget, scope: MemoryScope, requestId: MemoryId }, strict),
  Type.Object({ ...save, scope: project, ...fields, source: lesson }, strict),
]);
export type BridgeMemoryRequest = Static<typeof BridgeMemoryRequest>;

export const BridgeMemoryReport = Type.Object({
  runId: MemoryId,
  turnId: MemoryId,
  summary: text,
});
export type BridgeMemoryReport = Static<typeof BridgeMemoryReport>;

export const MemoryOwner = Type.Union([
  Type.Object({ scope: Type.Literal("project"), projectId: MemoryId }, strict),
  Type.Object({ scope: Type.Literal("global") }, strict),
]);
export type MemoryOwner = Static<typeof MemoryOwner>;

const identity = {
  id: MemoryId,
  owner: MemoryOwner,
  revision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
};
const date = Type.Integer({ minimum: 0, maximum: 8640000000000000 });
const summary = {
  ...identity,
  title: fields.title,
  status: Type.Union([
    Type.Literal("reported"),
    Type.Literal("verified"),
    Type.Literal("user-confirmed"),
  ]),
  updatedAt: date,
};

const attribution = { kind: text, reference: text };
export const MemoryMetadata = Type.Object(
  {
    format: Type.Literal(1),
    ...summary,
    createdAt: date,
    correctedAt: Type.Optional(date),
    correctedBy: Type.Optional(Type.Object(attribution, strict)),
    source: Type.Object({ ...attribution, evidence: Type.Optional(text) }, strict),
    conditions: fields.conditions,
  },
  strict,
);
export type MemoryMetadata = Static<typeof MemoryMetadata>;
export const MemoryNote = Type.Object(
  { ...MemoryMetadata.properties, body: fields.body, version },
  strict,
);
export type MemoryNote = Static<typeof MemoryNote>;
export const MemoryReceipt = Type.Object({ ...identity, version }, strict);
export type MemoryReceipt = Static<typeof MemoryReceipt>;
const action = Type.Union([save.action, correct.action, forget.action]);
export const BridgeMemoryResult = Type.Union([
  Type.Object({ action, scope: MemoryScope, approvalId: MemoryId }, strict),
  Type.Object(
    {
      action,
      receipt: MemoryReceipt,
      status: Type.Union([summary.status, Type.Literal("forgotten")]),
      source: Type.Union([
        Type.Literal("request"),
        Type.Literal("report"),
        Type.Literal("planner"),
      ]),
    },
    strict,
  ),
]);
export type BridgeMemoryResult = Static<typeof BridgeMemoryResult>;
export const MemorySummary = Type.Object(summary, strict);
export type MemorySummary = Static<typeof MemorySummary>;
export const MemoryList = Type.Object({
  notes: Type.Array(MemorySummary),
  errors: Type.Array(
    Type.Object({
      owner: MemoryOwner,
      id: Type.Optional(Type.String()),
      path: Type.String(),
      problem: Type.String(),
    }),
  ),
});
export type MemoryList = Static<typeof MemoryList>;

export const KNOWLEDGE_QUERY_LIMIT = 4096;
export const KnowledgeQuery = Type.Object(
  {
    query: Type.String({ maxLength: KNOWLEDGE_QUERY_LIMIT }),
    baseline: Type.Optional(Type.Boolean()),
  },
  strict,
);
export type KnowledgeQuery = Static<typeof KnowledgeQuery>;

export const KnowledgePath = Type.String({
  maxLength: 512,
  pattern: "^(?!.*/\\.{1,2}/)docs/[^\\x00-\\x1f\\\\]+\\.[mM](?:[dD]|[aA][rR][kK][dD][oO][wW][nN])$",
});
const offset = Type.Integer({ minimum: 0, maximum: 512 * 1024 });
export const KnowledgeDocumentRequest = Type.Object(
  { path: KnowledgePath, offset: Type.Optional(offset) },
  strict,
);
export type KnowledgeDocumentRequest = Static<typeof KnowledgeDocumentRequest>;

const passage = {
  text: Type.String(),
  offset,
  line: Type.Integer({ minimum: 1 }),
  clipped: Type.Boolean(),
};
export const KnowledgeDocument = Type.Object({
  kind: Type.Literal("document"),
  path: KnowledgePath,
  ...passage,
  nextOffset: Type.Optional(offset),
});
export type KnowledgeDocument = Static<typeof KnowledgeDocument>;
export const KnowledgeNote = Type.Object({
  kind: Type.Literal("note"),
  ...passage,
  ...summary,
  conditions: fields.conditions,
  source: Type.Object(attribution),
  correctedAt: MemoryMetadata.properties.correctedAt,
  correctedBy: MemoryMetadata.properties.correctedBy,
});
export type KnowledgeNote = Static<typeof KnowledgeNote>;
const coverage = Type.Union([
  Type.Literal("complete"),
  Type.Literal("partial"),
  Type.Literal("unavailable"),
]);
export const KnowledgeResult = Type.Object({
  docs: coverage,
  project: coverage,
  global: coverage,
  omitted: Type.Boolean(),
  matches: Type.Array(Type.Union([KnowledgeDocument, KnowledgeNote]), { maxItems: 6 }),
  baseline: Type.Array(KnowledgeNote, { maxItems: 3 }),
});
export type KnowledgeResult = Static<typeof KnowledgeResult>;
