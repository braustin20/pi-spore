import Type, { type Static } from "typebox";
import { ModelRef } from "./agents.js";
import { CardColumn } from "./kanban.js";
import { PIPELINE_ID_PATTERN } from "./pipelines.js";
import { PublicationInspection } from "./pull-requests.js";
import { WorkspaceState } from "./workspaces.js";

const { repository, line, headId } = PublicationInspection.properties;
const strict = { additionalProperties: false };
const publicationPolicy = Type.Optional(Type.Literal("configured"));
const Id = Type.String({ pattern: "^\\S+$" });
const Summary = Type.String({ pattern: "\\S", maxLength: 1000 });
export const NON_CODE_APPROVAL = "non-code-result";
export const NonCodeSubject = Type.Object(
  { fileName: Type.String({ minLength: 1 }), version: Type.Integer({ minimum: 1 }) },
  strict,
);

const Pipeline = Type.String({ pattern: PIPELINE_ID_PATTERN });
const ActiveLimit = Type.Integer({ minimum: 1 });
const Selection = Type.Union([
  Type.Object({ cardIds: Type.Array(Id, { minItems: 1, uniqueItems: true }) }, strict),
  Type.Object({ label: Type.String({ pattern: "\\S", maxLength: 40 }) }, strict),
  Type.Object({ revisionOf: Id }, strict),
]);

const Slice = Type.Object({ scope: Summary, pipeline: Pipeline, reason: Summary }, strict);
const Order = Type.Object(
  {
    cardId: Id,
    kind: Type.Union([Type.Literal("prerequisite"), Type.Literal("overlap")]),
    reason: Summary,
  },
  strict,
);
const Base = Type.Union([Type.String({ pattern: "^(?![-./~])[^\\s:\\\\]+$" }), Type.Null()]);
const Result = Type.Union([
  Type.Object({ kind: Type.Literal("pr"), summary: Summary, base: Base }, strict),
  Type.Object(
    { kind: Type.Literal("non-code"), summary: Summary, base: Type.Optional(Base) },
    strict,
  ),
]);
const Plan = Type.Object(
  {
    cardId: Id,
    outcome: Summary,
    scope: Summary,
    slices: Type.Array(Slice, { minItems: 1 }),
    checks: Type.Array(Summary, { minItems: 1 }),
    openDecisions: Type.Array(Summary),
    result: Result,
    after: Type.Array(Order),
  },
  strict,
);

export const SubmitNonCodeRequest = Type.Object(
  {
    path: Type.String({
      description: "Relative path to a workspace text artifact, with / separators",
      pattern: "^(?![A-Za-z]:|/|(?:.*/)?\\.{1,2}(?:/|$))[^\\\\]+$",
    }),
  },
  strict,
);
export const ResultReceipt = Type.Object(
  { approvalId: Id, version: Type.Integer({ minimum: 1 }) },
  strict,
);
export type ResultReceipt = Static<typeof ResultReceipt>;

export const PublicationFeedbackReview = Type.Object(
  {
    digest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    verdict: Type.Enum(["nonblocking", "routine-bots", "hold"]),
  },
  strict,
);
export type PublicationFeedbackReview = Static<typeof PublicationFeedbackReview>;

export const PlanCoverageRequest = Type.Object({}, strict);
export const PlanCoverage = Type.Union([
  Type.Null(),
  Type.Object(
    {
      versionId: Id,
      ...Type.Pick(Plan, ["cardId", "outcome", "scope", "slices", "checks", "result"]).properties,
      allowedPipelines: Type.Array(Pipeline),
      publication: Type.Optional(
        Type.Object({ repository, line, policy: publicationPolicy }, strict),
      ),
    },
    strict,
  ),
]);
export type PlanCoverage = Static<typeof PlanCoverage>;

export const ProposeSupervisionRequest = Type.Object(
  {
    selection: Selection,
    plans: Type.Array(Plan, { minItems: 1 }),
    activeLimit: Type.Optional(ActiveLimit),
  },
  strict,
);
export type ProposeSupervisionRequest = Static<typeof ProposeSupervisionRequest>;

export const ReviewSupervisionRequest = Type.Object({ versionId: Type.Optional(Id) }, strict);
export type ReviewSupervisionRequest = Static<typeof ReviewSupervisionRequest>;

export const SupervisionApprovalRequest = Type.Object({ versionId: Id }, strict);
export const SupervisionApprovalReceipt = Type.Object({ approvalId: Id }, strict);
export type SupervisionApprovalReceipt = Static<typeof SupervisionApprovalReceipt>;

const Blocker = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("card"),
      id: Id,
      member: Type.Boolean(),
      status: CardColumn,
      open: Type.Boolean(),
    },
    strict,
  ),
  Type.Object(
    { kind: Type.Literal("workspace"), id: Id, status: WorkspaceState, open: Type.Boolean() },
    strict,
  ),
]);
const Facts = Type.Object(
  {
    model: Type.Optional(ModelRef),
    column: CardColumn,
    archived: Type.Boolean(),
    workspaceId: Type.Optional(Id),
    blocked: Type.Boolean(),
    blockers: Type.Array(Blocker),
    unresolvedTarget: Type.Boolean(),
  },
  strict,
);
const Member = Type.Object(
  { ...Plan.properties, facts: Facts, independentOf: Type.Array(Id) },
  strict,
);
export const SupervisionDraft = Type.Object(
  {
    versionId: Id,
    createdAt: Type.Integer(),
    projectId: Id,
    vcs: Type.String(),
    isolation: Type.Literal("new"),
    selection: Selection,
    activeLimit: ActiveLimit,
    allowedPipelines: Type.Array(Pipeline),
    members: Type.Array(Member, { minItems: 1 }),
  },
  strict,
);
export type SupervisionDraft = Static<typeof SupervisionDraft>;

export const SUPERVISION_APPROVAL = "supervision-plan";
export const SupervisionSubject = Type.Object(
  {
    ...SupervisionDraft.properties,
    projectName: Type.String(),
    repository: Type.Optional(repository),
    publicationPolicy,
    delegatePRs: Type.Optional(Type.Literal(true)),
    model: Type.Literal("spore/auto"),
    issues: Type.Array(Type.String()),
    members: Type.Array(
      Type.Object(
        {
          ...Member.properties,
          title: Type.String(),
          prerequisites: Type.Array(
            Type.Object({ cardId: Id, versionId: Id, workspaceId: Type.Optional(Id) }, strict),
          ),
        },
        strict,
      ),
      { minItems: 1 },
    ),
  },
  strict,
);
export type SupervisionSubject = Static<typeof SupervisionSubject>;

const DispatchPlan = Type.Object({
  projectId: Id,
  versionId: Id,
  activeLimit: ActiveLimit,
  state: Type.Enum(["active", "paused", "ended"] as const),
  generation: Type.Integer({ minimum: 1 }),
});
export type DispatchPlan = Static<typeof DispatchPlan>;

const DispatchSlot = Type.Object({
  ticket: Type.Integer(),
  state: Type.Enum(["active", "queued", "waiting"] as const),
});
export type DispatchSlot = Static<typeof DispatchSlot>;

const MemberProgress = Type.Object({
  cardId: Id,
  workspaceId: Type.Optional(Id),
  chatId: Type.Optional(Id),
  runId: Type.Optional(Id),
  decisionId: Type.Optional(Id),
  approvalId: Type.Optional(Id),
  prNumber: Type.Optional(Type.Integer()),
  slot: Type.Optional(DispatchSlot),
  state: Type.Enum([
    "active",
    "queued",
    "returning",
    "ready",
    "waiting",
    "blocked",
    "complete",
  ] as const),
  reason: Type.String(),
});
export type MemberProgress = Static<typeof MemberProgress>;

export const SupervisionPlans = Type.Array(
  Type.Object({
    ...DispatchPlan.properties,
    working: Type.Integer(),
    members: Type.Array(
      Type.Object({
        ...MemberProgress.properties,
        title: Type.String(),
        publication: Type.Optional(
          Type.Object({
            repository,
            policy: publicationPolicy,
            base: Type.String(),
            number: Type.Optional(Type.Integer()),
            head: Type.Optional(headId),
            checks: Type.Optional(Type.String()),
            notice: Type.Optional(Type.String()),
          }),
        ),
      }),
    ),
    next: Type.Array(Id),
  }),
);
export type SupervisionPlans = Static<typeof SupervisionPlans>;

const Change = Type.Union([
  Type.Literal("missing"),
  Type.Literal("scope"),
  Type.Literal("target"),
  Type.Literal("model"),
  Type.Literal("dependencies"),
  Type.Literal("availability"),
]);
export const SupervisionReview = Type.Object(
  {
    draft: SupervisionDraft,
    current: Type.Array(
      Type.Object({ cardId: Id, changes: Type.Array(Change), facts: Type.Optional(Facts) }, strict),
    ),
  },
  strict,
);
export type SupervisionReview = Static<typeof SupervisionReview>;
