import Type, { type Static } from "typebox";

const nullableText = Type.Union([Type.String(), Type.Null()]);
const entry = Type.Object({
  id: Type.String(),
  title: Type.String(),
  createdAt: Type.Integer(),
  state: nullableText,
});
export const HermesHistory = Type.Object({
  handoffs: Type.Array(entry),
  sessions: Type.Array(entry),
});
export type HermesHistory = Static<typeof HermesHistory>;

export const HermesHistoryDetail = Type.Union([
  Type.Object({
    direction: Type.Union([Type.Literal("in"), Type.Literal("out")]),
    request: Type.String(),
    result: nullableText,
    resolution: nullableText,
    sessionId: nullableText,
  }),
  Type.Object({
    prompts: Type.Array(
      Type.Object({ input: Type.String(), state: Type.String(), createdAt: Type.Integer() }),
    ),
  }),
]);
export type HermesHistoryDetail = Static<typeof HermesHistoryDetail>;
