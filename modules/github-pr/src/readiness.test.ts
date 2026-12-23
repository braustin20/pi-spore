import type { Exec } from "@pi-spore/module-api";
import { exec as realExec } from "@pi-spore/server-core";
import { afterEach, expect, it, vi } from "vitest";
import {
  closeServer,
  git,
  json,
  openServerWithExec,
  pipelines,
  pullRequests,
  server,
  setUp,
} from "./testing.js";

afterEach(closeServer);

const page = <T>(...nodes: T[]) => ({
  totalCount: nodes.length,
  pageInfo: { hasNextPage: false },
  nodes,
});
const author = { __typename: "User", login: "reviewer" };
const url = "https://github.com/example/game";
const comment = {
  id: "comment",
  body: "Looks good",
  url: `${url}/pull/1#comment`,
  author,
  editor: null,
  updatedAt: "2026-01-01T00:00:00Z",
  lastEditedAt: null,
};

async function published() {
  let pushed = false;
  let created = false;
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  const exec = (async (command, args, options) => {
    if (command === "git" && args.includes("push")) {
      const result = await realExec(
        command,
        args.map((arg) => (arg === url ? origin : arg)),
        {
          ...options,
          env: { ...options.env, GIT_ALLOW_PROTOCOL: "file", SPORE_PUSH_URL: origin },
        },
      );
      pushed = true;
      return result;
    }
    if (command !== "gh") return realExec(command, args, options);
    if (args[0] === "api") {
      expect(args.slice(1, 4)).toEqual(["--hostname", "github.com", "graphql"]);
      expect(args).toEqual(expect.arrayContaining(["owner=example", "name=game", `line=${line}`]));
      if (unavailable) return { code: 1, stdout: "", stderr: "private diagnostic" };
      return ok(
        JSON.stringify({
          data: {
            repository: {
              url,
              base: { name: "main", target: { oid: baseId } },
              head: pushed ? head : null,
              pullRequests: created ? page(pr) : page(),
            },
          },
        }),
      );
    }
    if (args[0] === "pr" && args[1] === "create" && !created) {
      created = true;
      return ok(pr.url);
    }
    if (args[0] === "pr" && args[1] === "view")
      return ok(JSON.stringify({ ...pr, reviewDecision: "", statusCheckRollup: [] }));
    throw new Error("Unexpected GitHub operation");
  }) as Exec;
  await openServerWithExec(exec);
  const { workspace, origin } = await setUp(false);
  const { id: workspaceId, path, line } = workspace;
  if (!line) throw new Error("Missing test branch");
  git(path, "remote", "set-url", "origin", url);
  const headId = git(path, "rev-parse", "HEAD").trim();
  const head = { name: line, target: { oid: headId } };
  let baseId = git(path, "rev-parse", "main").trim();
  let unavailable = false;
  const target = { repository: "github.com/example/game", line, base: "main" };
  const caller = { workspaceId, agentId: "chat" };
  const reference = "assignment";
  const check = {
    id: "run",
    name: "test",
    __typename: "CheckRun",
    isRequired: true,
    status: "COMPLETED",
    conclusion: "SUCCESS" as string | null,
  };
  const pr = {
    number: 1,
    url: `${url}/pull/1`,
    title: "Jump",
    body: "Tested",
    state: "OPEN",
    headRepository: { url },
    baseRefName: target.base,
    baseRefOid: baseId,
    headRefName: line,
    headRefOid: headId,
    timelineItems: { totalCount: 0 },
    merged: false,
    mergeCommit: null as { oid: string } | null,
    isDraft: false,
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    autoMergeRequest: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null as string | null,
    statusCheckRollup: { commit: { oid: headId }, state: "SUCCESS", contexts: page(check) },
    comments: page(),
    reviews: page(),
    reviewThreads: page(),
  };
  pullRequests.setPublicationAuthority(
    async () => ({ reference, generation: 1, ticket: 1, recheck() {}, requireRun() {} }),
    () => caller.agentId,
  );
  const review = vi
    .spyOn(pipelines, "reviewedPublication")
    .mockResolvedValue({ runId: "reviewed", from: baseId, recheck() {} });
  await json(
    await server.request(
      "POST",
      "/api/bridge/workspace/pr",
      {
        ...target,
        baseId,
        headId,
        title: pr.title,
        body: pr.body,
        inspectedScopeChecksAndPrivacy: true,
      },
      { authorization: `Bearer ${server.agentTokens.issue(caller)}`, "idempotency-key": "create" },
    ),
    201,
  );
  return {
    pr,
    check,
    head,
    headId,
    review,
    assess: (nonblocking?: string, routineBots?: string) =>
      pullRequests.assessPublication({
        ...target,
        ...caller,
        reference,
        ...(nonblocking && { nonblocking }),
        ...(routineBots && { routineBots }),
      }),
    offline: () => {
      unavailable = true;
    },
    advanceBase: () => {
      baseId = "b".repeat(40);
    },
  };
}

it("waits for checks and required reviews and requires the published reviewed run", async () => {
  const { assess, check, pr, review, headId } = await published();
  expect(await assess()).toEqual({ state: "ready", checks: "Passed", number: 1, headId });
  Object.assign(check, { status: "IN_PROGRESS", conclusion: null });
  pr.statusCheckRollup.state = "PENDING";
  pr.mergeStateStatus = "BLOCKED";
  expect(await assess()).toMatchObject({ state: "pending" });
  Object.assign(check, { status: "COMPLETED", conclusion: "FAILURE" });
  pr.statusCheckRollup.state = "FAILURE";
  pr.statusCheckRollup.contexts = page(check, {
    ...check,
    id: "waiting",
    status: "QUEUED",
    conclusion: null,
  });
  expect(await assess()).toMatchObject({ state: "pending" });
  pr.statusCheckRollup.contexts = page(check);
  pr.reviewDecision = "REVIEW_REQUIRED";
  expect(await assess()).toMatchObject({ state: "pending" });
  pr.reviewDecision = null;
  pr.reviews = page({ ...comment, body: "", state: "PENDING", submittedAt: null });
  expect(await assess()).toMatchObject({ state: "pending" });
  pr.reviews = page();
  expect(await assess()).toMatchObject({
    state: "routine",
    number: 1,
    headId,
    failed: [{ name: "test", required: true }],
  });
  check.conclusion = "SUCCESS";
  pr.statusCheckRollup.state = "SUCCESS";
  pr.reviewDecision = "REVIEW_REQUIRED";
  expect(await assess()).toMatchObject({ state: "pending" });
  pr.mergeStateStatus = "CLEAN";
  pr.reviewDecision = null;
  review.mockRejectedValueOnce(new Error("Gates no longer pass"));
  expect(await assess()).toMatchObject({ state: "hold" });
});

it("routes known check failures, distinguishes stale and cancelled runs and holds unknown conclusions", async () => {
  const { assess, check, pr } = await published();
  pr.statusCheckRollup.state = "FAILURE";
  for (const conclusion of ["STARTUP_FAILURE", "ACTION_REQUIRED"]) {
    check.conclusion = conclusion;
    expect(await assess()).toMatchObject({ state: "routine", failed: [{ name: check.name }] });
  }
  pr.statusCheckRollup.state = "SUCCESS";
  check.conclusion = "STALE";
  expect(await assess()).toMatchObject({ state: "ready" });
  check.conclusion = "CANCELLED";
  expect(await assess()).toMatchObject({ state: "hold", reason: "A check was cancelled" });
  check.conclusion = "UNKNOWN";
  expect(await assess()).toMatchObject({ state: "hold" });
});

it("clears a change request only on a later approval by that reviewer", async () => {
  const { assess, pr } = await published();
  const request = {
    ...comment,
    body: "",
    state: "CHANGES_REQUESTED",
    submittedAt: comment.updatedAt,
  };
  const approval = {
    ...request,
    id: "approval",
    state: "APPROVED",
    submittedAt: "2026-01-02T00:00:00Z",
  };
  pr.reviewDecision = "APPROVED";
  pr.reviews = page(request, { ...approval, author: { ...author, login: "another" } });
  expect(await assess()).toMatchObject({ state: "hold" });
  pr.reviews = page(approval, request);
  expect(await assess()).toMatchObject({ state: "ready" });
  pr.reviewDecision = "CHANGES_REQUESTED";
  expect(await assess()).toMatchObject({ state: "hold" });
});

it("accepts no check rollup only with affirmative merge readiness", async () => {
  const { assess, pr } = await published();
  Object.assign(pr, { statusCheckRollup: null });
  expect(await assess()).toMatchObject({ state: "ready" });
  pr.mergeStateStatus = "BLOCKED";
  expect(await assess()).toMatchObject({ state: "hold" });
  pr.mergeStateStatus = "CLEAN";
  Reflect.deleteProperty(pr, "statusCheckRollup");
  expect(await assess()).toMatchObject({ state: "hold" });
});

it("holds incomplete, conflicting and unavailable evidence even with green checks", async () => {
  const { assess, pr, check, headId, offline } = await published();
  pr.statusCheckRollup.commit.oid = "a".repeat(40);
  expect(await assess()).toMatchObject({ state: "hold" });
  pr.statusCheckRollup.commit.oid = headId;
  pr.headRefOid = "c".repeat(40);
  expect(await assess()).toMatchObject({ state: "hold" });
  pr.headRefOid = headId;
  pr.timelineItems.totalCount = 1;
  expect(await assess()).toMatchObject({ state: "hold" });
  pr.timelineItems.totalCount = 0;
  pr.reviews = page({ ...comment, state: "CHANGES_REQUESTED", submittedAt: comment.updatedAt });
  expect(await assess()).toMatchObject({ state: "hold" });
  pr.reviews = page();
  pr.statusCheckRollup.contexts.totalCount++;
  expect(await assess()).toMatchObject({ state: "hold" });
  pr.statusCheckRollup.contexts = page(
    ...Array.from({ length: 101 }, (_, i) => ({ ...check, id: `check-${i}` })),
  );
  expect(await assess()).toMatchObject({ state: "hold" });
  pr.statusCheckRollup.contexts = page(check);
  const replies = page({ ...comment, state: "SUBMITTED" });
  pr.reviewThreads = page({ id: "thread", isResolved: true, comments: replies });
  replies.pageInfo.hasNextPage = true;
  expect(await assess()).toMatchObject({ state: "hold" });
  pr.reviewThreads = page();
  offline();
  expect(await assess()).toMatchObject({ state: "hold" });
});

it("invalidates nonblocking triage on edits and new reviews and holds unresolved human replies", async () => {
  const { assess, pr } = await published();
  pr.comments = page(comment);
  const first = await assess();
  if (first.state !== "triage") throw new Error(first.state);
  expect(await assess(first.digest)).toMatchObject({ state: "ready" });
  pr.comments = page({
    ...comment,
    body: "Please check",
    editor: author,
    lastEditedAt: comment.updatedAt,
  });
  const edited = await assess(first.digest);
  if (edited.state !== "triage") throw new Error(edited.state);
  const bot = { ...comment, id: "review", author: { __typename: "Bot", login: "bot" } };
  pr.reviews = page({ ...bot, state: "COMMENTED", submittedAt: bot.updatedAt });
  const mixed = await assess(edited.digest);
  if (mixed.state !== "triage") throw new Error(mixed.state);
  expect(mixed.feedback).toMatchObject([{ bot: false }, { bot: true }]);
  expect(await assess(undefined, mixed.digest)).toMatchObject({
    state: "routine",
    bots: [{ bot: true, kind: "review" }],
  });
  pr.reviews = page();
  pr.comments = page(bot);
  expect(await assess(undefined, mixed.digest)).toMatchObject({
    state: "triage",
    feedback: [{ bot: true, kind: "comment" }],
  });
  pr.comments = page();
  const thread = {
    id: "thread",
    isResolved: false,
    comments: page({ ...bot, state: "SUBMITTED" }),
  };
  pr.reviewThreads = page(thread);
  const inline = await assess();
  if (inline.state !== "triage") throw new Error(inline.state);
  expect(inline.feedback).toMatchObject([{ bot: true, kind: "inline" }]);
  pr.statusCheckRollup.state = "PENDING";
  expect(await assess(undefined, inline.digest)).toMatchObject({ state: "pending" });
  pr.statusCheckRollup.state = "SUCCESS";
  expect(await assess(undefined, inline.digest)).toMatchObject({
    state: "routine",
    bots: [{ bot: true }],
  });
  pr.comments = page(comment);
  const combined = await assess(undefined, inline.digest);
  if (combined.state !== "triage") throw new Error(combined.state);
  expect(combined.feedback).toMatchObject([{ bot: false }, { bot: true, kind: "inline" }]);
  expect(await assess(combined.digest)).toMatchObject({ state: "ready" });
  thread.comments = page({ ...bot, state: "SUBMITTED" }, { ...comment, state: "SUBMITTED" });
  expect(await assess(edited.digest)).toMatchObject({ state: "hold" });
});

it("rejects a moved base for readiness but can prove the exact merge without live gates", async () => {
  const { assess, pr, advanceBase, review, head, headId } = await published();
  advanceBase();
  expect(await assess()).toMatchObject({ state: "hold" });
  review.mockRejectedValue(new Error("Workspace archived"));
  pr.state = "MERGED";
  pr.merged = true;
  expect(await assess()).toMatchObject({ state: "hold" });
  const mergeOid = "d".repeat(40);
  pr.mergeCommit = { oid: mergeOid };
  head.target.oid = "e".repeat(40);
  expect(await assess()).toEqual({ state: "merged", number: 1, headId, mergeOid });
  pr.headRefOid = head.target.oid;
  expect(await assess()).toMatchObject({ state: "hold" });
});
