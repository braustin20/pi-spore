import { createHash } from "node:crypto";
import { type PrCheckState, PublicationInspection, parse } from "@pi-spore/shared";
import Type, { type Static, type TSchema } from "typebox";
import type { PublicationAssessment, PublicationFeedback } from "./contract.js";

const page = "totalCount pageInfo { hasNextPage }";
const comment = `id url body updatedAt lastEditedAt author { __typename login } editor { __typename login }`;
export const readinessFields = (number: number) => `
  merged mergeCommit { oid } baseRefOid isDraft isInMergeQueue isMergeQueueEnabled
  autoMergeRequest(includeStack:true) { enabledAt }
  mergeable mergeStateStatus reviewDecision
  statusCheckRollup {
    commit { oid } state
    contexts(first:100) { ${page} nodes {
      __typename
      ... on CheckRun { id name status conclusion isRequired(pullRequestNumber:${number}) }
      ... on StatusContext { id name:context state isRequired(pullRequestNumber:${number}) }
    } }
  }
  reviews(first:100) { ${page} nodes { ${comment} state submittedAt } }
  comments(first:100) { ${page} nodes { ${comment} } }
  reviewThreads(first:100) { ${page} nodes {
    id isResolved comments(first:100) { ${page} nodes { ${comment} state } }
  } }`;

const text = Type.String({ minLength: 1 });
const oid = PublicationInspection.properties.headId;
const connection = <T extends TSchema>(node: T) =>
  Type.Object({
    totalCount: Type.Integer({ minimum: 0 }),
    pageInfo: Type.Object({ hasNextPage: Type.Literal(false) }),
    nodes: Type.Array(node, { maxItems: 100 }),
  });

function complete<T extends { id: string }>({
  nodes,
  totalCount,
}: {
  nodes: T[];
  totalCount: number;
}) {
  if (nodes.length !== totalCount || new Set(nodes.map((n) => n.id)).size !== totalCount)
    throw new Error("Incomplete GitHub connection");
  return nodes;
}

const actor = Type.Object({ __typename: Type.Enum(["User", "Bot"]), login: text });
const message = {
  id: text,
  url: text,
  body: Type.String(),
  updatedAt: text,
  lastEditedAt: Type.Union([text, Type.Null()]),
  author: actor,
  editor: Type.Union([actor, Type.Null()]),
};
export const RUN_CONCLUSIONS: Record<string, PrCheckState> = {
  SUCCESS: "pass",
  FAILURE: "fail",
  TIMED_OUT: "fail",
  STARTUP_FAILURE: "fail",
  ACTION_REQUIRED: "fail",
  CANCELLED: "cancelled",
  SKIPPED: "skipped",
  NEUTRAL: "neutral",
  STALE: "neutral",
};

export const STATUS_STATES: Record<string, PrCheckState> = {
  SUCCESS: "pass",
  FAILURE: "fail",
  ERROR: "fail",
  PENDING: "pending",
  EXPECTED: "pending",
};

const status = Type.Enum(Object.keys(STATUS_STATES));
const check = { id: text, name: text, isRequired: Type.Boolean() };
const context = Type.Union([
  Type.Object({ ...check, __typename: Type.Literal("StatusContext"), state: status }),
  Type.Object({
    ...check,
    __typename: Type.Literal("CheckRun"),
    status: Type.Enum(["IN_PROGRESS", "PENDING", "QUEUED", "REQUESTED", "WAITING"]),
    conclusion: Type.Null(),
  }),
  Type.Object({
    ...check,
    __typename: Type.Literal("CheckRun"),
    status: Type.Literal("COMPLETED"),
    conclusion: Type.Enum(Object.keys(RUN_CONCLUSIONS)),
  }),
]);

export const MergeEvidence = Type.Object({
  merged: Type.Literal(true),
  mergeCommit: Type.Object({ oid }),
});

const OpenEvidence = Type.Object({
  merged: Type.Literal(false),
  mergeCommit: Type.Null(),
  baseRefOid: oid,
  isDraft: Type.Literal(false),
  isInMergeQueue: Type.Literal(false),
  isMergeQueueEnabled: Type.Literal(false),
  autoMergeRequest: Type.Null(),
  mergeable: Type.Enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  mergeStateStatus: Type.Enum(["CLEAN", "BLOCKED", "UNSTABLE", "UNKNOWN"]),
  reviewDecision: Type.Union([
    Type.Null(),
    Type.Enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]),
  ]),
  statusCheckRollup: Type.Union([
    Type.Null(),
    Type.Object({
      commit: Type.Object({ oid }),
      state: status,
      contexts: connection(context),
    }),
  ]),
  comments: connection(Type.Object(message)),
  reviews: connection(
    Type.Object({
      ...message,
      submittedAt: Type.Union([
        Type.Null(),
        Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z$" }),
      ]),
      state: Type.Enum(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"]),
    }),
  ),
  reviewThreads: connection(
    Type.Object({
      id: text,
      isResolved: Type.Boolean(),
      comments: connection(Type.Object({ ...message, state: Type.Literal("SUBMITTED") })),
    }),
  ),
});

function feedback(
  kind: PublicationFeedback["kind"],
  item: Static<typeof OpenEvidence>["comments"]["nodes"][number],
): PublicationFeedback {
  const { author, editor, lastEditedAt, body, url } = item;
  if (lastEditedAt && !editor) throw new Error("Unknown comment editor");
  return { kind, bot: author.__typename === "Bot" && editor?.__typename !== "User", body, url };
}

export function assessOpen(
  pr: { number: number; url: string; headRefOid: string },
  baseId: string,
  nonblocking?: string,
  routineBots?: string,
): PublicationAssessment {
  const { number, url, headRefOid: headId } = pr;
  const {
    baseRefOid,
    mergeable,
    mergeStateStatus,
    reviewDecision,
    statusCheckRollup: rollup,
    comments,
    reviews,
    reviewThreads,
  } = parse(OpenEvidence, pr, "PR evidence");
  const checks = rollup ? complete(rollup.contexts) : [];
  const decisions = complete(reviews);
  if (
    baseRefOid !== baseId ||
    (rollup && rollup.commit.oid !== headId) ||
    mergeable === "CONFLICTING"
  )
    return { state: "hold", reason: "Conflicting base, head or check evidence" };
  const failed: { name: string; required: boolean }[] = [];
  let pending = false;
  for (const check of checks) {
    const result =
      check.__typename === "StatusContext"
        ? STATUS_STATES[check.state]
        : check.conclusion === null
          ? "pending"
          : RUN_CONCLUSIONS[check.conclusion];
    if (result === "cancelled")
      return { state: "hold", reason: "A check was cancelled", checks: "Cancelled" };
    if (result === "pending") pending = true;
    if (result === "fail") failed.push({ name: check.name, required: check.isRequired });
  }
  const summary = rollup && STATUS_STATES[rollup.state];
  if (summary === "pending") pending = true;
  else if (failed.length > 0 !== (summary === "fail"))
    return { state: "hold", reason: "Check results disagree with GitHub's summary" };
  const status = pending
    ? "Pending"
    : failed.length
      ? `${failed.length} failed`
      : checks.length
        ? "Passed"
        : "None reported";
  const approvals = decisions.filter((r) => r.state === "APPROVED" && r.submittedAt);
  const outstanding = decisions.some(
    (request) =>
      request.state === "CHANGES_REQUESTED" &&
      !approvals.some(
        (approval) =>
          approval.author.__typename === request.author.__typename &&
          approval.author.login === request.author.login &&
          approval.submittedAt &&
          request.submittedAt &&
          Date.parse(approval.submittedAt) > Date.parse(request.submittedAt),
      ),
  );
  if (reviewDecision === "CHANGES_REQUESTED" || outstanding)
    return { state: "hold", reason: "Changes requested", checks: status };
  if (reviewDecision === "APPROVED" && !approvals.length)
    return { state: "hold", reason: "Missing approving review" };

  const items = complete(comments).map((c) => feedback("comment", c));
  for (const review of decisions)
    if (review.body || review.lastEditedAt) items.push(feedback("review", review));
  const bots: PublicationFeedback[] = [];
  for (const thread of complete(reviewThreads)) {
    const replies = complete(thread.comments).map((c) => feedback("inline", c));
    if (!replies.length) return { state: "hold", reason: "Missing review thread comments" };
    if (thread.isResolved) items.push(...replies);
    else if (replies.some((r) => !r.bot))
      return { state: "hold", reason: "Unresolved human review thread", checks: status };
    else bots.push(...replies);
  }
  const feedbackId = createHash("sha256")
    .update(JSON.stringify([url, headId, reviewDecision, comments, reviews, reviewThreads]))
    .digest("hex");
  if (items.length) {
    if (feedbackId === routineBots) bots.push(...items.filter((item) => item.bot));
    else if (feedbackId !== nonblocking)
      return { state: "triage", checks: status, digest: feedbackId, feedback: items };
  }

  if (
    pending ||
    reviewDecision === "REVIEW_REQUIRED" ||
    decisions.some((r) => r.state === "PENDING") ||
    mergeable === "UNKNOWN" ||
    mergeStateStatus === "UNKNOWN"
  )
    return {
      state: "pending",
      checks: status,
      reason: "Waiting for checks, reviews or mergeability",
    };
  if (failed.length || bots.length) {
    const digest = createHash("sha256")
      .update(JSON.stringify([feedbackId, failed, bots]))
      .digest("hex");
    return { state: "routine", checks: status, digest, number, headId, failed, bots };
  }
  if (mergeStateStatus !== "CLEAN")
    return { state: "hold", reason: "GitHub has not confirmed a clean merge" };
  return { state: "ready", checks: status, number, headId };
}
