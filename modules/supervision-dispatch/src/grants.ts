import { createHash } from "node:crypto";
import { ApiError, type ServerHost } from "@pi-spore/module-api";
import { PublicationInspection, SupervisionSubject } from "@pi-spore/shared";
import Type, { type Static } from "typebox";

const strict = { additionalProperties: false };
const id = Type.String({ pattern: "^\\S+$" });
const member = { projectId: id, versionId: id, cardId: id };
export const model = "spore/auto";
const Publication = Type.Object(
  {
    repository: PublicationInspection.properties.repository,
    policy: SupervisionSubject.properties.publicationPolicy,
  },
  strict,
);
export const Authorization = Type.Object(
  {
    ...member,
    permission: Type.Literal("start-and-plan"),
    publication: Type.Optional(Publication),
    isolation: Type.Literal("new"),
    base: Type.String({ pattern: "^(?![-./~])[^\\s:\\\\]+$" }),
    model: Type.Literal(model),
    activeLimit: Type.Integer({ minimum: 1 }),
    bindings: Type.Array(
      Type.Union([
        Type.Object({ ...member, workspaceId: id }, strict),
        Type.Object({ ...member, reference: id }, strict),
      ]),
    ),
    publishedWorkspaces: Type.Optional(Type.Array(id, { uniqueItems: true })),
  },
  strict,
);
export type Authorization = Static<typeof Authorization>;
export const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const stale = () =>
  new ApiError(409, "plan_changed", "Review a revised supervision proposal");

export function required<T>(members: Map<string, T>, cardId: string) {
  const value = members.get(cardId);
  if (value === undefined) throw stale();
  return value;
}

export function issuePlan(
  host: ServerHost,
  {
    versionId,
    projectId,
    members,
    activeLimit,
    isolation,
    repository,
    publicationPolicy,
    delegatePRs,
  }: SupervisionSubject,
) {
  const { store } = host;
  const references = new Map(members.map((m) => [m.cardId, host.newId()]));
  store.run(
    "INSERT INTO supervision_dispatch_plans (versionId, projectId, activeLimit) VALUES (?, ?, ?)",
    versionId,
    projectId,
    activeLimit,
  );
  members.forEach(({ cardId, prerequisites, result }, position) => {
    if (!result.base) throw stale();
    const grant: Authorization = {
      versionId,
      projectId,
      cardId,
      activeLimit,
      model,
      isolation,
      permission: "start-and-plan",
      ...(result.kind === "pr" &&
        delegatePRs &&
        repository && {
          publication: { repository, ...(publicationPolicy && { policy: publicationPolicy }) },
        }),
      base: result.base,
      bindings: prerequisites.map(({ cardId, workspaceId, versionId }) =>
        workspaceId
          ? { projectId, cardId, versionId, workspaceId }
          : { projectId, cardId, versionId, reference: required(references, cardId) },
      ),
    };
    const raw = JSON.stringify(grant);
    const reference = required(references, cardId);
    store.run(
      "INSERT INTO supervision_dispatch_grants (reference, active, authorization) VALUES (?, 1, ?)",
      reference,
      raw,
    );
    store.run(
      `INSERT INTO supervision_dispatch_members (reference, versionId, cardId, grantHash, position)
       VALUES (?, ?, ?, ?, ?)`,
      reference,
      versionId,
      cardId,
      digest(raw),
      position,
    );
  });
}
