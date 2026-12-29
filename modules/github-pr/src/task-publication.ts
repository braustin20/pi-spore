import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { ApprovalsKey, HomeItemsKey } from "@pi-spore/mod-attention/server";
import { TaskPrGrantsKey } from "@pi-spore/mod-kanban/server";
import type { TaskPrReader } from "@pi-spore/mod-pipelines/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, GitPublicationKey, type ServerHost } from "@pi-spore/module-api";
import {
  type HomeNotice,
  type PullRequest,
  parse,
  type TaskPrActivity,
  TaskPrDestination,
  type Workspace,
} from "@pi-spore/shared";
import type { TaskPrClaim } from "./contract.js";
import type { Gh } from "./gh.js";
import { openedTask, taskFollowup } from "./task-followup.js";
import { registerTaskProposals } from "./task-proposals.js";
import { recovering } from "./task-recovery.js";

export const TASK_SENDS = `ALTER TABLE github_pr_proposals ADD COLUMN withdrawable INTEGER NOT NULL DEFAULT 0;
CREATE TABLE github_pr_task_sends (
  approval_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, repository TEXT NOT NULL, line TEXT NOT NULL,
  version TEXT NOT NULL, decision TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL,
  invalidated INTEGER, push_at INTEGER, pushed_at INTEGER, create_at INTEGER, created_at INTEGER,
  number INTEGER, detail TEXT NOT NULL
);
CREATE UNIQUE INDEX github_pr_task_target ON github_pr_task_sends(repository COLLATE NOCASE, line) WHERE phase != 'manual';
CREATE TABLE github_pr_manual_sends (workspace_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE github_pr_unresolved (line_hash TEXT NOT NULL, target_hash TEXT PRIMARY KEY)`;

const JOB = "github-pr.task-send";
type Phase =
  | "queued"
  | "pushing"
  | "pushed"
  | "creating"
  | "created"
  | "opened"
  | "manual"
  | "blocked";
interface Send {
  approval_id: string;
  workspace_id: string;
  repository: string;
  line: string;
  phase: Phase;
  version: string;
  decision: TaskPrClaim["decision"];
  invalidated: number | null;
  number: number | null;
  operation: string | null;
  at: number;
  detail: string;
}
const busy = () =>
  new ApiError(
    409,
    "publication_busy",
    "Publication is reserved. Check the task PR on Home before sending.",
  );
const active = "phase IN ('queued','pushing','pushed','creating','created')";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const target = (repository: string, line: string) => hash(`${repository.toLowerCase()}:${line}`);
const url = (repository: string, number: number) =>
  `https://github.com/${repository}/pull/${number}`;

export function taskPublication(
  host: ServerHost,
  gh: Gh,
  options: Pick<
    Parameters<typeof registerTaskProposals>[1],
    "declined" | "pending" | "tracked" | "requestWorkspacePr"
  > & {
    remote?: TaskPrReader["resolve"];
    receive?: ((claim: TaskPrClaim) => true) | false;
    adopt(workspace: Workspace, pr: PullRequest): void;
    mergeBlocked(workspace: Workspace, pr: PullRequest): string | undefined;
    publish(id: string): Promise<void>;
  },
) {
  const { store } = host;
  const git = host.use(GitPublicationKey);
  const workspaces = host.use(WorkspacesKey);
  const grants = host.use(TaskPrGrantsKey);
  const home = host.use(HomeItemsKey);
  const approvals = host.use(ApprovalsKey);
  const load = (id: string) =>
    store.get<Send>("SELECT * FROM github_pr_task_sends WHERE approval_id = ?", id);
  const reviewing = (id: string) =>
    !!store.get(`SELECT 1 FROM github_pr_recovery WHERE workspaceId = ? AND ${recovering}`, id);
  const protectedLine = (line: string) =>
    store.get(`SELECT 1 FROM github_pr_recovery WHERE line = ? AND ${recovering}`, line) ||
    store.get("SELECT 1 FROM github_pr_task_sends WHERE line = ? AND phase != 'manual'", line) ||
    store.get("SELECT 1 FROM github_pr_unresolved WHERE line_hash = ?", hash(line));
  const writers = new Map<string, { path: string; line: string; opaque: boolean }>();
  const reservedTarget = (repository: string, line: string) =>
    store.get(
      `SELECT 1 FROM github_pr_recovery WHERE repository = ? COLLATE NOCASE AND line = ? AND ${recovering}`,
      repository,
      line,
    ) || sentTarget(repository, line);
  const sentTarget = (repository: string, line: string) =>
    store.get(
      "SELECT 1 FROM github_pr_task_sends WHERE repository = ? COLLATE NOCASE AND line = ? AND phase != 'manual'",
      repository,
      line,
    ) ||
    store.get("SELECT 1 FROM github_pr_unresolved WHERE target_hash = ?", target(repository, line));
  async function writingTo(path: string, line: string) {
    if (![...writers.values()].some((w) => w.line === line)) return false;
    const destination = await git.pushTarget(path, line);
    return writers.has(target(destination.key, line));
  }
  function blocksDiscovery(pr: PullRequest) {
    if (!protectedLine(pr.line) && ![...writers.values()].some((w) => w.line === pr.line))
      return false;
    const repository = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/[1-9]\d*$/i.exec(
      pr.url,
    )?.[1];
    return (
      !repository ||
      writers.has(target(repository, pr.line)) ||
      !!reservedTarget(repository, pr.line)
    );
  }
  const spent = (id: string) =>
    !!store.get(
      "SELECT 1 FROM github_pr_manual_sends WHERE workspace_id = ? UNION ALL SELECT 1 FROM github_pr_task_sends WHERE workspace_id = ? AND push_at IS NOT NULL",
      id,
      id,
    );
  const reserved = (id: string) =>
    !!store.get(
      "SELECT 1 FROM github_pr_task_sends WHERE workspace_id = ? AND phase != 'manual'",
      id,
    );
  function pending(id: string, approvalId?: string) {
    const binding = grants.status(id);
    if (!binding) return false;
    return approvals
      .current(binding.grant.runId ? "run-pr" : "workspace-pr")
      .some((a) => a.workspaceId === id && a.state === "open" && a.id !== approvalId);
  }
  const manual = new AsyncLocalStorage<{
    path: string;
    line: string;
    approvalId: string | undefined;
    key: string;
  }>();
  const occupied = (id: string) => reviewing(id) || publishing(id);
  const publishing = (id: string) =>
    reserved(id) || [...writers.values()].some((w) => w.path === workspaces.get(id).path);

  // Keep the reservation through create and adoption, not just the provider's push.
  async function exclusive<T>(
    workspace: Workspace,
    approvalId: string | undefined,
    open: () => Promise<T>,
  ) {
    const { id, line, path } = workspace;
    if (!line || occupied(id) || pending(id, approvalId)) throw busy();
    const destination = await git.pushTarget(path, line);
    const key = target(destination.key, line);
    if (writers.has(key) || occupied(id) || pending(id, approvalId)) throw busy();
    writers.set(key, { path, line, opaque: !destination.repository });
    try {
      return await manual.run({ path, line, approvalId, key }, open);
    } finally {
      writers.delete(key);
    }
  }
  git.guardPush(async (path, line, resolveTarget) => {
    const owner = manual.getStore();
    const inside = owner?.path === path && owner.line === line;
    const destination = await resolveTarget();
    const key = target(destination.key, line);
    const workspace = workspaces.list().find((w) => w.path === path && w.line === line);
    if (inside ? owner.key !== key : writers.has(key)) throw busy();
    if (
      workspace &&
      (reviewing(workspace.id) ||
        reserved(workspace.id) ||
        pending(workspace.id, inside ? owner.approvalId : undefined))
    )
      throw busy();
    if (
      protectedLine(line) &&
      (!destination.repository || reservedTarget(destination.repository, line))
    )
      throw busy();
    if (workspace && grants.status(workspace.id))
      store.run(
        "INSERT OR IGNORE INTO github_pr_manual_sends VALUES (?, ?)",
        workspace.id,
        host.now(),
      );
    if (!inside) writers.set(key, { path, line, opaque: !destination.repository });
    return () => {
      if (!inside) writers.delete(key);
    };
  });

  async function inspect(path: string, base: string, line?: string, ancestor?: string) {
    const result = await git.inspect(path, base, line, ancestor);
    await gh.verifyRepository(path, result.repository);
    return result;
  }
  grants.setStartChecks({
    async resolve(project, target, workspace) {
      const unavailable = new ApiError(
        409,
        "task_pr_destination",
        "Cannot verify the GitHub destination and matching base commit. Check your branch and remote or use Ask first.",
      );
      if (target.kind === "existing" || project.vcs !== "git") throw unavailable;
      const lines = await host.use(ProjectsKey).vcsFor(project).lines?.list(project);
      const base = target.base ?? lines?.current;
      if (!base || !lines?.lines.includes(base)) throw unavailable;
      const path = workspace?.path ?? project.path;
      const line = workspace?.line;
      const remote = await inspect(path, base, line).catch(() => {
        throw unavailable;
      });
      if (
        remote.postedHead ||
        (line && (await gh.taskNumbers(path, remote.repository, line)).length)
      )
        throw unavailable;
      const local = await host.exec(
        "git",
        ["rev-parse", "--verify", "--end-of-options", `refs/heads/${base}`],
        { cwd: project.path, timeoutMs: 10000 },
      );
      if (
        local.code !== 0 ||
        parse(TaskPrDestination.properties.initialOid, local.stdout.trim(), "Git base commit") !==
          remote.baseOid
      )
        throw unavailable;
      return {
        repository: remote.repository,
        pushDestination: `github.com/${remote.repository}`,
        base,
        initialOid: remote.baseOid,
      };
    },
    publication(id) {
      const activity = store.all<TaskPrActivity>(
        `SELECT at, CASE WHEN state = 'withdrawn' AND reason IS NULL THEN 'user' WHEN decision IS NULL THEN 'server' ELSE planner_id END AS actor,
          state || coalesce(' · ' || decision, '') AS event,
          CASE WHEN state = 'withdrawn' AND reason IS NULL THEN 'Changed tips require fresh review' ELSE coalesce(reason, 'Awaiting Project Agent inspection') END AS reason,
          version AS reference
          FROM github_pr_proposals WHERE workspace_id = ?
        UNION ALL SELECT at, 'server', 'recovery · ' || phase, detail, coalesce(review, runId) FROM github_pr_recovery WHERE workspaceId = ?
        UNION ALL SELECT at, 'server', phase, detail, version FROM github_pr_task_sends
          WHERE workspace_id = ? AND phase != 'opened'
        UNION ALL SELECT e.at, e.actor, e.event, e.detail, coalesce(e.digest, e.head, e.approval_id)
          FROM github_pr_task_events e JOIN github_pr_task_sends s USING(approval_id) WHERE s.workspace_id = ?`,
        id,
        id,
        id,
        id,
      );
      const approval = approvals
        .current(grants.status(id)?.grant.runId ? "run-pr" : "workspace-pr")
        .find((a) => a.workspaceId === id && a.state !== "open");
      if (approval?.decidedAt !== undefined && !openedTask(host, id))
        activity.push({
          at: approval.decidedAt,
          actor: approval.state === "superseded" ? "server" : "user",
          event: approval.state,
          reason: approval.outcome ?? "",
          reference: approval.id,
        });
      return {
        activity: activity.sort((a, b) => a.at - b.at),
        reserved: reserved(id) || pending(id) || reviewing(id),
      };
    },
  });
  // Only this claim's evidence recheck may expect the formerly absent branch or PR.
  type Verification = {
    claim: TaskPrClaim;
    number: number | null;
    pushed: boolean;
    remote?: Awaited<ReturnType<typeof inspect>>;
  };
  const checking = new AsyncLocalStorage<Verification>();
  const resolve: TaskPrReader["resolve"] = async (
    { workspaceId, line, snapshot },
    baseAncestor,
  ) => {
    const { path } = workspaces.get(workspaceId);
    const { base, pushDestination, repository } = snapshot.destination;
    const expected = checking.getStore();
    const remote = await inspect(path, base, line, baseAncestor);
    if (
      remote.repository !== repository ||
      pushDestination !== `github.com/${repository}` ||
      (expected && expected.claim.workspaceId !== workspaceId) ||
      remote.postedHead !== (expected?.pushed ? expected.claim.headId : undefined)
    )
      throw busy();
    const prs = await gh.taskNumbers(path, repository, line);
    if (expected?.number ? prs.length !== 1 || prs[0]?.number !== expected.number : prs.length)
      throw busy();
    if (expected) expected.remote = remote;
    return {
      kind: "open",
      repository,
      pushDestination,
      line,
      base,
      baseAncestor,
      baseOid: remote.baseOid,
    };
  };

  const receive = (claim: TaskPrClaim) => {
    const { approvalId, workspaceId, repository, line, version, decision } = claim;
    if (
      occupied(workspaceId) ||
      spent(workspaceId) ||
      writers.has(target(repository, line)) ||
      reservedTarget(repository, line) ||
      [...writers.values()].some((w) => w.opaque && w.line === line)
    )
      return false;
    const result = store.run(
      `INSERT INTO github_pr_task_sends
      (approval_id,workspace_id,repository,line,version,decision,phase,at,detail)
      VALUES (?,?,?,?,?,?,'queued',?,?) ON CONFLICT DO NOTHING`,
      approvalId,
      workspaceId,
      repository,
      line,
      version,
      decision,
      host.now(),
      `Project Agent chose ${decision}. Checking the reviewed revision.`,
    );
    if (!result.changes) return false;
    host.jobs.start(JOB, { approvalId }, { key: approvalId });
    return true;
  };
  const proposals = registerTaskProposals(host, {
    ...options,
    opened: (id) => openedTask(host, id)?.approval_id,
    remote: (grant, ancestor) => {
      if (checking.getStore()) return resolve(grant, ancestor);
      if (openedTask(host, grant.workspaceId)) return followup.resolve(grant, ancestor);
      return (options.remote ?? resolve)(grant, ancestor);
    },
    receive: options.receive === false ? undefined : (options.receive ?? receive),
    busy: occupied,
    canRecover({ workspaceId, snapshot, line }) {
      const { repository } = snapshot.destination;
      return (
        !publishing(workspaceId) &&
        !spent(workspaceId) &&
        !sentTarget(repository, line) &&
        !writers.has(target(repository, line)) &&
        ![...writers.values()].some((w) => w.opaque && w.line === line) &&
        !store.get("SELECT 1 FROM github_pr_task_sends WHERE workspace_id = ?", workspaceId) &&
        !store.get(
          `SELECT 1 FROM github_pr_recovery WHERE workspaceId != ? AND repository = ? COLLATE NOCASE AND line = ? AND ${recovering}`,
          workspaceId,
          repository,
          line,
        )
      );
    },
    spent,
    invalidate(id) {
      store.run(
        `UPDATE github_pr_task_sends SET invalidated = ? WHERE approval_id = ? AND ${active} AND invalidated IS NULL`,
        host.now(),
        id,
      );
    },
  });

  const followup = taskFollowup(host, gh, {
    ...options,
    proposals,
    inspect,
    verifyMerge: (claim, number) =>
      checking.run({ claim, number, pushed: true }, () => proposals.verifyClaim(claim)),
  });

  function current(claim: TaskPrClaim, phase: Phase) {
    const send = load(claim.approvalId);
    if (
      send?.phase !== phase ||
      send.invalidated !== null ||
      send.version !== claim.version ||
      send.decision !== claim.decision ||
      send.workspace_id !== claim.workspaceId ||
      send.repository !== claim.repository ||
      send.line !== claim.line
    )
      throw busy();
    proposals.validate(claim);
    return send;
  }
  async function recheck(claim: TaskPrClaim, phase: "queued" | "pushed" | "created") {
    const { number } = current(claim, phase);
    const verification: Verification = { claim, number, pushed: phase !== "queued" };
    await checking.run(verification, () => proposals.verifyClaim(claim));
    if (!verification.remote) throw busy();
    return verification.remote;
  }

  function move(
    id: string,
    from: Phase,
    to: "pushing" | "pushed" | "creating" | "created",
    number?: number,
  ) {
    const stamp = {
      pushing: "push_at",
      pushed: "pushed_at",
      creating: "create_at",
      created: "created_at",
    }[to];
    if (
      !store.run(
        `UPDATE github_pr_task_sends SET phase = ?, ${stamp} = ?, number = ? WHERE approval_id = ? AND phase = ?`,
        to,
        host.now(),
        number ?? null,
        id,
        from,
      ).changes
    )
      throw busy();
  }
  function finish(
    send: Send,
    claim: TaskPrClaim | undefined,
    phase: "opened" | "manual" | "blocked",
    detail: string,
  ) {
    store.transaction(() => {
      const result = store.run(
        "UPDATE github_pr_task_sends SET phase = ?, at = ?, detail = ? WHERE approval_id = ? AND phase = ?",
        phase,
        host.now(),
        detail,
        send.approval_id,
        send.phase,
      );
      if (!result.changes) throw busy();
      if (claim) proposals.settle(claim, phase, detail);
      home.changed();
    });
  }

  async function stop(send: Send, claim?: TaskPrClaim) {
    if (send.phase === "queued") {
      finish(
        send,
        claim,
        "manual",
        "Task PR stopped before push. Check eligibility and the revision. Use the original Home approval or withdraw changed tips for fresh review.",
      );
      return;
    }
    const reason =
      send.phase === "pushing"
        ? "Push outcome unknown"
        : send.phase === "pushed"
          ? "Branch pushed; PR not sent"
          : "Branch pushed; PR outcome unverified";
    let observation = "Could not verify remote state.";
    if (claim) {
      try {
        const { path } = workspaces.get(send.workspace_id);
        const remote = await inspect(path, claim.base, claim.line, claim.baseOid);
        if (remote.repository === claim.repository) {
          const prs = await gh.taskNumbers(path, claim.repository, claim.line);
          observation = `${remote.postedHead === claim.headId ? "Reviewed tip visible" : "Reviewed tip not confirmed"}; ${prs.length ? "PR found" : "no PR found"}.`;
        }
      } catch {
        /* Never surface Git or gh diagnostics containing remote credentials. */
      }
    }
    finish(
      send,
      claim,
      "blocked",
      `${reason}. ${observation} Inspect ${send.repository}:${send.line} and its pull requests on GitHub. Resolve manually there; do not resend. Server publication locked.`,
    );
  }

  async function dispatch(id: string) {
    const send = load(id);
    if (!send || ["manual", "blocked", "opened"].includes(send.phase)) return;
    const claim = proposals.claim(id);
    if (!claim || send.phase === "pushing" || send.phase === "creating") return stop(send, claim);
    try {
      if (send.phase === "queued") {
        const remote = await recheck(claim, "queued");
        current(claim, "queued");
        store.transaction(() => {
          move(id, "queued", "pushing");
          git.holdUpdates(claim.repository, claim.line, true);
        });
        await remote.pushNew(claim.headId);
        move(id, "pushing", "pushed");
      }
      if (load(id)?.phase === "pushed") {
        await recheck(claim, "pushed");
        const workspace = workspaces.get(claim.workspaceId);
        current(claim, "pushed");
        move(id, "pushed", "creating");
        const created = await gh.create(workspace.path, { ...claim, draft: false });
        if (created.url !== url(claim.repository, created.number)) throw busy();
        move(id, "creating", "created", created.number);
      }
      const created = current(claim, "created");
      const { number } = created;
      if (!number) throw busy();
      const workspace = workspaces.get(claim.workspaceId);
      const { pr, body, baseOid } = await gh.taskView(workspace.path, claim.repository, number);
      if (
        pr.number !== number ||
        pr.url !== url(claim.repository, number) ||
        pr.draft ||
        pr.state !== "open" ||
        pr.line !== claim.line ||
        pr.base !== claim.base ||
        pr.title !== claim.title ||
        body !== claim.body ||
        pr.headId !== claim.headId ||
        baseOid !== claim.baseOid
      )
        throw busy();
      await recheck(claim, "created");
      store.transaction(() => {
        current(claim, "created");
        options.adopt(workspace, pr);
        finish(
          created,
          claim,
          "opened",
          `Task PR #${number} opened: ${pr.url}. ${claim.decision === "open-and-merge" ? "Conditional merge pending for the reviewed tip only." : "Open only."} No automatic updates.`,
        );
        followup.adopted(claim, pr);
      });
    } catch {
      const latest = load(id);
      if (latest && !["manual", "blocked", "opened"].includes(latest.phase))
        await stop(latest, claim);
    }
  }
  host.jobs.define<{ approvalId: string }, never>(JOB, [
    {
      name: "publish",
      async run({ subject }) {
        await dispatch(subject.approvalId);
        return { next: null };
      },
    },
  ]);
  function cancelled(send: Send) {
    if (!["manual", "opened", "blocked"].includes(send.phase)) {
      finish(
        send,
        proposals.claim(send.approval_id),
        send.phase === "queued" ? "manual" : "blocked",
        send.phase === "queued"
          ? "Publication cancelled before push. Use the Home approval."
          : "Publication cancelled after dispatch. Inspect the branch and PR on GitHub. Do not resend.",
      );
    }
  }
  host.onStarted(() => {
    // The runner records cancellation before notifying the owner.
    for (const send of store.all<Send>(`SELECT * FROM github_pr_task_sends WHERE ${active}`)) {
      if (
        !host.jobs.list({
          kind: JOB,
          key: send.approval_id,
          states: ["running", "waiting", "interrupted"],
        }).length
      )
        cancelled(send);
    }
  });
  host.jobs.onChange((job) => {
    if (job.kind !== JOB || !job.key) return;
    const send = load(job.key);
    if (!send) return;
    if (job.state === "cancelled") cancelled(send);
    if (job.state === "done" && send.phase === "opened")
      void options.publish(send.workspace_id).catch(() => home.changed());
  });
  home.register("task-pr", () =>
    store
      .all<Send>(
        `SELECT * FROM github_pr_task_sends WHERE rowid IN (SELECT max(rowid) FROM github_pr_task_sends GROUP BY workspace_id)`,
      )
      .filter((s) => {
        if (s.phase === "manual") return pending(s.workspace_id);
        if (s.phase !== "opened" || s.operation || s.number === null) return true;
        const pr = options.tracked(s.workspace_id);
        return pr?.watch_state !== "done" || pr.url !== url(s.repository, s.number);
      })
      .map(
        (s): HomeNotice => ({
          id: s.approval_id,
          at: s.at,
          title: `Task PR: ${s.phase} · ${s.repository}:${s.line}`,
          detail: s.detail,
          href: `#/workspaces/${s.workspace_id}`,
        }),
      ),
  );
  workspaces.beforeDeleteWorkspace(async ({ id }) => {
    store.transaction(() => {
      // Remember only the duplicate-send guard, not the deleted task, workspace or destination.
      const uncertain = store.get<Send>(
        "SELECT * FROM github_pr_task_sends WHERE workspace_id = ? AND (phase NOT IN ('opened','manual','queued') OR operation IS NOT NULL)",
        id,
      );
      if (uncertain)
        store.run(
          "INSERT OR IGNORE INTO github_pr_unresolved VALUES (?, ?)",
          hash(uncertain.line),
          target(uncertain.repository, uncertain.line),
        );
      const opened = openedTask(host, id);
      if (opened && !uncertain) git.holdUpdates(opened.repository, opened.line, false);
      store.run(
        "DELETE FROM github_pr_task_events WHERE approval_id IN (SELECT approval_id FROM github_pr_task_sends WHERE workspace_id = ?)",
        id,
      );
      store.run("DELETE FROM github_pr_manual_sends WHERE workspace_id = ?", id);
      store.run("DELETE FROM github_pr_task_sends WHERE workspace_id = ?", id);
    });
  });
  return {
    ...followup,
    hasGrant: (id: string) => !!grants.status(id),
    delegated: (id: string) => !!openedTask(host, id),
    prepare: proposals.prepare,
    reviewForApproval: proposals.reviewForApproval,
    exclusive,
    occupied,
    pending,
    writingTo,
    blocksDiscovery,
  };
}
