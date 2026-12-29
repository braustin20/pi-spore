import { isDeepStrictEqual } from "node:util";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { HomeItemsKey } from "@pi-spore/mod-attention/server";
import { TaskPrGrantsKey } from "@pi-spore/mod-kanban/server";
import {
  type TaskPrEvidence,
  type TaskPrReader,
  TaskPrReviewsKey,
} from "@pi-spore/mod-pipelines/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { RunsKey } from "@pi-spore/mod-runs/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type GitPublication, type ServerHost } from "@pi-spore/module-api";
import type {
  ConfirmTaskUpdate,
  PrStatus,
  PullRequest,
  TaskUpdate,
  Workspace,
} from "@pi-spore/shared";
import type { TaskPrClaim } from "./contract.js";
import type { Gh } from "./gh.js";
import type { registerTaskProposals } from "./task-proposals.js";

export const TASK_FOLLOWUP = `ALTER TABLE github_pr_task_sends ADD COLUMN armed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE github_pr_task_sends ADD COLUMN posted_head TEXT;
ALTER TABLE github_pr_task_sends ADD COLUMN operation TEXT;
CREATE TABLE github_pr_task_events (
  approval_id TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, event TEXT NOT NULL,
  head TEXT, digest TEXT, detail TEXT NOT NULL
)`;

interface Opened {
  workspace_id: string;
  approval_id: string;
  repository: string;
  line: string;
  number: number;
  posted_head: string;
  decision: TaskPrClaim["decision"];
  version: string;
  armed: number;
  operation: string | null;
  detail: string;
}

export const openedTask = (host: ServerHost, id: string) =>
  host.store.get<Opened>(
    "SELECT * FROM github_pr_task_sends WHERE workspace_id = ? AND phase = 'opened'",
    id,
  );
const changed = () =>
  new ApiError(
    409,
    "task_pr_changed",
    "Task PR, review or tips changed. Refresh and check the PR tab.",
  );
const unknown = "Outcome unknown. Inspect GitHub manually. Do not resend.";
const drift = "Task, participants, approval or reviewed revision changed";
const failure = (pr: PullRequest) => {
  if (pr.state !== "open" || pr.draft || pr.mergeable === "conflicting")
    return "PR is not open, ready and conflict-free";
  if (pr.review === "changes_requested") return "Changes requested";
  if (pr.checks.some((c) => !c.name || (c.state !== "pass" && c.state !== "pending")))
    return "Not all checks passed";
};

export function taskFollowup(
  host: ServerHost,
  gh: Gh,
  options: {
    proposals: ReturnType<typeof registerTaskProposals>;
    tracked: Parameters<typeof registerTaskProposals>[1]["tracked"];
    inspect: GitPublication["inspect"];
    verifyMerge(claim: TaskPrClaim, number: number): Promise<TaskPrEvidence>;
    mergeBlocked(workspace: Workspace, pr: PullRequest): string | undefined;
    publish(id: string): Promise<void>;
  },
) {
  const { store } = host;
  const { proposals, tracked, inspect, mergeBlocked } = options;
  const workspaces = host.use(WorkspacesKey);
  const agents = host.use(AgentsKey);
  const grants = host.use(TaskPrGrantsKey);
  const reviews = host.use(TaskPrReviewsKey);
  const projects = host.use(ProjectsKey);
  const home = host.use(HomeItemsKey);
  const load = (id: string) => openedTask(host, id);
  const requireOpened = (id: string) => {
    const row = load(id);
    if (!row) throw changed();
    return row;
  };
  function record(
    row: Opened,
    actor: string,
    event: string,
    detail: string,
    head?: string,
    digest?: string,
  ) {
    const at = host.now();
    store.run(
      "INSERT INTO github_pr_task_events VALUES (?,?,?,?,?,?,?)",
      row.approval_id,
      at,
      actor,
      event,
      head ?? null,
      digest ?? null,
      detail,
    );
    store.run(
      "UPDATE github_pr_task_sends SET detail = ?, at = ? WHERE approval_id = ?",
      detail,
      at,
      row.approval_id,
    );
    grants.changed();
    home.changed();
    if (event === "opened" || event === "dispatch") return;
    const owner = proposals.claim(row.approval_id, "opened")?.requesterId;
    if (
      owner &&
      agents.inWorkspace(row.workspace_id).some((a) => a.id === owner && a.active) &&
      !agents.isClosed(owner)
    )
      agents.deliver(
        owner,
        `Task PR #${row.number}: ${detail} Do not push, merge or start fixes automatically.`,
        "chat-bound",
      );
  }
  function disarm(id: string, reason: string, actor = "server") {
    store.transaction(() => {
      const row = store.get<Opened>(
        "UPDATE github_pr_task_sends SET armed = 0 WHERE workspace_id = ? AND armed = 1 RETURNING *",
        id,
      );
      if (row) record(row, actor, "disarmed", `Conditional merge stopped. ${reason}.`);
    });
  }
  function claimFor(row: Opened) {
    const claim = proposals.claim(row.approval_id, "opened");
    if (
      !claim ||
      row.version !== claim.version ||
      row.decision !== claim.decision ||
      row.repository !== claim.repository ||
      row.workspace_id !== claim.workspaceId ||
      row.line !== claim.line
    )
      throw changed();
    return claim;
  }
  function current(row: Opened, mode: "merge" | "manual" | "update", evidence?: TaskPrEvidence) {
    const id = row.workspace_id;
    const live = requireOpened(id);
    const pr = tracked(id);
    if (
      live.operation ||
      store.get(
        "SELECT 1 FROM github_pr_task_events WHERE approval_id = ? AND event IN ('merge', 'manual')",
        row.approval_id,
      ) ||
      live.approval_id !== row.approval_id ||
      live.posted_head !== row.posted_head ||
      live.number !== row.number ||
      pr?.number !== row.number ||
      pr.url !== `https://github.com/${row.repository}/pull/${row.number}` ||
      workspaces.get(id).state !== "active" ||
      workspaces.archiving().has(id)
    )
      throw changed();
    if (mode === "manual") return;
    const claim = claimFor(live);
    const view: PullRequest = JSON.parse(pr.view);
    if (
      view.state !== "open" ||
      view.line !== claim.line ||
      view.base !== claim.base ||
      view.headId !== row.posted_head ||
      (mode === "merge" &&
        (!live.armed ||
          claim.decision !== "open-and-merge" ||
          claim.headId !== row.posted_head ||
          pr.watch_state !== "watching"))
    )
      throw changed();
    proposals.validate(claim, mode, evidence);
  }
  function reconcile(stopped?: string) {
    for (const row of store.all<Opened>("SELECT * FROM github_pr_task_sends WHERE armed = 1")) {
      try {
        const claim = claimFor(row);
        if (stopped === claim.plannerId || stopped === claim.requesterId) throw changed();
        current(row, "merge");
      } catch {
        disarm(row.workspace_id, drift);
      }
    }
  }
  grants.onRevoke((id) => {
    disarm(id, "User revoked delegation", "user");
    if (load(id)) void options.publish(id).catch(() => home.changed());
  });
  agents.onChange((id, change) => {
    if (change === "user-stop" || change === "chat" || change === "status")
      reconcile(change === "user-stop" ? id : undefined);
  });
  agents.afterWorkerChange(() => reconcile());
  host.use(RunsKey).onChange(() => reconcile());
  workspaces.afterStateChange(() => reconcile());
  workspaces.beforeLeaveActive(async ({ id }) => disarm(id, "Workspace leaving active use"));

  async function view(row: Opened) {
    const { path } = workspaces.get(row.workspace_id);
    const result = await gh.taskView(path, row.repository, row.number);
    const { pr } = result;
    if (
      pr.number !== row.number ||
      pr.url !== `https://github.com/${row.repository}/pull/${row.number}` ||
      pr.line !== row.line
    )
      throw changed();
    return result;
  }
  async function target(row: Opened, base: string, ancestor: string) {
    const { path } = workspaces.get(row.workspace_id);
    const remote = await inspect(path, base, row.line, ancestor);
    const prs = await gh.taskNumbers(path, row.repository, row.line);
    if (
      remote.repository !== row.repository ||
      remote.postedHead !== row.posted_head ||
      prs.length !== 1 ||
      prs[0]?.number !== row.number
    )
      throw changed();
    const { pr, baseOid } = await view(row);
    if (
      pr.state !== "open" ||
      pr.headId !== row.posted_head ||
      pr.base !== base ||
      baseOid !== remote.baseOid
    )
      throw changed();
    return remote;
  }
  const resolve: TaskPrReader["resolve"] = async (
    { workspaceId, snapshot, line },
    baseAncestor,
  ) => {
    const row = requireOpened(workspaceId);
    const { repository, pushDestination, base } = snapshot.destination;
    current(row, "update");
    const remote = await target(row, base, baseAncestor);
    if (
      remote.repository !== repository ||
      row.line !== line ||
      pushDestination !== `github.com/${repository}`
    )
      throw changed();
    return {
      kind: "update",
      repository,
      pushDestination,
      line,
      base,
      baseAncestor,
      baseOid: remote.baseOid,
      number: row.number,
      postedHead: row.posted_head,
    };
  };

  async function send(
    row: Opened,
    mode: "merge" | "manual" | "update",
    head: string,
    write: () => Promise<void>,
    evidence?: TaskPrEvidence,
  ) {
    const actor = mode === "merge" ? "server" : "user";
    store.transaction(() => {
      current(row, mode, evidence);
      store.run(
        "UPDATE github_pr_task_sends SET armed = 0, operation = ? WHERE approval_id = ?",
        mode,
        row.approval_id,
      );
      record(
        row,
        actor,
        "dispatch",
        `Sending ${mode === "update" ? "update" : "merge"} for #${row.number}.`,
        head,
        evidence?.digest,
      );
    });
    try {
      await write();
      const { pr } = await view(row);
      if (pr.headId !== head || pr.state !== (mode === "update" ? "open" : "merged"))
        throw changed();
      store.transaction(() => {
        store.run(
          "UPDATE github_pr_task_sends SET operation = NULL, posted_head = ? WHERE approval_id = ?",
          head,
          row.approval_id,
        );
        record(
          row,
          actor,
          mode,
          mode === "update"
            ? `Pushed reviewed update ${head}. Conditional merge is off.`
            : `Merged PR #${row.number}.`,
          head,
          evidence?.digest,
        );
      });
      return pr;
    } catch {
      await uncertain(row);
      throw new ApiError(409, "task_pr_unknown", unknown);
    }
  }
  async function uncertain(row: Opened) {
    const observed = await view(row).catch(() => undefined);
    store.transaction(() => {
      if (
        store.run(
          "UPDATE github_pr_task_sends SET operation = 'unknown' WHERE approval_id = ? AND operation != 'unknown'",
          row.approval_id,
        ).changes
      )
        record(
          row,
          "server",
          "unknown",
          `${unknown} ${observed ? `Observed ${observed.pr.state} at ${observed.pr.headId}.` : "Unable to verify PR."}`,
        );
    });
  }
  host.onStarted(() => {
    reconcile();
    for (const row of store.all<Opened>(
      "SELECT * FROM github_pr_task_sends WHERE operation IS NOT NULL AND operation != 'unknown'",
    ))
      void uncertain(row)
        .then(() => options.publish(row.workspace_id))
        .catch(() => home.changed());
  });

  async function observe(id: string, poll: boolean) {
    const row = requireOpened(id);
    try {
      const { pr, body, baseOid } = await view(row);
      if (!row.armed) return pr;
      const claim = claimFor(row);
      const invalid = (value: Awaited<ReturnType<typeof view>>) =>
        value.pr.base !== claim.base ||
        value.pr.title !== claim.title ||
        value.body !== claim.body ||
        value.baseOid !== claim.baseOid ||
        value.pr.headId !== claim.headId
          ? "PR text or tips changed"
          : failure(value.pr);
      const reason = invalid({ pr, body, baseOid });
      if (reason) {
        disarm(id, reason);
        return pr;
      }
      current(row, "merge");
      const evidence = await options.verifyMerge(claim, row.number);
      const workspace = workspaces.get(id);
      const blocker = await gh.reviewState(workspace.path, row.repository, pr, baseOid);
      if (blocker && blocker !== "calculating") {
        disarm(id, blocker);
        return pr;
      }
      const fresh = await view(row);
      const stop = invalid(fresh);
      if (stop) disarm(id, stop);
      else if (
        poll &&
        !blocker &&
        !mergeBlocked(workspace, fresh.pr) &&
        !mergeBlocked(workspace, pr)
      ) {
        if (!isDeepStrictEqual(pr.checks, fresh.pr.checks) || pr.review !== fresh.pr.review)
          throw changed();
        await verifyLocal(workspace, claim.headId);
        return await send(
          row,
          "merge",
          claim.headId,
          () => gh.merge(workspace.path, row.number, claim.headId, row.repository),
          evidence,
        );
      }
      return fresh.pr;
    } catch {
      disarm(id, "Could not verify PR identity, reviews or task evidence");
      throw changed();
    }
  }
  async function verifyLocal(workspace: Workspace, head: string) {
    const project = await projects.get(workspace.projectId);
    const vcs = projects.vcsFor(project);
    if (!vcs.verifyConflict) throw changed();
    await vcs.verifyConflict(project, workspace, head);
  }

  async function update(id: string, confirm?: ConfirmTaskUpdate): Promise<TaskUpdate> {
    const row = requireOpened(id);
    const workspace = workspaces.get(id);
    let diff = "";
    try {
      current(row, "update");
      const claim = claimFor(row);
      const project = await projects.get(workspace.projectId);
      const headId = await projects.vcsFor(project).changes?.head(workspace);
      if (!headId || headId === row.posted_head) throw changed();
      disarm(id, "Workspace has new commits");
      const evidence = await reviews.taskPrEvidence(id, confirm?.digest);
      const remote = await target(row, claim.base, claim.baseOid);
      const forward = await remote.fastForward(headId);
      diff = forward.diff;
      const { repository, line, number, posted_head: postedHead } = row;
      const destination = {
        repository,
        line,
        number,
        postedHead,
        base: claim.base,
        baseOid: remote.baseOid,
      };
      if (
        !evidence ||
        evidence.headId !== headId ||
        evidence.remote.kind !== "update" ||
        !isDeepStrictEqual(evidence.remote, {
          ...destination,
          kind: "update",
          baseAncestor: evidence.remote.baseAncestor,
          pushDestination: claim.pushDestination,
        })
      )
        throw changed();
      const targetInfo = { ...destination, headId, digest: evidence.digest };
      await verifyLocal(workspace, headId);
      current(row, "update", evidence);
      if (confirm) {
        if (!isDeepStrictEqual(confirm, { ...targetInfo, confirm: true })) throw changed();
        await send(row, "update", headId, forward.push, evidence);
      }
      return { diff, target: targetInfo };
    } catch (error) {
      if (confirm)
        throw error instanceof ApiError && error.code === "task_pr_unknown" ? error : changed();
      return {
        diff,
        blocked: diff
          ? "Needs fresh cumulative and posted-tip review, passing gates and a clean checkout."
          : "Cannot verify a fast-forward to this PR. Check the task, branch and tips.",
      };
    }
  }
  return {
    resolve,
    observe,
    disarm,
    update,
    adopted(claim: TaskPrClaim, pr: PullRequest) {
      const armed = claim.decision === "open-and-merge";
      const row = requireOpened(claim.workspaceId);
      store.run(
        "UPDATE github_pr_task_sends SET armed = ?, posted_head = ? WHERE approval_id = ?",
        armed ? 1 : 0,
        claim.headId,
        claim.approvalId,
      );
      record(row, "server", "opened", row.detail, claim.headId, claim.digest);
      const reason = failure(pr);
      if (reason) disarm(claim.workspaceId, reason);
    },
    status(id: string): PrStatus["task"] {
      const row = load(id);
      if (!row) return;
      return {
        repository: row.repository,
        armed: !!row.armed,
        locked: !!row.operation,
        detail: row.detail,
        revoked: !!grants.status(id)?.history.some((h) => h.event === "revoked"),
      };
    },
    async manual(workspace: Workspace, headId: string) {
      const row = requireOpened(workspace.id);
      disarm(workspace.id, "User chose a manual merge", "user");
      const { pr } = await view(row).catch(() => {
        throw changed();
      });
      const blocked = mergeBlocked(workspace, pr);
      if (blocked || pr.headId !== headId || pr.base !== workspace.base) throw changed();
      await send(row, "manual", headId, () =>
        gh.merge(workspace.path, row.number, headId, row.repository),
      );
    },
  };
}
