import { isDeepStrictEqual } from "node:util";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { RunsKey } from "@pi-spore/mod-runs/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerHost } from "@pi-spore/module-api";
import {
  type Approval,
  type CardStartSubject,
  type CardStartTarget,
  parse,
  parseJsonBody,
  type StartCardResponse,
  TaskPrDecision,
  TaskPrDestination,
  TaskPrGrant,
  TaskPrSnapshot,
  type TaskPrStatus,
  type Workspace,
} from "@pi-spore/shared";
import Type from "typebox";
import { type TaskPrGrants, TaskPrGrantsKey } from "./contract.js";

export const TASK_PR_TABLES = `CREATE TABLE kanban_pr_grants (
  workspace_id TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL UNIQUE,
  run_id TEXT UNIQUE,
  binding TEXT NOT NULL
);
CREATE TABLE kanban_pr_history (
  workspace_id TEXT NOT NULL REFERENCES kanban_pr_grants(workspace_id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (workspace_id, event)
)`;

const stale = () =>
  new ApiError(
    409,
    "task_pr_changed",
    "The task or PR destination changed. Review the start again.",
  );
const empty = Type.Object({}, { additionalProperties: false });

export function taskPrStarts(host: ServerHost, kind: string) {
  const { store } = host;
  const projects = host.use(ProjectsKey);
  const agents = host.use(AgentsKey);
  const workspaces = host.use(WorkspacesKey);
  const runs = host.use(RunsKey);
  let checks: Parameters<TaskPrGrants["setStartChecks"]>[0] | undefined;

  const planner = (workspaceId: string, agentId: string) => {
    const workspace = workspaces.get(workspaceId);
    const agent = agents.get(agentId);
    if (
      !workspace.planner ||
      workspace.state !== "active" ||
      agent.workspaceId !== workspaceId ||
      agent.kind !== "worker" ||
      agent.role !== "planner" ||
      !agent.active ||
      agents.isClosed(agentId) ||
      agent.status === "failed"
    )
      throw new ApiError(403, "wrong_chat", "Task PR authority requires the active Project Agent");
    return workspace.projectId;
  };

  const card = (id: string, projectId: string, linked?: string) => {
    const row = store.get<{ title: string; body: string; workspace_id: string | null }>(
      "SELECT title, body, workspace_id FROM kanban_cards WHERE id = ? AND project_id = ? AND archived_at IS NULL",
      id,
      projectId,
    );
    if (!row || (row.workspace_id !== null && row.workspace_id !== linked)) throw stale();
    return { id, title: row.title, body: row.body };
  };

  const snapshot = async (
    approval: Approval,
    target: CardStartTarget,
    workspace?: Workspace,
  ): Promise<TaskPrSnapshot> => {
    const { scope, cardId } = approval.subject as CardStartSubject;
    if (
      !checks ||
      approval.kind !== kind ||
      approval.state !== "open" ||
      !scope ||
      target.kind === "existing" ||
      (target.kind === "new" &&
        (target.isolation !== "new" || target.line !== undefined || scope.companionIds.length)) ||
      scope.companionIds.includes(cardId)
    )
      throw stale();
    const projectId = planner(approval.workspaceId, approval.agentId);
    const project = await projects.get(projectId);
    const vcs = projects.vcsFor(project);
    if (!vcs.publish || !vcs.changes || !vcs.lines) throw stale();
    const destination = parse(
      TaskPrDestination,
      await checks.resolve(project, target, workspace),
      "task PR destination",
    );
    if (
      (target.base !== undefined && target.base !== destination.base) ||
      destination.pushDestination !== `github.com/${destination.repository}` ||
      (workspace &&
        (!workspace.line ||
          workspace.base !== destination.base ||
          (await vcs.lines.list({ ...project, path: workspace.path })).current !== workspace.line ||
          (await vcs.changes.head(workspace)) !== destination.initialOid))
    )
      throw stale();
    if (planner(approval.workspaceId, approval.agentId) !== projectId) throw stale();
    return parse(
      TaskPrSnapshot,
      {
        approvalId: approval.id,
        projectId,
        plannerId: approval.agentId,
        plannerWorkspaceId: approval.workspaceId,
        target: { ...target },
        destination: { ...destination },
        description: scope.description,
        card: card(cardId, projectId),
        companions: scope.companionIds.map((id) => card(id, projectId)),
      },
      "task PR snapshot",
    );
  };

  const blocked = ({ workspaceId, runId, line, snapshot: task }: TaskPrGrant, starting = false) => {
    try {
      const workspace = workspaces.get(workspaceId);
      const run = runs.runOf(workspaceId);
      if (workspace.state !== "active" || workspaces.archiving().has(workspaceId))
        return "Workspace is not active";
      if (run?.state === "cancelled") return "Run cancelled";
      if (
        workspace.projectId !== task.projectId ||
        workspace.planner ||
        runs.laneOf(workspaceId) ||
        workspace.line !== line ||
        workspace.base !== task.destination.base ||
        line === workspace.base ||
        run?.id !== runId ||
        (run
          ? workspace.isolation !== "existing" ||
            run.line !== line ||
            run.base !== workspace.base ||
            run.projectId !== task.projectId
          : workspace.isolation !== "new")
      )
        return "Workspace or run changed";
      if (planner(task.plannerWorkspaceId, task.plannerId) !== task.projectId)
        return "Project Agent changed";
      const linked = store.all<{ id: string }>(
        "SELECT id FROM kanban_cards WHERE workspace_id = ?",
        workspaceId,
      );
      const expected = [task.card, ...task.companions];
      for (const item of expected) {
        if (!isDeepStrictEqual(card(item.id, task.projectId, workspaceId), item))
          return "Task text changed";
      }
      if (
        !linked.some((c) => c.id === task.card.id) ||
        linked.some((c) => !expected.some((item) => item.id === c.id))
      )
        return "Task links changed";
      if (!starting && linked.length !== expected.length) return "Not all task cards are linked";
    } catch (error) {
      if (error instanceof ApiError) return error.message;
      throw error;
    }
    return undefined;
  };

  const status = (workspaceId: string): TaskPrStatus | undefined => {
    const row = store.get<{ binding: string }>(
      "SELECT binding FROM kanban_pr_grants WHERE workspace_id = ?",
      workspaceId,
    );
    if (!row) return undefined;
    const grant = JSON.parse(row.binding) as TaskPrGrant;
    const history = store.all<TaskPrStatus["history"][number]>(
      "SELECT event, at, actor, reason FROM kanban_pr_history WHERE workspace_id = ? ORDER BY rowid",
      workspaceId,
    );
    const reason = history.some((h) => h.event === "revoked") ? "Revoked" : blocked(grant);
    return { grant, history, ...(reason ? { blocked: reason } : {}) };
  };

  const revoked: ((workspaceId: string) => void)[] = [];
  host.provide(TaskPrGrantsKey, {
    onRevoke(listener) {
      revoked.push(listener);
    },
    snapshot,
    status,
    setStartChecks(value) {
      if (checks) throw new Error("Task PR start checks already registered");
      checks = value;
    },
  });

  // A planner token can read GET routes. Both operations are for the user only.
  for (const action of ["status", "revoke"]) {
    host.routes.post(`/workspaces/:id/task-pr/${action}`, async (c) => {
      parseJsonBody(empty, await c.req.text(), "task PR request");
      const id = c.req.param("id");
      if (action === "revoke") {
        store.transaction(() => {
          const { changes } = store.run(
            `INSERT INTO kanban_pr_history (workspace_id, event, at, actor, reason)
            SELECT workspace_id, 'revoked', ?, 'user', 'User stopped future sends' FROM kanban_pr_grants WHERE workspace_id = ?
            ON CONFLICT (workspace_id, event) DO NOTHING`,
            host.now(),
            id,
          );
          if (changes) for (const listener of revoked) listener(id);
        });
      }
      return c.json({ status: status(id) ?? null });
    });
  }

  return {
    planner,
    async prepare(approval: Approval, subject: CardStartSubject) {
      const filed = approval.subject as CardStartSubject;
      if (!isDeepStrictEqual(subject.scope, filed.scope)) throw stale();
      const choice = filed.scope && checks?.decision(approval, subject);
      if (!choice) return;
      const decision = structuredClone(parse(TaskPrDecision, choice, "task PR decision"));
      const verify = async (workspace?: Workspace) => {
        if (
          !isDeepStrictEqual(decision.snapshot, await snapshot(approval, subject.target, workspace))
        )
          throw stale();
      };
      await verify();
      return {
        verify,
        bind({ workspace, created, run }: StartCardResponse) {
          if (run ? subject.target.kind !== "run" : !created || subject.target.kind !== "new")
            throw stale();
          const grant = parse(
            TaskPrGrant,
            {
              ...decision,
              workspaceId: workspace.id,
              line: workspace.line,
              ...(run ? { runId: run.id } : {}),
            },
            "task PR grant",
          );
          if (blocked(grant, true)) throw stale();
          store.run(
            "INSERT INTO kanban_pr_grants (workspace_id, approval_id, run_id, binding) VALUES (?, ?, ?, ?)",
            workspace.id,
            approval.id,
            run?.id ?? null,
            JSON.stringify(grant),
          );
          store.run(
            `INSERT INTO kanban_pr_history (workspace_id, event, at, actor, reason)
            VALUES (?, 'bound', ?, 'user', 'Approved at task start')`,
            workspace.id,
            host.now(),
          );
        },
      };
    },
  };
}
