import Type, { type Static } from "typebox";
import { TrustedModelServer } from "./model-servers.js";

const strict = { additionalProperties: false };
const label = Type.String({ pattern: "\\S", maxLength: 100 });
const projectIds = Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true });

export const CreateMessagingAssistantRequest = Type.Object({ label, projectIds }, strict);
export type CreateMessagingAssistantRequest = Static<typeof CreateMessagingAssistantRequest>;
export const ReplaceMessagingGrantsRequest = Type.Object({ projectIds }, strict);
export type ReplaceMessagingGrantsRequest = Static<typeof ReplaceMessagingGrantsRequest>;

export const MessagingAssistant = Type.Object(
  {
    id: Type.String(),
    label,
    credentialFile: Type.String(),
    createdAt: Type.Integer(),
    revokedAt: Type.Union([Type.Integer(), Type.Null()]),
    grants: Type.Array(Type.Object({ id: Type.String(), projectId: Type.String() }, strict)),
  },
  strict,
);
export type MessagingAssistant = Static<typeof MessagingAssistant>;
export const MessagingAssistantList = Type.Object(
  { assistants: Type.Array(MessagingAssistant) },
  strict,
);
export type MessagingAssistantList = Static<typeof MessagingAssistantList>;

const id = Type.String({ pattern: "^[A-Za-z0-9_-]+$", maxLength: 128 });
const text = Type.String({ pattern: "^(?=\\s*\\S)[^\\x00\\uD800-\\uDFFF]+$", maxLength: 8_000 });
const kind = Type.Union([Type.Literal("notice"), Type.Literal("question")]);
const modelChange = Type.Literal("model_change");
const target = { projectId: id, requestId: id };
const reason = Type.Union([Type.Literal("unavailable"), Type.Literal("declined")]);
const status = Type.Union([
  Type.Literal("accepted"),
  Type.Literal("delivered"),
  Type.Literal("answered"),
  Type.Literal("failed"),
  Type.Literal("refreshed"),
  Type.Literal("informational"),
]);

export const MessagingRetryKey = Type.String({ pattern: "^[!-~]+$", maxLength: 128 });
const message = { projectId: id, kind, text };
const signal = { projectId: id, kind: modelChange, server: TrustedModelServer.properties.name };
export const MessagingSubmit = Type.Union([
  Type.Object(message, strict),
  Type.Object(signal, strict),
]);
export type MessagingSubmit = Static<typeof MessagingSubmit>;
export const LOCAL_ASSISTANT_ID = "local";
export const LocalMessagingThreads = Type.Array(
  Type.Object({ projectId: id, grantId: id }, strict),
);
export const MessagingSender = Type.String({
  pattern: "^(?=\\s*\\S)[^\\x00-\\x1f\\x7f\\uD800-\\uDFFF]+$",
  maxLength: 100,
});
const from = Type.Optional(MessagingSender);
export const LocalMessagingSubmit = Type.Union([
  Type.Object({ ...message, from }, strict),
  Type.Object({ ...signal, from }, strict),
]);
export type LocalMessagingSubmit = Static<typeof LocalMessagingSubmit>;
export const MessagingStatus = Type.Object(target, strict);
export type MessagingStatus = Static<typeof MessagingStatus>;
export const MessagingReplies = Type.Object(
  {
    ...target,
    after: Type.Optional(id),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  strict,
);
export type MessagingReplies = Static<typeof MessagingReplies>;

const outcome = { status, reason: Type.Union([reason, Type.Null()]) };
export const MessagingReceipt = Type.Object({ requestId: id, ...outcome }, strict);
export type MessagingReceipt = Static<typeof MessagingReceipt>;
const entry = { id, text, createdAt: Type.Integer() };
const reply = { ...entry, author: Type.Union([Type.Literal("user"), Type.Literal("recipient")]) };
export const MessagingReply = Type.Object(reply, strict);
export type MessagingReply = Static<typeof MessagingReply>;
export const MessagingReplyPage = Type.Object(
  { replies: Type.Array(MessagingReply, { maxItems: 100 }) },
  strict,
);
export type MessagingReplyPage = Static<typeof MessagingReplyPage>;

export const MessagingTransition = Type.Union([
  Type.Object({ status: Type.Literal("delivered") }, strict),
  Type.Object({ status: Type.Literal("answered"), text }, strict),
  Type.Object({ status: Type.Literal("failed"), reason }, strict),
]);
export type MessagingTransition = Static<typeof MessagingTransition>;

export const MessagingThreadTarget = Type.Object({ assistantId: id, projectId: id }, strict);
export const MessagingUserReply = Type.Object({ grantId: id, requestId: id, text }, strict);
export type MessagingUserReply = Static<typeof MessagingUserReply>;
const problem = { grantId: id, requestId: id, attempt: id };
export const MessagingAction = Type.Union([
  Type.Object({ ...problem, action: Type.Literal("answer"), text }, strict),
  Type.Object(
    {
      ...problem,
      action: Type.Union([Type.Literal("decline"), Type.Literal("retry"), Type.Literal("dismiss")]),
    },
    strict,
  ),
]);
export type MessagingAction = Static<typeof MessagingAction>;
export const MessagingProblem = Type.Object(
  {
    ...MessagingThreadTarget.properties,
    grantId: id,
    requestId: id,
    project: Type.String(),
    assistant: label,
    kind: Type.Union([Type.Literal("question"), modelChange]),
    text,
    state: Type.Union([
      Type.Literal("waiting"),
      Type.Literal("unresolved"),
      Type.Literal("interrupted"),
    ]),
  },
  strict,
);
export type MessagingProblem = Static<typeof MessagingProblem>;
export const MessagingThread = Type.Object(
  {
    entries: Type.Array(
      Type.Union([
        Type.Object(
          {
            ...entry,
            grantId: id,
            author: Type.Literal("assistant"),
            from,
            kind: Type.Union([kind, modelChange]),
            ...outcome,
          },
          strict,
        ),
        Type.Object({ ...reply, grantId: id, requestId: id }, strict),
      ]),
    ),
  },
  strict,
);
export type MessagingThread = Static<typeof MessagingThread>;
