import Type, { type Static } from "typebox";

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
