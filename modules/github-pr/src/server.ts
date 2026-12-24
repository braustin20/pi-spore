import { existsSync } from "node:fs";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ApprovalsKey, HomeItemsKey } from "@pi-spore/mod-attention/server";
import { BridgeKey, type DeclinedPr } from "@pi-spore/mod-bridge/server";
import { CardsKey } from "@pi-spore/mod-kanban/server";
import { PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { ProjectsKey, type VcsProvider } from "@pi-spore/mod-projects/server";
import { RunsKey } from "@pi-spore/mod-runs/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import {
  ApiError,
  type BridgeCaller,
  type ServerModule,
  type StepOutcome,
} from "@pi-spore/module-api";
import {
  type AgentStatus,
  type Approval,
  type HomeNotice,
  MergeRequest,
  type OpenWorkspacePrRequest,
  type PrCheckState,
  type PrEvent,
  type PrStatus,
  type PrTry,
  type PrWatchState,
  PublishRequest,
  type PullRequest,
  PushRequest,
  parseJsonBody,
  WatchRequest,
  type Workspace,
  WorkspacePrSubject,
} from "@pi-spore/shared";
import { type PullRequests, PullRequestsKey } from "./contract.js";
import { type BotComment, Gh, type GhCommand, jobIdOf, type PrView, tail } from "./gh.js";
import { type Delegated, migration, publications } from "./publication.js";

export * from "./contract.js";
export type { GhCommand } from "./gh.js";

/** Topic of a workspace's PR status: `github-pr:<workspace id>`. */
export const PR_TOPIC = "github-pr:";

const MIGRATIONS = [
  `CREATE TABLE github_pr_prs (
    workspace_id TEXT PRIMARY KEY,
    number INTEGER NOT NULL,
    url TEXT NOT NULL,
    view TEXT NOT NULL,
    watch_state TEXT NOT NULL,
    tries INTEGER NOT NULL,
    handled_head TEXT,
    clean_head TEXT,
    message TEXT,
    polled_at INTEGER,
    next_poll_at INTEGER,
    interval_ms INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE github_pr_sent (
    workspace_id TEXT NOT NULL,
    item TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item)
  )`,
  `CREATE TABLE github_pr_tries (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    head_id TEXT NOT NULL,
    summary TEXT NOT NULL
  )`,
  "CREATE INDEX github_pr_tries_by_workspace ON github_pr_tries (workspace_id, at)",
  // The open `workspace-pr` approval of a workspace, so a chat cannot ask twice.
  `CREATE TABLE github_pr_asks (
    workspace_id TEXT PRIMARY KEY,
    approval_id TEXT NOT NULL
  )`,
  // The user's choice on the approval, and the head whose conflicts went to the chat.
  "ALTER TABLE github_pr_prs ADD COLUMN merge_when_ready INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE github_pr_prs ADD COLUMN conflict_head TEXT",
  // Why the workspace did not archive after its PR merged, for Home. Null when there is nothing to tell.
  "ALTER TABLE github_pr_prs ADD COLUMN archive_message TEXT",
  "ALTER TABLE github_pr_prs ADD COLUMN published_base TEXT",
  "ALTER TABLE github_pr_prs ADD COLUMN merge_oid TEXT",
  `ALTER TABLE github_pr_asks ADD COLUMN agent_id TEXT;
   ALTER TABLE github_pr_asks ADD COLUMN line TEXT;
   ALTER TABLE github_pr_asks ADD COLUMN head_id TEXT;`,
  `CREATE TABLE github_pr_declines (
    workspace_id TEXT PRIMARY KEY,
    approval_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    declined_at INTEGER NOT NULL,
    base TEXT NOT NULL,
    line TEXT,
    head_id TEXT
  )`,
  `ALTER TABLE github_pr_asks ADD COLUMN refines TEXT;
   UPDATE github_pr_asks SET refines = (SELECT approval_id FROM github_pr_declines
     WHERE workspace_id = github_pr_asks.workspace_id);`,
  migration,
  "ALTER TABLE github_pr_publications ADD COLUMN submittedAt INTEGER NOT NULL DEFAULT 0",
  `ALTER TABLE github_pr_publications ADD COLUMN agentId TEXT;
   ALTER TABLE github_pr_publications ADD COLUMN mergeSubmittedAt INTEGER;
   ALTER TABLE github_pr_publications ADD COLUMN mergeOid TEXT;`,
  `CREATE TABLE github_pr_calls (
    callKey TEXT PRIMARY KEY, request TEXT NOT NULL, intent TEXT, number INTEGER
  )`,
  `ALTER TABLE github_pr_holds ADD COLUMN evidence TEXT;
   ALTER TABLE github_pr_calls ADD COLUMN rejected INTEGER NOT NULL DEFAULT 0;`,
];

interface PrRow {
  workspace_id: string;
  number: number;
  url: string;
  published_base: string | null;
  merge_oid: string | null;
  /** The PullRequest as last seen, as JSON this module wrote. */
  view: string;
  watch_state: PrWatchState;
  tries: number;
  /** The head commit whose failed checks went to the worker already. */
  handled_head: string | null;
  /** The last head commit that passed with nothing to send; it ends a run of tries. */
  clean_head: string | null;
  message: string | null;
  /** 1 when the user chose "Open and merge when checks pass" for this PR. */
  merge_when_ready: number;
  /** The head commit whose conflicts went to the worker already. */
  conflict_head: string | null;
  /** Why the merged PR's workspace is not archived yet, shown on Home. Null when it is archived or not merged. */
  archive_message: string | null;
  polled_at: number | null;
  next_poll_at: number | null;
  interval_ms: number;
  created_at: number;
}

/** The job kind of a PR watch: key and subject are the workspace id. */
const WATCH_JOB = "github-pr.watch";
/** The job kind that looks for PRs opened outside pi-spore: one job, key `all`, for every active workspace. */
const DISCOVER_JOB = "github-pr.discover";
/** The job kind that archives a workspace once its PR merges: key and subject are the workspace id. */
const AUTO_ARCHIVE_JOB = "github-pr.auto-archive";
const NOT_ENDED = ["running", "waiting", "interrupted"] as const;
const LOG_MESSAGE_CHARS = 200;
/** The approval kind a chat files to ask the user to open its workspace's PR. */
const WORKSPACE_PR = "workspace-pr";
/** How many uncommitted files the `open_pr` refusal reads, and how many it names. */
const UNCOMMITTED_LIMIT = 1000;
const LISTED_FILES = 20;

export interface GithubPrModuleOptions {
  gh?: GhCommand;
  /** Automatic tries in a row before the watch waits for the user. */
  maxTries?: number;
  /** Poll interval after a change, doubling up to `maxIntervalMs` while nothing changes. */
  minIntervalMs?: number;
  maxIntervalMs?: number;
  /** Time between looks for PRs opened outside pi-spore, at all active workspaces. */
  discoverIntervalMs?: number;
}

/** The first reason Merge is off, or undefined when the PR can merge. */
function mergeBlocked(workspace: Workspace, pr: PullRequest): string | undefined {
  const names = (state: PrCheckState[]) =>
    pr.checks
      .filter((check) => state.includes(check.state))
      .map((check) => check.name)
      .join(", ");
  if (workspace.state !== "active") return `The workspace is ${workspace.state}`;
  if (pr.state !== "open") return `PR #${pr.number} is ${pr.state}`;
  if (pr.draft) return `PR #${pr.number} is a draft`;
  if (pr.mergeable === "conflicting") return `PR #${pr.number} has conflicts with ${pr.base}`;
  if (pr.mergeable === "unknown") return `GitHub is still checking PR #${pr.number} for conflicts`;
  const failed = names(["fail", "cancelled"]);
  if (failed) return `Checks did not pass: ${failed}`;
  const pending = names(["pending"]);
  if (pending) return `Checks are still running: ${pending}`;
  if (pr.review === "review_required") return `PR #${pr.number} needs a review`;
  if (pr.review === "changes_requested") return `PR #${pr.number} has changes requested`;
  return undefined;
}

/** A short, single-line form of a check list, to see whether anything changed between polls. */
const checksKey = (pr: PullRequest) =>
  pr.checks.map((check) => `${check.name}=${check.state}`).join(",");

const LOG_LINES = 80;
const LOG_CHARS = 8 * 1024;
const MAX_LOGS = 5;

/** Defaults: 3 tries, polls every 30 s after a change and up to every 5 min, looks for new PRs every 5 min. */
export function createGithubPrModule(options: GithubPrModuleOptions = {}): ServerModule {
  const maxTries = options.maxTries ?? 3;
  const minInterval = options.minIntervalMs ?? 30_000;
  const maxInterval = options.maxIntervalMs ?? 5 * 60_000;
  const discoverInterval = options.discoverIntervalMs ?? 5 * 60_000;
  return {
    id: "github-pr",
    requires: [
      "projects",
      "workspaces",
      "agents",
      "attention",
      "kanban",
      "runs",
      "bridge",
      "pipelines",
    ],
    core: false,
    setup(host) {
      host.store.migrate("github-pr", MIGRATIONS);
      const projects = host.use(ProjectsKey);
      const pipelines = host.use(PipelinesKey);
      const workspaces = host.use(WorkspacesKey);
      const agents = host.use(AgentsKey);
      const cards = host.use(CardsKey);
      const homeItems = host.use(HomeItemsKey);
      const approvals = host.use(ApprovalsKey);
      const gh = new Gh(host.exec, options.gh ?? { command: "gh", args: [] });

      const load = (workspaceId: string) =>
        host.store.get<PrRow>("SELECT * FROM github_pr_prs WHERE workspace_id = ?", workspaceId);
      /** The view is JSON this module wrote; anything else is a broken database. */
      const viewOf = (row: PrRow): PullRequest => {
        try {
          return JSON.parse(row.view) as PullRequest;
        } catch {
          throw new Error(`github_pr_prs has a broken view for workspace ${row.workspace_id}`);
        }
      };

      const listeners: ((workspaceId: string) => void)[] = [];
      /** Writes the changed fields over the stored row. One fixed statement keeps column names out of the SQL text. */
      const update = (workspaceId: string, fields: Partial<Omit<PrRow, "workspace_id">>) => {
        const row = load(workspaceId);
        if (!row) return;
        const next = { ...row, ...fields };
        host.store.run(
          `UPDATE github_pr_prs SET view = ?, watch_state = ?, tries = ?, handled_head = ?, clean_head = ?,
             message = ?, polled_at = ?, next_poll_at = ?, interval_ms = ?, merge_when_ready = ?, conflict_head = ?,
             archive_message = ?, merge_oid = COALESCE(merge_oid, ?)
           WHERE workspace_id = ?`,
          next.view,
          next.watch_state,
          next.tries,
          next.handled_head,
          next.clean_head,
          next.message,
          next.polled_at,
          next.next_poll_at,
          next.interval_ms,
          next.merge_when_ready,
          next.conflict_head,
          next.archive_message,
          next.merge_oid,
          workspaceId,
        );
        if (
          row.view !== next.view ||
          row.watch_state !== next.watch_state ||
          row.merge_oid !== next.merge_oid
        )
          for (const listener of listeners) listener(workspaceId);
        homeItems.changed();
      };

      // A watch that gave up waits for the user; a merged PR that could not archive waits for a hand.
      // The PR tab explains the first, and Home's item says why the second is not done.
      homeItems.register("github-pr", () =>
        host.store
          .all<PrRow>(
            "SELECT * FROM github_pr_prs WHERE watch_state = 'waiting' OR archive_message IS NOT NULL",
          )
          .flatMap((row) => {
            const workspace = workspaces.list().find((entry) => entry.id === row.workspace_id);
            const at = row.polled_at ?? row.created_at;
            const href = `#/workspaces/${row.workspace_id}`;
            const items: HomeNotice[] = [];
            if (row.watch_state === "waiting" && workspace?.state === "active")
              items.push({
                id: row.workspace_id,
                at,
                title: `PR #${row.number} waits for you: ${workspace.name}`,
                ...(row.message ? { detail: row.message } : {}),
                href,
              });
            if (row.archive_message !== null && workspace && workspace.state !== "archived")
              items.push({
                id: `archive:${row.workspace_id}`,
                at,
                title: `PR #${row.number} merged; archive ${workspace.name} by hand`,
                detail: row.archive_message,
                href,
              });
            return items;
          }),
      );

      const activeWorker = (workspaceId: string) =>
        agents
          .attention()
          .map((entry) => entry.agent)
          .find(
            (agent) => agent.workspaceId === workspaceId && agent.kind === "worker" && agent.active,
          );

      const providerOf = async (workspace: Workspace) =>
        projects.vcsFor(await projects.get(workspace.projectId));

      /** The branch a PR targets: the workspace's own base, else the project's default. */
      const baseOf = async (workspace: Workspace): Promise<string | undefined> =>
        workspace.base ??
        (await (
          await providerOf(workspace)
        ).changes?.defaultBase(await projects.get(workspace.projectId)));

      /**
       * The worktree's head and its uncommitted count, for the PR tab. The auto-archive job removes the worktree
       * once a PR merges, and a removal empties the folder before the folder is gone, so git stops working there
       * first. A read that fails on a workspace being archived, or on a folder that has gone, saw the archive and
       * not a git problem. Any other failure stands.
       */
      const readWorktree = async (
        changes: NonNullable<VcsProvider["changes"]>,
        workspace: Workspace,
      ): Promise<{ headId: string | undefined; uncommitted: number }> => {
        const path = workspace.path;
        try {
          return {
            headId: await changes.head({ path }),
            uncommitted: (await changes.files({ path }, { kind: "uncommitted" }, 1000)).files
              .length,
          };
        } catch (error) {
          if (workspaces.archiving().has(workspace.id) || !existsSync(path))
            return { headId: undefined, uncommitted: 0 };
          throw error;
        }
      };

      const status = async (workspaceId: string): Promise<PrStatus> => {
        const workspace = workspaces.get(workspaceId);
        const project = await projects.get(workspace.projectId);
        const provider = projects.vcsFor(project);
        const card = cards.forWorkspace(workspace.id)[0];
        const reason = !provider.publish
          ? `${project.vcs} projects cannot be published`
          : !workspace.line
            ? "The workspace works in the main checkout, not on its own branch"
            : undefined;
        const row = load(workspace.id);
        const base = await baseOf(workspace);
        const folder = existsSync(workspace.path);
        const local =
          provider.changes && folder
            ? await readWorktree(provider.changes, workspace)
            : { headId: undefined, uncommitted: 0 };
        const tries = host.store
          .all<{ at: number; head_id: string; summary: string }>(
            "SELECT at, head_id, summary FROM github_pr_tries WHERE workspace_id = ? ORDER BY at DESC, id DESC LIMIT 10",
            workspace.id,
          )
          .map((entry): PrTry => ({ at: entry.at, headId: entry.head_id, summary: entry.summary }));
        const pr = row ? viewOf(row) : undefined;
        const supervised = pr && publication.bound(workspace.id);
        const blocked = supervised
          ? "This PR uses supervised merging"
          : pr
            ? mergeBlocked(workspace, pr)
            : undefined;
        return {
          workspaceId: workspace.id,
          publishable: reason === undefined,
          ...(reason ? { reason } : {}),
          defaults: {
            title: workspace.name,
            body: card?.body ?? "",
            ...(base ? { base: base.replace(/^origin\//, "") } : {}),
          },
          ...(pr ? { pr } : {}),
          ...(blocked ? { mergeBlocked: blocked } : {}),
          ...(supervised && { supervised }),
          mergeWhenReady: row?.merge_when_ready === 1,
          watch: {
            state: row?.watch_state ?? "off",
            tries: row?.tries ?? 0,
            maxTries,
            ...(row?.polled_at ? { polledAt: row.polled_at } : {}),
            ...(row?.next_poll_at ? { nextPollAt: row.next_poll_at } : {}),
            ...(row?.message ? { message: row.message } : {}),
          },
          tries,
          local: {
            ...(local.headId ? { headId: local.headId } : {}),
            uncommitted: local.uncommitted,
          },
        };
      };

      const publishStatus = async (workspaceId: string) => {
        const event: PrEvent = { type: "status", status: await status(workspaceId) };
        host.events.publish(`${PR_TOPIC}${workspaceId}`, event);
      };

      /** Cancels the jobs of one kind and key that have not ended, so an older one cannot act later. */
      const cancelJobs = (kind: string, workspaceId: string) => {
        for (const job of host.jobs.list({ kind, key: workspaceId, states: NOT_ENDED })) {
          host.jobs.cancel(job.id);
        }
      };

      const cancelWatchJobs = (workspaceId: string) => cancelJobs(WATCH_JOB, workspaceId);

      /** Starts the one watch job of the workspace, `after` ms from now, in place of any older one. */
      const startWatch = (workspaceId: string, after: number) => {
        cancelWatchJobs(workspaceId);
        update(workspaceId, {
          next_poll_at: after > 0 ? host.now() + after : null,
          interval_ms: minInterval,
        });
        host.jobs.start(WATCH_JOB, { workspaceId }, { key: workspaceId, after });
      };

      /** Moves the workspace's card when the PR opens or merges. */
      const stateChanged = (
        workspaceId: string,
        before: PullRequest | undefined,
        after: PullRequest,
      ) => {
        if (before?.state === after.state) return;
        if (after.state === "open")
          cards.workChanged(workspaceId, "review", `PR #${after.number} opened`);
        if (after.state === "merged") {
          // A PR found already merged was never seen open; the card's history still shows both steps. A Done card
          // never goes back to Review.
          if (!before && cards.forWorkspace(workspaceId).every((card) => card.column !== "done"))
            cards.workChanged(workspaceId, "review", `PR #${after.number} opened`);
          cards.workChanged(workspaceId, "done", `PR #${after.number} merged`);
          // Inside a watch poll's commit, so the job starts with the poll's writes.
          host.jobs.start(AUTO_ARCHIVE_JOB, { workspaceId }, { key: workspaceId, after: 0 });
        }
      };

      /** The message for the worker: failed checks with their log tails, then new bot comments. */
      const feedback = async (
        cwd: string,
        pr: PullRequest,
        failed: PullRequest["checks"],
        comments: readonly BotComment[],
        conflicts: boolean,
        attempt: number,
      ): Promise<string> => {
        const parts = [
          `Pull request #${pr.number} (${pr.url}) needs work. This is automatic try ${attempt} of ${maxTries}.`,
        ];
        if (failed.length > 0) {
          const checks: string[] = [];
          for (const [index, check] of failed.entries()) {
            const name = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
            let entry = `- ${name}${check.url ? `: ${check.url}` : ""}`;
            const job = index < MAX_LOGS ? jobIdOf(check.url) : undefined;
            if (job) {
              const { log, error } = await gh.failedLog(cwd, job);
              entry += log
                ? `\n  Log tail:\n\`\`\`\`\n${tail(log, LOG_LINES, LOG_CHARS)}\n\`\`\`\``
                : `\n  (The log could not be read: ${error})`;
            }
            checks.push(entry);
          }
          parts.push(`Failed checks on commit ${pr.headId.slice(0, 12)}:\n${checks.join("\n")}`);
        }
        if (comments.length > 0) {
          const lines = comments.map((comment) => {
            const where = comment.path
              ? ` on \`${comment.path}\`${comment.line ? ` line ${comment.line}` : ""}`
              : "";
            const body = comment.body
              .split("\n")
              .map((line) => `  > ${line}`)
              .join("\n");
            return `- ${comment.author}${where} (${comment.url}):\n${body}`;
          });
          parts.push(`New review comments from bots:\n${lines.join("\n")}`);
        }
        if (conflicts) {
          parts.push(
            `PR #${pr.number} has conflicts with ${pr.base}. Merge ${pr.base} into this branch, fix the conflicts, run check and test, and push. Do not force push.`,
          );
        }
        parts.push(
          "Fix what needs fixing, commit, and push the branch again. Do not force-push. Do not merge or close the pull request.",
        );
        return parts.join("\n\n");
      };

      /**
       * Looks at the PR, decides whether the worker gets failures, and returns the store writes as `commit`, with the
       * next poll. Only this job sends feedback, so a refresh cannot race it into a second send.
       */
      const watchStep = async (workspaceId: string): Promise<StepOutcome<never>> => {
        const row = load(workspaceId);
        if (
          !row ||
          row.watch_state === "off" ||
          row.watch_state === "done" ||
          publication.bound(workspaceId)
        )
          return { next: null };
        const workspace = workspaces.get(workspaceId);
        // The watch also ends if the folder is gone; the job is cancelled when the workspace is parked or archived.
        if (workspace.state !== "active" || !existsSync(workspace.path)) return { next: null };
        const before = viewOf(row);
        const now = host.now();
        let view: PrView | undefined;
        try {
          view = await gh.view(workspace.path, String(row.number));
        } catch (error) {
          const interval = Math.min(row.interval_ms * 2, maxInterval);
          return {
            next: "poll",
            after: interval,
            commit: () =>
              update(workspaceId, {
                message: (error as Error).message,
                polled_at: now,
                next_poll_at: now + interval,
                interval_ms: interval,
              }),
          };
        }
        if (!view) throw new ApiError(404, "pr_not_found", `PR #${row.number} is gone`);
        if (publication.bound(workspaceId)) return { next: null };
        let { pr: found, mergeOid } = view;
        // The user chose, on this PR's approval, that the watch merges it. The read took time, so look
        // again at the row and the workspace: the user may have turned the choice or the watch off, or parked the
        // workspace, and a merge cannot be taken back.
        const live = load(workspaceId);
        const mergeOn =
          live?.merge_when_ready === 1 && live.watch_state !== "off" && live.watch_state !== "done";
        // The Merge button's readiness check and gh command, with the head just read: a newer push makes GitHub refuse.
        if (
          mergeOn &&
          found.state === "open" &&
          !mergeBlocked(workspaces.get(workspaceId), found)
        ) {
          try {
            await gh.merge(workspace.path, found.number, found.headId);
            host.log.info("PR merged when checks passed", {
              workspace: workspaceId,
              number: found.number,
            });
            const merged = await gh.view(workspace.path, String(found.number));
            if (!merged) throw new ApiError(404, "pr_not_found", `PR #${found.number} is gone`);
            ({ pr: found, mergeOid } = merged);
          } catch (error) {
            // A refusal that lasts (a repo rule pi-spore cannot see) backs off as a failed read does.
            const interval = Math.min(row.interval_ms * 2, maxInterval);
            return {
              next: "poll",
              after: interval,
              commit: () =>
                update(workspaceId, {
                  message: (error as Error).message,
                  polled_at: now,
                  next_poll_at: now + interval,
                  interval_ms: interval,
                }),
            };
          }
        }
        const fields: Partial<PrRow> = {
          view: JSON.stringify(found),
          merge_oid: mergeOid,
          polled_at: now,
          message: row.watch_state === "waiting" ? row.message : null,
        };
        if (found.state !== "open") {
          return {
            next: null,
            commit: () => {
              stateChanged(workspaceId, before, found);
              // The consent was for this PR while it was open; a reopened PR needs a new one.
              update(workspaceId, {
                ...fields,
                watch_state: "done",
                next_poll_at: null,
                merge_when_ready: 0,
              });
            },
          };
        }

        const changed =
          before.headId !== found.headId ||
          checksKey(before) !== checksKey(found) ||
          before.mergeable !== found.mergeable;
        let send:
          | { workerId: string; message: string; comments: BotComment[]; summary: string }
          | undefined;
        const pending = found.checks.some((check) => check.state === "pending");
        // A conflict does not wait for pending checks; failures and bot comments do.
        const freshConflict =
          mergeOn && found.mergeable === "conflicting" && row.conflict_head !== found.headId;
        const failed = pending ? [] : found.checks.filter((check) => check.state === "fail");
        const freshFailures = failed.length > 0 && row.handled_head !== found.headId;
        let comments: BotComment[] = [];
        if (!pending) {
          const sent = new Set(
            host.store
              .all<{ item: string }>(
                "SELECT item FROM github_pr_sent WHERE workspace_id = ?",
                workspaceId,
              )
              .map((entry) => entry.item),
          );
          comments = (await gh.botComments(workspace.path, found.number)).filter(
            (comment) => !sent.has(comment.key),
          );
        }
        if (freshFailures || comments.length > 0 || freshConflict) {
          if (row.watch_state === "watching") {
            const worker = activeWorker(workspaceId);
            if (row.tries >= maxTries) {
              fields.watch_state = "waiting";
              if (mergeOn) {
                fields.merge_when_ready = 0;
                const reason = mergeBlocked(workspace, found);
                fields.message = `Stopped after ${maxTries} automatic tries in a row. PR #${found.number} will not merge on its own${reason ? `: ${reason}` : ""}. Waiting for you.`;
              } else {
                fields.message = `Stopped after ${maxTries} automatic tries in a row. Waiting for you.`;
              }
            } else if (!worker) {
              fields.watch_state = "waiting";
              fields.message =
                "The workspace has no worker chat to send failures to. Waiting for you.";
            } else {
              const message = await feedback(
                workspace.path,
                found,
                freshFailures ? failed : [],
                comments,
                freshConflict,
                row.tries + 1,
              );
              const summary = [
                freshFailures
                  ? `${failed.length} failed check${failed.length === 1 ? "" : "s"}`
                  : "",
                comments.length
                  ? `${comments.length} bot comment${comments.length === 1 ? "" : "s"}`
                  : "",
                freshConflict ? `conflicts with ${found.base}` : "",
              ]
                .filter(Boolean)
                .join(" and ");
              send = { workerId: worker.id, message, comments, summary };
              fields.tries = row.tries + 1;
              if (freshFailures) fields.handled_head = found.headId;
              if (freshConflict) fields.conflict_head = found.headId;
            }
          }
        } else if (
          !pending &&
          failed.length === 0 &&
          found.mergeable !== "conflicting" &&
          row.clean_head !== found.headId
        ) {
          // A head with every check passed and nothing to send ends the run of tries.
          fields.tries = 0;
          fields.clean_head = found.headId;
          fields.watch_state = "watching";
          fields.message = null;
        }
        const interval = changed ? minInterval : Math.min(row.interval_ms * 2, maxInterval);
        return {
          next: "poll",
          after: interval,
          commit: () => {
            stateChanged(workspaceId, before, found);
            // The delivery, the sent marks, the try, and the row commit together with the next poll time.
            if (send) {
              agents.deliver(send.workerId, send.message);
              for (const comment of send.comments) {
                host.store.run(
                  "INSERT OR IGNORE INTO github_pr_sent (workspace_id, item) VALUES (?, ?)",
                  workspaceId,
                  comment.key,
                );
              }
              host.store.run(
                "INSERT INTO github_pr_tries (id, workspace_id, at, head_id, summary) VALUES (?, ?, ?, ?, ?)",
                host.newId(),
                workspaceId,
                now,
                found.headId,
                `Sent ${send.summary} to the worker (try ${fields.tries} of ${maxTries})`,
              );
            }
            update(workspaceId, { ...fields, next_poll_at: now + interval, interval_ms: interval });
          },
        };
      };

      /** A watch that fails outside gh's view ends with the reason on the row, as a failed poll always did. */
      const runWatchStep = async (workspaceId: string): Promise<StepOutcome<never>> => {
        try {
          return await watchStep(workspaceId);
        } catch (error) {
          host.log.error("PR poll failed", { workspace: workspaceId, error: String(error) });
          return {
            next: null,
            commit: () => update(workspaceId, { message: (error as Error).message }),
          };
        }
      };

      /** Why work in the workspace stops an archive, or undefined when nothing does. */
      const workRunning = (workspaceId: string): string | undefined => {
        if (
          agents
            .inWorkspace(workspaceId)
            .some(
              (agent) =>
                agent.status === "busy" ||
                agent.status === "starting" ||
                agent.status === "waiting" ||
                (agent.helpersRunning ?? 0) > 0,
            )
        )
          return "A chat is still working in the workspace";
        return agents.workspacesWorkingFor().get(workspaceId);
      };

      /**
       * Archives the workspace of a merged PR, or leaves a Home item that says why it did not. It never forces, so
       * uncommitted work stops it, and it looks for a working chat before it asks for the archive at all.
       */
      const autoArchiveStep = async (workspaceId: string): Promise<StepOutcome<never>> => {
        const workspace = workspaces.list().find((entry) => entry.id === workspaceId);
        const row = load(workspaceId);
        if (
          workspace === undefined ||
          (workspace.state !== "active" && workspace.state !== "parked") ||
          !(await workspaces.archiveOnMerge(workspaceId)) ||
          row === undefined ||
          viewOf(row).state !== "merged"
        )
          return { next: null };
        const blocked = workRunning(workspaceId);
        if (blocked !== undefined)
          return { next: null, commit: () => update(workspaceId, { archive_message: blocked }) };
        try {
          await workspaces.archive(workspaceId, { force: false });
        } catch (error) {
          const message = (error as Error).message;
          return { next: null, commit: () => update(workspaceId, { archive_message: message }) };
        }
        host.log.info("Workspace archived after its PR merged", {
          workspace: workspaceId,
          number: row.number,
        });
        return { next: null, commit: () => update(workspaceId, { archive_message: null }) };
      };

      /**
       * Reads the PR and stores the view, and moves the card. It never sends feedback: only the watch job does.
       * Used by a refresh and a push.
       */
      const refreshView = async (workspace: Workspace, row: PrRow): Promise<void> => {
        const owned = publication.publicationStatus(workspace.id);
        if (owned && (!owned.published || owned.mergeOid)) return;
        try {
          const view = await gh.view(workspace.path, owned ? row.url : String(row.number));
          if (!view) throw new ApiError(404, "pr_not_found", `PR #${row.number} is gone`);
          const { pr, mergeOid } = view;
          if (owned) {
            const now = publication.publicationStatus(workspace.id);
            if (now?.mergeOid || !now?.published || now.head !== owned.head) return;
            if (
              pr.url !== row.url ||
              pr.number !== row.number ||
              pr.base !== row.published_base ||
              pr.line !== workspace.line ||
              pr.headId !== owned.head
            )
              throw staleProposal();
            if (pr.state === "merged") {
              const result = await publication.reconcileMerge(workspace.id);
              if (result.state !== "merged") throw staleProposal();
              await publishStatus(workspace.id);
              return;
            }
          }
          stateChanged(workspace.id, viewOf(row), pr);
          update(workspace.id, {
            view: JSON.stringify(pr),
            merge_oid: mergeOid,
            polled_at: host.now(),
            message: row.watch_state === "waiting" ? row.message : null,
            ...(pr.state !== "open"
              ? { watch_state: "done", next_poll_at: null, merge_when_ready: 0 }
              : {}),
          });
          if (pr.state !== "open") cancelWatchJobs(workspace.id);
        } catch (error) {
          update(workspace.id, {
            message: owned ? "Cannot verify the published PR" : (error as Error).message,
            polled_at: host.now(),
          });
        }
        await publishStatus(workspace.id);
      };

      /** Stores a PR pi-spore has not seen yet for this workspace. */
      const adopt = (
        workspace: Workspace,
        { pr, mergeOid }: PrView,
        publication?: { base: string; mergeWhenReady: boolean; delegated?: true },
      ) => {
        const watch = publication && !publication.delegated && pr.state === "open";
        host.store.transaction(() => {
          host.store.run(
            `INSERT INTO github_pr_prs (workspace_id, number, url, view, watch_state, tries, interval_ms, created_at,
               merge_when_ready, published_base, merge_oid)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
            workspace.id,
            pr.number,
            pr.url,
            JSON.stringify(pr),
            pr.state !== "open" ? "done" : watch ? "watching" : "off",
            minInterval,
            host.now(),
            publication?.mergeWhenReady ? 1 : 0,
            publication?.base ?? null,
            mergeOid,
          );
          host.store.run("DELETE FROM github_pr_declines WHERE workspace_id = ?", workspace.id);
        });
        for (const listener of listeners) listener(workspace.id);
        stateChanged(workspace.id, undefined, pr);
        if (watch) startWatch(workspace.id, minInterval);
      };

      /** Stores the PR of the workspace's branch if there is one and pi-spore has none stored yet. */
      const adoptByBranch = async (workspace: Workspace, line: string): Promise<void> => {
        if (publication.bound(workspace.id)) return;
        const found = await gh.view(workspace.path, line);
        // A second look may have stored the PR while gh answered.
        if (!found || load(workspace.id) || publication.bound(workspace.id)) return;
        adopt(workspace, found);
        await publishStatus(workspace.id);
      };

      const lookFailed = new Set<string>();

      /**
       * Finds the PR of an active workspace that has a card on the board, so its card moves when an agent opened the
       * PR with `gh pr create`. A found PR is not watched. An open PR that nothing watches is followed to merged here;
       * the watch job follows the others.
       */
      const look = async (workspaceId: string): Promise<void> => {
        try {
          const workspace = workspaces.get(workspaceId);
          if (workspace.state !== "active" || !existsSync(workspace.path) || !workspace.line)
            return;
          if (!(await providerOf(workspace)).publish) return;
          if (!cards.forWorkspace(workspace.id).some((card) => card.column !== "done")) return;
          const row = load(workspace.id);
          if (!row) await adoptByBranch(workspace, workspace.line);
          else if (row.watch_state === "off" && viewOf(row).state === "open")
            await refreshView(workspace, row);
        } catch (error) {
          // No GitHub remote or no gh login fails every look, so each workspace says so once.
          if (lookFailed.has(workspaceId)) return;
          lookFailed.add(workspaceId);
          const line = String((error as Error).message).split("\n")[0] ?? "";
          host.log.warn(
            `PR look failed for workspace ${workspaceId}: ${line}`.slice(0, LOG_MESSAGE_CHARS),
          );
        }
      };

      const publishable = async (workspaceId: string) => {
        const workspace = workspaces.get(workspaceId);
        if (workspace.state !== "active") {
          throw new ApiError(409, "workspace_not_active", `The workspace is ${workspace.state}`);
        }
        const provider = await providerOf(workspace);
        if (!provider.publish || !workspace.line) {
          throw new ApiError(
            422,
            "not_supported",
            "Only a workspace on its own branch of a Git project can be published",
          );
        }
        return { workspace, push: provider.publish.push, line: workspace.line };
      };

      /** The stored PR row, or a 409 `pr_exists` when that PR is open. */
      const refuseOpenPr = (workspaceId: string): PrRow | undefined => {
        const existing = load(workspaceId);
        if (existing && viewOf(existing).state === "open") {
          throw new ApiError(
            409,
            "pr_exists",
            `PR #${existing.number} is open already: ${existing.url}`,
          );
        }
        return existing;
      };

      /** Dirty work blocks filing. A missing or mismatched checkout cannot prove an unchanged proposal. */
      const cleanHead = async (workspace: Workspace, line: string) => {
        const project = await projects.get(workspace.projectId);
        const { changes, lines } = projects.vcsFor(project);
        if (!changes) return null;
        const { files } = await changes.files(
          workspace,
          { kind: "uncommitted" },
          UNCOMMITTED_LIMIT,
        );
        // A staged edit undone only in the working copy is invisible against HEAD.
        const dirty =
          !files.length && changes.scopes.includes("staged")
            ? (await changes.files(workspace, { kind: "staged" }, UNCOMMITTED_LIMIT)).files
            : files;
        const paths = dirty.map((file) => file.path).sort();
        if (paths.length === 0) {
          const checkout = await lines?.list({ ...project, path: workspace.path });
          if (checkout?.current !== line) return null;
          return (await changes.head(workspace)) ?? null;
        }
        const listed =
          paths.length > LISTED_FILES
            ? `${paths.slice(0, LISTED_FILES).join(", ")} and ${paths.length - LISTED_FILES} more`
            : paths.join(", ");
        throw new ApiError(
          409,
          "uncommitted_changes",
          `The workspace has uncommitted files: ${listed}. Decline any pending request. Commit the work or ask the user about it before a fresh open_pr.`,
        );
      };

      const staleProposal = () =>
        new ApiError(
          409,
          "stale_proposal",
          "The workspace no longer matches the PR proposal. Decline any pending request and ask for a fresh proposal on the original branch and base.",
        );
      const requireReview = async (
        decline: DeclinedPr,
        line: string,
        base: string,
        headId: string | null,
      ) => {
        if (!headId || decline.line !== line || decline.base !== base) throw staleProposal();
        if (
          decline.headId !== headId &&
          !(await pipelines.reviewedPr(decline, { line, base, headId }))
        )
          throw new ApiError(
            409,
            "pr_review_required",
            "Changes since the declined PR need passing independent review and gates on the final commit. Decline any pending request, review the accumulated changes and file a fresh proposal.",
          );
        return headId;
      };

      /** The one path for the publish route and the `PullRequestsKey` interface. */
      const openPullRequest = async (
        workspaceId: string,
        request:
          | Delegated
          | {
              title: string;
              body: string;
              base: string;
              draft?: boolean;
              mergeWhenReady?: boolean;
            },
        approval?: Approval,
      ): Promise<PullRequest> => {
        if ("inspection" in request) {
          const pr = await publication.execute(request);
          await publishStatus(workspaceId);
          return pr;
        }
        const { workspace, push, line } = await publishable(workspaceId);
        let pinned: string | undefined;
        if (approval) {
          const ask = pending(workspaceId);
          if (ask?.approval_id !== approval.id || ask.agent_id !== approval.agentId)
            throw staleProposal();
          if (ask.refines) {
            const decline = reviewTarget(workspaceId);
            const headId = await cleanHead(workspace, line);
            if (
              decline?.approvalId !== ask.refines ||
              ask.line !== line ||
              ask.head_id !== headId ||
              request.base !== (await baseOf(workspace))
            )
              throw staleProposal();
            pinned = await requireReview(decline, line, request.base, headId);
          }
        }
        const existing = refuseOpenPr(workspace.id);
        const { remote } = await push({ path: workspace.path, line }, line, pinned);
        const base = request.base.startsWith(`${remote}/`)
          ? request.base.slice(remote.length + 1)
          : request.base;
        const { number, url } = await gh.create(workspace.path, {
          line,
          base,
          title: request.title,
          body: request.body,
          draft: request.draft === true,
        });
        const view = await gh.view(workspace.path, String(number));
        if (!view)
          throw new ApiError(422, "gh_failed", `gh cannot find PR #${number} it just opened`);
        const { pr } = view;
        if (pr.number !== number || pr.url !== url || pr.line !== line || pr.base !== base)
          throw new ApiError(
            422,
            "gh_failed",
            `GitHub returned a different PR than ${url} from ${line} into ${base}`,
          );
        if (existing) {
          host.store.run("DELETE FROM github_pr_prs WHERE workspace_id = ?", workspace.id);
          host.store.run("DELETE FROM github_pr_sent WHERE workspace_id = ?", workspace.id);
        }
        adopt(workspace, view, { base, mergeWhenReady: request.mergeWhenReady === true });
        host.log.info("PR opened", { workspace: workspace.id, number });
        await publishStatus(workspace.id);
        return pr;
      };

      const verifyMerge: PullRequests["verifyMerge"] = async ({ projectId, workspaceId, base }) => {
        const hold = (reason: string) => ({ ok: false as const, reason });
        try {
          const workspace = workspaces.get(workspaceId);
          const line = workspace.line;
          if (workspace.projectId !== projectId || !line)
            return hold("No matching project and workspace branch");
          const row = load(workspaceId);
          if (!row?.published_base) return hold("No published PR for this workspace");
          const { number, url, published_base: intended } = row;
          if (base !== undefined && base !== intended)
            return hold(`PR #${number} was published into ${intended}, not ${base}`);

          const owned = publication.publicationStatus(workspaceId);
          if (owned) {
            if (
              !owned.mergeOid ||
              publication.publicationHeld(workspaceId) ||
              owned.mergeOid !== row.merge_oid ||
              viewOf(row).state !== "merged"
            )
              return hold(`No verified merge for PR #${number}`);
            const { result, pr } = await publication.verifyMerged(workspaceId);
            if (pr.line !== line || result.mergeOid !== owned.mergeOid)
              return hold("Merge evidence changed");
            return { ok: true, number, url, line, base: intended, mergeOid: result.mergeOid };
          }
          const project = await projects.get(projectId);
          const fresh = await gh.view(project.path, String(number));
          if (!fresh) return hold(`PR #${number} not found`);
          const current = load(workspaceId);
          if (
            current?.url !== url ||
            current.number !== number ||
            current.published_base !== intended
          )
            return hold("The workspace PR changed during verification");
          const stored = viewOf(current);
          for (const pr of [stored, fresh.pr]) {
            if (pr.url !== url || pr.number !== number || pr.line !== line || pr.base !== intended)
              return hold(`PR does not match ${url} from ${line} into ${intended}`);
          }
          if (fresh.pr.state !== "merged") return hold(`PR #${number} is ${fresh.pr.state}`);
          const { mergeOid } = fresh;
          if (!mergeOid || (stored.state === "merged" && !current.merge_oid))
            return hold(`Missing merge commit for PR #${number}`);
          if (current.merge_oid && current.merge_oid !== mergeOid)
            return hold(`Merge commit changed for PR #${number}`);
          return { ok: true, number, url, line, base: intended, mergeOid };
        } catch (error) {
          return hold((error as Error).message);
        }
      };

      const pending = (workspaceId: string) =>
        host.store.get<{
          approval_id: string;
          agent_id: string;
          line: string | null;
          head_id: string | null;
          refines: string | null;
        }>("SELECT * FROM github_pr_asks WHERE workspace_id = ?", workspaceId);
      const refusePending = (workspaceId: string) => {
        const asked = pending(workspaceId);
        if (asked)
          throw new ApiError(
            409,
            "workspace_pr_asked",
            `Approval ${asked.approval_id} already asks the user to open the PR of workspace ${workspaceId}`,
          );
      };
      const declined = (workspaceId: string) =>
        host.store.get<DeclinedPr>(
          `SELECT workspace_id AS workspaceId, approval_id AS approvalId, agent_id AS agentId,
             declined_at AS declinedAt, line, head_id AS headId, base
           FROM github_pr_declines WHERE workspace_id = ?`,
          workspaceId,
        );
      const reviewTarget = (workspaceId: string) => {
        const prior = declined(workspaceId);
        if (!prior || prior.line) return prior;
        // A legacy decline can target a full review, never prove the work unchanged.
        return { ...prior, line: workspaces.get(workspaceId).line ?? null, headId: null };
      };
      const publication = publications(host, gh, {
        stored(id) {
          const row = load(id);
          if (!row) return;
          const pr = viewOf(row);
          if (pr.number === row.number && pr.url === row.url && pr.base === row.published_base)
            return { pr, mergeOid: row.merge_oid };
        },
        refusePending,
        changed: (id) => {
          for (const listener of listeners) listener(id);
        },
        merged(id, pr, mergeOid) {
          const merged = { ...pr, state: "merged" } as const;
          update(id, {
            view: JSON.stringify(merged),
            merge_oid: mergeOid,
            watch_state: "done",
            polled_at: host.now(),
            message: null,
          });
          stateChanged(id, pr, merged);
        },
        record(workspace, view) {
          if (load(workspace.id))
            update(workspace.id, { view: JSON.stringify(view.pr), polled_at: host.now() });
          else
            adopt(workspace, view, { base: view.pr.base, mergeWhenReady: false, delegated: true });
        },
      });
      host.provide(PullRequestsKey, {
        setPublicationAuthority: publication.setPublicationAuthority,
        publicationAuthority: publication.publicationAuthority,
        watchLimits: { maxTries, minInterval, maxInterval },
        publicationRepository: publication.publicationRepository,
        publicationStatus: publication.publicationStatus,
        publicationHeld: publication.publicationHeld,
        publicationHold: publication.publicationHold,
        recheckOpening: publication.recheckOpening,
        unreconciledPublications: publication.unreconciledPublications,
        ownsOpen: publication.ownsOpen,
        preflightPublication: publication.preflightPublication,
        assessPublication: publication.assessPublication,
        mergePublication: publication.mergePublication,
        reconcileMerge: publication.reconcileMerge,
        open: openPullRequest,
        declined,
        onChange: (listener) => listeners.push(listener),
        storedState(workspaceId) {
          const row = load(workspaceId);
          return row && viewOf(row).state;
        },
        verifyMerge,
        waitingForUser: (id) => load(id)?.watch_state === "waiting",
        storedOpen(workspaceId) {
          const row = load(workspaceId);
          if (!row) return;
          const pr = viewOf(row);
          if (pr.state === "open" && pr.number === row.number && pr.url === row.url) return pr;
        },
      });
      host.use(RunsKey).setPrOpener(openPullRequest);

      /** Files a `workspace-pr` approval for the caller's workspace. Nothing is pushed or created until approve. */
      const requestWorkspacePr = async (
        caller: BridgeCaller,
        request: OpenWorkspacePrRequest,
      ): Promise<Approval> => {
        const { workspace, line } = await publishable(caller.workspaceId);
        refuseOpenPr(workspace.id);
        refusePending(workspace.id);
        const headId = await cleanHead(workspace, line);
        const base = await baseOf(workspace);
        if (!base) {
          throw new ApiError(
            422,
            "not_supported",
            "The workspace has no base branch to open a PR into",
          );
        }
        const decline = reviewTarget(workspace.id);
        // Supervised work can release its slot while the approval is on Home.
        const refinement = decline && !(await bridge.isSupervised(caller)) ? decline : undefined;
        if (refinement) await requireReview(refinement, line, base, headId);
        if (declined(workspace.id)?.approvalId !== decline?.approvalId) throw staleProposal();
        refuseOpenPr(workspace.id);
        refusePending(workspace.id);
        return host.store.transaction(() => {
          const filed = approvals.file(caller, {
            kind: WORKSPACE_PR,
            title: `Open the PR of workspace "${workspace.name}"`,
            reason:
              "Opening a PR pushes the branch and sends this text to GitHub. You may choose to have pi-spore merge it when checks pass (ADR 0164).",
            subject: {
              workspaceId: workspace.id,
              title: request.title,
              body: request.body,
              base,
            } satisfies WorkspacePrSubject,
          });
          host.store.run(
            `INSERT INTO github_pr_asks (workspace_id, approval_id, agent_id, line, head_id, refines)
             VALUES (?, ?, ?, ?, ?, ?)`,
            workspace.id,
            filed.id,
            filed.agentId,
            line,
            headId,
            refinement?.approvalId ?? null,
          );
          return filed;
        });
      };
      const bridge = host.use(BridgeKey);
      bridge.setPrRequester(requestWorkspacePr, {
        bound: publication.bound,
        async publish(caller, inspection, operation, call) {
          const request = { caller, inspection, operation, call };
          const replay = publication.receipt(request);
          if (replay) return replay;
          const { number, url, headId } = await openPullRequest(caller.workspaceId, request);
          return { number, url, headId };
        },
      });
      bridge.setPrDeclineReader((id) => (pending(id) ? undefined : reviewTarget(id)));
      bridge.setCachedPrReader((workspaceId) => {
        const row = load(workspaceId);
        if (!row) return undefined;
        const { number, state } = viewOf(row);
        const checkedAt = row.polled_at ?? row.created_at;
        const stale = row.message !== null || host.now() - checkedAt > maxInterval;
        return { number, state, checkedAt, stale };
      });

      const recordDecline = (approval: Approval) => {
        const { id, workspaceId, agentId, decidedAt } = approval;
        // A PR published separately while the question was open supersedes the proposal.
        const pr = load(workspaceId);
        if (pr && pr.created_at >= approval.createdAt) return;
        const ask = pending(workspaceId);
        const filed = ask?.approval_id === id ? ask : undefined;
        if (!filed && declined(workspaceId)) return;
        host.store.run(
          `INSERT OR REPLACE INTO github_pr_declines
             (workspace_id, approval_id, agent_id, declined_at, base, line, head_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          workspaceId,
          id,
          agentId,
          decidedAt as number,
          (approval.subject as WorkspacePrSubject).base,
          filed?.line ?? null,
          filed?.head_id ?? null,
        );
      };

      // Recover older declines and decisions taken while this module was disabled. Never sample Git here.
      host.store.transaction(() => {
        const open = new Map<string, string>();
        for (const approval of approvals.current(WORKSPACE_PR)) {
          if (approval.state === "open") open.set(approval.id, approval.agentId);
          if (approval.state === "declined") recordDecline(approval);
        }
        for (const ask of host.store.all<{ approval_id: string; agent_id: string | null }>(
          "SELECT approval_id, agent_id FROM github_pr_asks",
        )) {
          const agent = open.get(ask.approval_id);
          if (!agent)
            host.store.run("DELETE FROM github_pr_asks WHERE approval_id = ?", ask.approval_id);
          else if (!ask.agent_id)
            host.store.run(
              "UPDATE github_pr_asks SET agent_id = ? WHERE approval_id = ?",
              agent,
              ask.approval_id,
            );
        }
      });
      agents.beforeDeleteChat((id) => {
        host.store.run("DELETE FROM github_pr_asks WHERE agent_id = ?", id);
      });

      approvals.register({
        kind: WORKSPACE_PR,
        subject: WorkspacePrSubject,
        approve: async (subject, approval) => {
          const filed = approval.subject as WorkspacePrSubject;
          if (subject.workspaceId !== filed.workspaceId || subject.base !== filed.base) {
            throw new ApiError(
              422,
              "approval_workspace_changed",
              "Approve can change the title and body, not the workspace or base",
            );
          }
          const pr = await openPullRequest(subject.workspaceId, subject, approval);
          return subject.mergeWhenReady === true
            ? `Opened PR #${pr.number} (${pr.url}) into ${subject.base}. pi-spore merges the PR when checks pass and it has no conflicts. If the watch sends you failures or conflicts, fix them and push with push_line. pi-spore never turns on auto-merge.`
            : `Opened PR #${pr.number} (${pr.url}) into ${subject.base}. A human merges it; pi-spore never merges it and never turns on auto-merge.`;
        },
        decided: (subject, approval, approved) => {
          if (!approved) recordDecline(approval);
          host.store.run(
            "DELETE FROM github_pr_asks WHERE workspace_id = ? AND approval_id = ?",
            subject.workspaceId,
            approval.id,
          );
        },
      });

      host.events.onSubscribe(PR_TOPIC, async (topic) => {
        const event: PrEvent = {
          type: "status",
          status: await status(topic.slice(PR_TOPIC.length)),
        };
        return [event];
      });

      host.jobs.define<{ workspaceId: string }, never>(WATCH_JOB, [
        { name: "poll", run: ({ subject }) => runWatchStep(subject.workspaceId) },
      ]);

      host.jobs.define<{ workspaceId: string }, never>(AUTO_ARCHIVE_JOB, [
        { name: "archive", run: ({ subject }) => autoArchiveStep(subject.workspaceId) },
      ]);

      host.jobs.define<Record<string, never>, never>(DISCOVER_JOB, [
        {
          name: "look",
          run: async () => {
            for (const receipt of publication.unreconciledPublications()) {
              if (publication.publicationStatus(receipt.workspaceId)?.mergeSubmittedAt != null)
                await publication.reconcileMerge(receipt.workspaceId);
            }
            for (const workspace of workspaces.list({ state: "active" })) await look(workspace.id);
            return { next: "look", after: discoverInterval };
          },
        },
      ]);

      // The server looks once at start, then every interval. Jobs from before the restart give way to the new one.
      host.onStarted(() => {
        for (const job of host.jobs.list({ kind: DISCOVER_JOB, key: "all", states: NOT_ENDED })) {
          host.jobs.cancel(job.id);
        }
        host.jobs.start(DISCOVER_JOB, {}, { key: "all", after: 0 });
      });

      // A run that ends may have opened a PR.
      const lastStatus = new Map<string, AgentStatus>();
      agents.onChange((agentId, change) => {
        if (change !== "status") return;
        const agent = agents.get(agentId);
        const previous = lastStatus.get(agentId);
        lastStatus.set(agentId, agent.status);
        if (previous !== "busy" || agent.status === "busy") return;
        void look(agent.workspaceId);
      });

      // The job commits its writes itself, so its listeners tell the UI. A cancel is followed by the caller's own publish.
      host.jobs.onChange((job) => {
        if (job.kind !== WATCH_JOB || job.key === null || job.state === "cancelled") return;
        publishStatus(job.key).catch((error: unknown) => {
          host.log.error("PR status failed", { workspace: job.key, error: String(error) });
        });
      });

      // Watches from before the runner have no job. Later ones keep the job, and its next poll time, across restarts.
      for (const row of host.store.all<PrRow>(
        "SELECT * FROM github_pr_prs WHERE watch_state IN ('watching', 'waiting')",
      )) {
        if (publication.bound(row.workspace_id)) {
          cancelWatchJobs(row.workspace_id);
          update(row.workspace_id, { watch_state: "off", merge_when_ready: 0, next_poll_at: null });
          continue;
        }
        const hasJob =
          host.jobs.list({ kind: WATCH_JOB, key: row.workspace_id, states: NOT_ENDED }).length > 0;
        if (hasJob || workspaces.get(row.workspace_id).state !== "active") continue;
        host.jobs.start(
          WATCH_JOB,
          { workspaceId: row.workspace_id },
          { key: row.workspace_id, after: Math.max(0, (row.next_poll_at ?? 0) - host.now()) },
        );
      }

      workspaces.afterStateChange((workspace) => {
        homeItems.changed();
        if (workspace.state !== "active") cancelWatchJobs(workspace.id);
        else if (["watching", "waiting"].includes(load(workspace.id)?.watch_state ?? ""))
          startWatch(workspace.id, minInterval);
      });

      // The PR records of a deleted workspace go with it.
      workspaces.beforeDeleteWorkspace(async (workspace) => {
        cancelWatchJobs(workspace.id);
        cancelJobs(AUTO_ARCHIVE_JOB, workspace.id);
        host.store.run("DELETE FROM github_pr_prs WHERE workspace_id = ?", workspace.id);
        host.store.run("DELETE FROM github_pr_sent WHERE workspace_id = ?", workspace.id);
        host.store.run("DELETE FROM github_pr_tries WHERE workspace_id = ?", workspace.id);
        host.store.run("DELETE FROM github_pr_asks WHERE workspace_id = ?", workspace.id);
        host.store.run("DELETE FROM github_pr_declines WHERE workspace_id = ?", workspace.id);
      });

      host.routes.get("/workspaces/:id", async (c) => {
        const workspace = workspaces.get(c.req.param("id"));
        if (
          c.req.query("refresh") === "1" &&
          workspace.state === "active" &&
          existsSync(workspace.path)
        ) {
          const row = load(workspace.id);
          if (row) await refreshView(workspace, row);
          else if (workspace.line && (await providerOf(workspace)).publish) {
            // A PR opened outside pi-spore is shown, but not watched until the user turns the watch on.
            await adoptByBranch(workspace, workspace.line);
          }
        }
        return c.json(await status(workspace.id));
      });

      host.routes.post("/workspaces/:id/publish", async (c) => {
        const request = parseJsonBody(PublishRequest, await c.req.text(), "publish request");
        await openPullRequest(c.req.param("id"), request);
        return c.json(await status(c.req.param("id")), 201);
      });

      host.routes.post("/workspaces/:id/push", async (c) => {
        parseJsonBody(PushRequest, await c.req.text(), "push request");
        const { workspace, push, line } = await publishable(c.req.param("id"));
        await publication.manualSend(workspace.id, () =>
          push({ path: workspace.path, line }, line),
        );
        const row = load(workspace.id);
        if (row) await refreshView(workspace, row);
        return c.json(await status(workspace.id));
      });

      host.routes.post("/workspaces/:id/merge", async (c) => {
        const request = parseJsonBody(MergeRequest, await c.req.text(), "merge request");
        const workspace = workspaces.get(c.req.param("id"));
        const row = load(workspace.id);
        if (!row) throw new ApiError(404, "no_pr", "The workspace has no PR to merge");
        const refuseBound = () => {
          if (publication.bound(workspace.id))
            throw new ApiError(409, "publication_bound", "This PR uses supervised merging");
        };
        refuseBound();
        if (workspace.state !== "active") {
          throw new ApiError(409, "pr_not_mergeable", `The workspace is ${workspace.state}`);
        }
        const fresh = await gh.view(workspace.path, String(row.number));
        if (!fresh) throw new ApiError(404, "pr_not_found", `PR #${row.number} is gone`);
        const blocked = mergeBlocked(workspace, fresh.pr);
        if (blocked) throw new ApiError(409, "pr_not_mergeable", blocked);
        if (fresh.pr.headId !== request.headId) {
          throw new ApiError(
            409,
            "pr_changed",
            `PR #${row.number} has new commits since you looked. Look again.`,
          );
        }
        refuseBound();
        await gh.merge(workspace.path, row.number, request.headId);
        host.log.info("PR merged by the user", { workspace: workspace.id, number: row.number });
        await refreshView(workspace, row);
        return c.json(await status(workspace.id));
      });

      host.routes.delete("/workspaces/:id/merge-when-ready", async (c) => {
        const workspace = workspaces.get(c.req.param("id"));
        if (!load(workspace.id)) throw new ApiError(404, "no_pr", "The workspace has no PR");
        update(workspace.id, { merge_when_ready: 0 });
        await publishStatus(workspace.id);
        return c.json(await status(workspace.id));
      });

      host.routes.post("/workspaces/:id/watch", async (c) => {
        const request = parseJsonBody(WatchRequest, await c.req.text(), "watch request");
        const workspace = workspaces.get(c.req.param("id"));
        const row = load(workspace.id);
        if (!row) throw new ApiError(404, "no_pr", "The workspace has no PR to watch");
        if (publication.bound(workspace.id))
          throw new ApiError(409, "publication_bound", "This PR uses supervised feedback");
        if (viewOf(row).state !== "open") {
          throw new ApiError(409, "pr_not_open", `PR #${row.number} is ${viewOf(row).state}`);
        }
        if (request.on) {
          // Resuming starts a fresh run of tries and sends the current failures again.
          update(workspace.id, {
            watch_state: "watching",
            tries: 0,
            handled_head: null,
            conflict_head: null,
            message: null,
            interval_ms: minInterval,
          });
          if (workspace.state === "active") startWatch(workspace.id, 0);
        } else {
          cancelWatchJobs(workspace.id);
          update(workspace.id, {
            watch_state: "off",
            next_poll_at: null,
            message: null,
            merge_when_ready: 0,
          });
        }
        await publishStatus(workspace.id);
        return c.json(await status(workspace.id));
      });
    },
  };
}

export const githubPrModule = createGithubPrModule();
