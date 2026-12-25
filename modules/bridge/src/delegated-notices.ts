import { AgentsKey } from "@pi-spore/mod-agents/server";
import { QuestionsKey } from "@pi-spore/mod-attention/server";
import { DelegationsKey } from "@pi-spore/mod-kanban/server";
import { LatestPipelineKey, PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import type { ServerHost } from "@pi-spore/module-api";
import type { Agent } from "@pi-spore/shared";

type Stop =
  | "reported"
  | "failed"
  | "question"
  | "approval"
  | "pipeline-blocked"
  | "pipeline-failed";

export function registerDelegatedNotices(host: ServerHost) {
  const { store } = host;
  const agents = host.use(AgentsKey);
  const questions = host.use(QuestionsKey);
  const delegations = host.use(DelegationsKey);
  const pipelines = host.use(PipelinesKey);
  const latest = host.use(LatestPipelineKey);
  const workspaces = host.use(WorkspacesKey);

  // Pi can repeat agent_start during one run. A card added mid-run belongs to the follow-up.
  const turns = new Map<string, { cards: string[]; handled: boolean }>();
  function suppressReport(agentId: string) {
    const turn = turns.get(agentId);
    if (turn) turn.handled = true;
  }

  function notify(
    workspaceId: string,
    status: Stop,
    id: string,
    source?: { cards: string[] } | { runId: string },
  ) {
    let cards = delegations.cardIds(workspaceId);
    if (source && "cards" in source) cards = cards.filter((card) => source.cards.includes(card));
    if (cards.length && source && "runId" in source) {
      const late = store.all<{ card_id: string }>(
        "SELECT card_id FROM bridge_run_exclusions WHERE run_id = ?",
        source.runId,
      );
      cards = cards.filter((card) => !late.some((row) => row.card_id === card));
    }
    if (!cards.length) return;
    const workspace = workspaces.get(workspaceId);
    if (workspace.state !== "active") return;
    const planner = workspaces
      .list({ projectId: workspace.projectId, state: "active" })
      .find((w) => w.planner);
    const chat =
      planner &&
      agents
        .inWorkspace(planner.id)
        .find((a) => a.active && a.kind === "worker" && a.role === "planner");
    if (chat)
      agents.deliver(
        chat.id,
        `Delegated workspace ${workspaceId} · cards ${cards.join(", ")} · ${status} ${id}`,
      );
  }

  const blockedRun = (run: ReturnType<typeof latest>) =>
    run?.state === "running" && run.blocked ? run.id : null;
  const failed = (agent: Agent) => agent.status === "failed" || agent.deliveryError !== undefined;

  // Unlike filings and run ends, these conditions can be published again after restart.
  delegations.onStart((workspaceId, agentId, cardId) => {
    const run = latest(workspaceId);
    if (run?.state === "running" || run?.state === "waiting_user")
      store.run("INSERT INTO bridge_run_exclusions VALUES (?, ?)", run.id, cardId);
    store.run(
      "INSERT OR REPLACE INTO bridge_delegation_stops VALUES (?, ?, ?)",
      workspaceId,
      blockedRun(run),
      failed(agents.get(agentId)) ? agentId : null,
    );
  });
  workspaces.beforeDeleteWorkspace(async ({ id }) => {
    store.run("DELETE FROM bridge_delegation_stops WHERE workspace_id = ?", id);
  });

  function transition(
    workspaceId: string,
    column: "blocked_run" | "failed_agent",
    id: string | null,
    turn?: { cards: string[] },
  ) {
    store.transaction(() => {
      const { changes } = store.run(
        `UPDATE bridge_delegation_stops SET ${column} = ? WHERE workspace_id = ? AND ${column} IS NOT ?`,
        id,
        workspaceId,
        id,
      );
      if (!changes || !id) return;
      if (column === "blocked_run") notify(workspaceId, "pipeline-blocked", id, { runId: id });
      else notify(workspaceId, "failed", id, turn);
    });
  }

  pipelines.onChange((workspaceId) => {
    if (delegations.cardIds(workspaceId).length)
      transition(workspaceId, "blocked_run", blockedRun(latest(workspaceId)));
  });
  pipelines.afterRunEnded((run) => {
    if (run.state === "failed")
      notify(run.workspaceId, "pipeline-failed", run.id, { runId: run.id });
    store.run("DELETE FROM bridge_run_exclusions WHERE run_id = ?", run.id);
  });

  function worker(agent: Agent) {
    return agent.kind === "worker" && agent.role === "orchestrator" && agent.active;
  }
  questions.onFiled(({ workspaceId, agentId }, kind, id, runId) => {
    if (!delegations.cardIds(workspaceId).length) return;
    if (!agents.inWorkspace(workspaceId).some((a) => a.id === agentId && worker(a))) return;
    if (!runId) suppressReport(agentId);
    notify(workspaceId, kind, id, runId ? { runId } : turns.get(agentId));
  });

  agents.onChange((agentId, change, settled) => {
    if (change !== "status" && change !== "delivery" && change !== "working") return;
    const agent = agents.get(agentId);
    if (!worker(agent)) return;
    const { workspaceId, status } = agent;
    if (change === "working") {
      if (agent.workingFor) suppressReport(agentId);
      return;
    }
    const turn = turns.get(agentId);
    if (change === "status") {
      if (status === "busy") {
        if (turn) return;
        const cards = delegations.cardIds(workspaceId);
        turns.set(agentId, { cards, handled: false });
        if (!cards.length) return;
      } else turns.delete(agentId);
    }
    if (failed(agent)) {
      transition(workspaceId, "failed_agent", agentId, turn);
      return;
    }
    if (change === "delivery" || status === "busy") transition(workspaceId, "failed_agent", null);
    if (!settled || settled === "continued" || !turn?.cards.length) return;
    if (settled === "reported" && (turn.handled || agent.helpersRunning || agent.workingFor))
      return;
    notify(workspaceId, settled, agentId, turn);
  });
  return suppressReport;
}
