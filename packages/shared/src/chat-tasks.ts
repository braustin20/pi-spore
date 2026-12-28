import Type, { type Static } from "typebox";

const line = Type.String({
  minLength: 1,
  maxLength: 160,
  pattern: "^(?=.*\\S)[^\\u0000-\\u001f\\u007f\\u2028\\u2029]+$",
});
const task = {
  title: line,
  status: Type.Union([Type.Literal("pending"), Type.Literal("active"), Type.Literal("completed")]),
  laneId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 128,
      description: "Coordinator only: a lane id from this run",
    }),
  ),
};
const activity = Type.Optional(line);
const maxItems = 32;

export const ChatTasks = Type.Object(
  {
    tasks: Type.Array(Type.Object(task, { additionalProperties: false }), { maxItems }),
    activity,
  },
  { additionalProperties: false },
);
export type ChatTasks = Static<typeof ChatTasks>;

/** Full replacement on subscribe, reconnect, task change or lane workspace creation. */
export const ChatTasksSnapshot = Type.Object(
  {
    agentId: Type.String(),
    tasks: Type.Array(
      Type.Object(
        { ...task, workspaceId: Type.Optional(Type.String()) },
        { additionalProperties: false },
      ),
      { maxItems },
    ),
    activity,
  },
  { additionalProperties: false },
);
export type ChatTasksSnapshot = Static<typeof ChatTasksSnapshot>;
