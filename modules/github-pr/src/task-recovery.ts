import { AsyncLocalStorage } from "node:async_hooks";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { HomeItemsKey } from "@pi-spore/mod-attention/server";
import { TaskPrGrantsKey } from "@pi-spore/mod-kanban/server";
import {
  LatestPipelineKey,
  PipelinesKey,
  type TaskBaseAdvance,
  type TaskPrEvidence,
  type TaskPrReader,
  TaskPrReviewsKey,
} from "@pi-spore/mod-pipelines/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import type { BridgeCaller, ServerHost } from "@pi-spore/module-api";
import { ChangeComparison, parse, type TaskPrGrant } from "@pi-spore/shared";

export const TASK_RECOVERY = `CREATE TABLE github_pr_recovery (
  workspaceId TEXT PRIMARY KEY, agentId TEXT NOT NULL, runId TEXT NOT NULL, digest TEXT NOT NULL,
  headId TEXT NOT NULL, oldBase TEXT NOT NULL, newBase TEXT NOT NULL, approval TEXT,
  repository TEXT NOT NULL, line TEXT NOT NULL, planner TEXT NOT NULL, grantId TEXT NOT NULL,
  review TEXT, phase TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL
)`;
export const recovering = "phase IN ('queued','reviewing','refiling')";
const job = "github-pr.task-review";
const interrupted =
  "Automatic task PR review stopped. Check the grant, ownership, publication state and evidence. Nothing was sent.";
const changed =
  "The base moved again or the task revision, destination or evidence could not be verified. Automatic review stopped. Nothing was sent.";
export const reviewing =
  "The base advanced cleanly. Starting one fresh cumulative review and all gates. No permission carries over.";

interface Recovery extends TaskBaseAdvance {
  approval: string | null;
  review: string | null;
  planner: string;
  grantId: string;
  phase: "queued" | "reviewing" | "refiling" | "complete" | "stopped";
}

export function taskRecovery(
  host: ServerHost,
  options: {
    eligible(caller: BridgeCaller, approval?: string): TaskPrGrant | undefined;
    remote: TaskPrReader["resolve"];
    refile(caller: BridgeCaller, approval: string): Promise<void>;
  },
) {
  const { store } = host;
  const reviews = host.use(TaskPrReviewsKey);
  const pipelines = host.use(PipelinesKey);
  const latest = host.use(LatestPipelineKey);
  const agents = host.use(AgentsKey);
  const grants = host.use(TaskPrGrantsKey);
  const home = host.use(HomeItemsKey);
  const filing = new AsyncLocalStorage<string>();
  const load = (id: string) =>
    store.get<Recovery>("SELECT * FROM github_pr_recovery WHERE workspaceId = ?", id);
  const active = (id: string) =>
    store.get<Recovery>(
      `SELECT * FROM github_pr_recovery WHERE workspaceId = ? AND ${recovering}`,
      id,
    );
  const notify = () => {
    grants.changed();
    home.changed();
  };
  const live = (row: Recovery) => {
    try {
      const grant = options.eligible(row);
      return (
        grant?.snapshot.approvalId === row.grantId &&
        grant.snapshot.plannerId === row.planner &&
        latest(row.workspaceId)?.id === (row.review ?? row.runId)
      );
    } catch {
      return false;
    }
  };
  const transition = (
    row: Recovery,
    phase: Recovery["phase"],
    detail: string,
    review = row.review,
  ) => {
    if (
      !store.run(
        "UPDATE github_pr_recovery SET phase = ?, detail = ?, at = ?, review = ? WHERE workspaceId = ? AND phase = ?",
        phase,
        detail,
        host.now(),
        review,
        row.workspaceId,
        row.phase,
      ).changes
    )
      return false;
    notify();
    return true;
  };
  const stop = (row: Recovery, detail: string) => {
    if (!transition(row, "stopped", detail)) return;
    if (
      row.review &&
      latest(row.workspaceId)?.id === row.review &&
      ["running", "waiting_user"].includes(pipelines.get(row.review).state)
    )
      pipelines.stop(row.review, detail);
  };
  const queue = (a: TaskBaseAdvance, approval?: string) => {
    const grant = options.eligible(a, approval);
    if (!grant || latest(a.workspaceId)?.id !== a.runId || load(a.workspaceId)) return false;
    const { repository } = grant.snapshot.destination;
    store.run(
      `INSERT INTO github_pr_recovery (workspaceId, agentId, runId, digest, headId, oldBase, newBase, approval, repository, line, planner, grantId, phase, detail, at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`,
      a.workspaceId,
      a.agentId,
      a.runId,
      a.digest,
      a.headId,
      a.oldBase,
      a.newBase,
      approval ?? null,
      repository,
      grant.line,
      grant.snapshot.plannerId,
      grant.snapshot.approvalId,
      reviewing,
      host.now(),
    );
    host.jobs.start(job, { workspaceId: a.workspaceId }, { key: a.workspaceId });
    notify();
    return true;
  };
  const matches = (row: Recovery, evidence?: TaskPrEvidence) =>
    evidence &&
    evidence.remote.kind === "open" &&
    evidence.pipeline.id === row.review &&
    evidence.pipeline.state === "passed" &&
    evidence.pipeline.askingAgentId === row.agentId &&
    evidence.remote.baseOid === row.newBase &&
    evidence.headId === row.headId &&
    evidence.grant.snapshot.approvalId === row.grantId;

  pipelines.afterRunEnded((run) => {
    const row = active(run.workspaceId);
    if (!row || row.review !== run.id || row.phase !== "reviewing") return;
    if (run.state !== "passed") {
      stop(
        row,
        "Fresh task PR review or gates failed or stopped. Inspect the pipeline before continuing. Nothing was sent.",
      );
    } else if (transition(row, "refiling", "Fresh review passed. Checking the task PR again.")) {
      host.jobs.start(job, { workspaceId: run.workspaceId }, { key: run.workspaceId });
    }
  });
  host.jobs.define<{ workspaceId: string }, never>(job, [
    {
      name: "recover",
      async run({ subject: { workspaceId } }) {
        const row = active(workspaceId);
        if (!row) return { next: null };
        try {
          if (!live(row)) stop(row, interrupted);
          else if (row.phase === "queued") {
            const { agentId, runId, digest, oldBase, newBase, headId } = row;
            await reviews.reviewAdvance(
              { workspaceId, agentId, runId, digest, oldBase, newBase, headId },
              (id) => {
                if (
                  !options.eligible(row) ||
                  !transition(
                    row,
                    "reviewing",
                    "Reviewing the unchanged task head against the new base and running all gates.",
                    id,
                  )
                )
                  throw new Error(interrupted);
              },
            );
          } else if (row.phase === "refiling") {
            if (row.approval) {
              const approval = row.approval;
              await filing.run(workspaceId, () =>
                options.refile({ workspaceId, agentId: row.agentId }, approval),
              );
            } else {
              const evidence = await reviews.taskPrEvidence(workspaceId);
              if (!matches(row, evidence) || !live(row)) throw new Error(changed);
              const message =
                "Fresh task PR review passed on the new base. File the proposal through the usual PR request. A new inspection and decision are required.";
              if (transition(row, "complete", message))
                agents.deliver(row.agentId, message, "chat-bound");
            }
          }
        } catch {
          stop(row, changed);
        }
        return { next: null };
      },
    },
  ]);
  host.onStarted(() => {
    for (const row of store.all<Recovery>(`SELECT * FROM github_pr_recovery WHERE ${recovering}`)) {
      if (
        row.phase !== "reviewing" &&
        !host.jobs.list({ kind: job, key: row.workspaceId, states: ["running", "waiting"] }).length
      )
        stop(row, interrupted);
    }
  });
  host.jobs.onChange((j) => {
    if (j.kind !== job || j.state !== "cancelled" || !j.key) return;
    const row = active(j.key);
    if (row) stop(row, interrupted);
  });
  host.use(WorkspacesKey).beforeDeleteWorkspace(async ({ id }) => {
    store.run("DELETE FROM github_pr_recovery WHERE workspaceId = ?", id);
  });

  const checkAdvance: TaskPrReader["checkAdvance"] = async (id, oldBase, newBase, head) => {
    try {
      const cwd = host.use(WorkspacesKey).get(id).path;
      const git = (...args: string[]) =>
        host.exec("git", ["--no-lazy-fetch", "--no-replace-objects", ...args], {
          cwd,
          timeoutMs: 60000,
        });
      const ancestry = await git("merge-base", "--is-ancestor", oldBase, newBase);
      if (ancestry.code !== 0) return ancestry.code === 1 ? "changed" : "unknown";
      const merge = await git("merge-tree", "--write-tree", newBase, head);
      if (merge.code !== 0) return merge.code === 1 ? "conflict" : "unknown";
      const tree = parse(ChangeComparison.properties.from, merge.stdout.trim(), "merge tree");
      const baseTree = await git("rev-parse", "--verify", "--end-of-options", `${newBase}^{tree}`);
      if (baseTree.code !== 0) return "unknown";
      if (tree === parse(ChangeComparison.properties.from, baseTree.stdout.trim(), "base tree"))
        return "changed";
      const grant = grants.status(id)?.grant;
      if (!grant) return "changed";
      const remote = await options.remote(grant, oldBase);
      const { repository, pushDestination, base } = grant.snapshot.destination;
      return remote.kind === "open" &&
        remote.baseAncestor === oldBase &&
        remote.baseOid === newBase &&
        remote.base === base &&
        remote.repository === repository &&
        remote.pushDestination === pushDestination &&
        remote.line === grant.line
        ? "clean"
        : "changed";
    } catch {
      return "unknown";
    }
  };
  return {
    checkAdvance,
    queue,
    recovering: (id: string) => !!active(id),
    filing: (id: string) => filing.getStore() === id,
    attempted: (id: string) => !!load(id),
    reconcile(stopped?: string) {
      for (const row of store.all<Recovery>(
        `SELECT * FROM github_pr_recovery WHERE ${recovering}`,
      )) {
        if (row.agentId === stopped || row.planner === stopped || !live(row))
          stop(row, interrupted);
      }
    },
    finishFiling(id: string, approval: string, evidence?: TaskPrEvidence) {
      const row = active(id);
      if (filing.getStore() !== id) return !row;
      return (
        !!row &&
        row.phase === "refiling" &&
        options.eligible(row, approval)?.snapshot.approvalId === row.grantId &&
        !!matches(row, evidence) &&
        latest(id)?.id === row.review &&
        transition(
          row,
          "complete",
          "Fresh task PR proposal filed. Inspect from zero and decide again.",
        )
      );
    },
  };
}
