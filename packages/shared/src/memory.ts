import Type, { type Static } from "typebox";

export const MEMORY_MAX_BYTES = 64 * 1024;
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
