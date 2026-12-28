import { AgentsKey } from "@pi-spore/mod-agents/server";
import { QuestionsKey } from "@pi-spore/mod-attention/server";
import { DelegationsKey } from "@pi-spore/mod-kanban/server";
import { LatestPipelineKey, PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { RunsKey } from "@pi-spore/mod-runs/server";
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

interface Turn {
  cards: string[];
  handled: boolean;
  continued: boolean;
  reported: boolean;
  suppressed: boolean;
}

const newTurn = (cards: string[], continued = false, handled = false): Turn => ({
  cards,
  handled,
  continued,
  reported: false,
  suppressed: false,
});

export function registerDelegatedNotices(host: ServerHost) {
  const { store } = host;
  const agents = host.use(AgentsKey);
  const questions = host.use(QuestionsKey);
  const delegations = host.use(DelegationsKey);
  const pipelines = host.use(PipelinesKey);
  const latest = host.use(LatestPipelineKey);
  const runs = host.use(RunsKey);
  const workspaces = host.use(WorkspacesKey);

  // Pi can repeat agent_start during one run. A card added mid-run belongs to the follow-up.
  const turns = new Map<string, Turn>();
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
    const run = runs.runOf(workspaceId);
    if (run?.state === "cancelled" || runs.laneOf(workspaceId)) return;
    if (run) {
      const current = agents
        .inWorkspace(run.workspaceId)
        .some((agent) => agent.id === run.coordinatorAgentId && worker(agent));
      if (
        !current ||
        ((status === "reported" || status === "failed") && id !== run.coordinatorAgentId)
      )
        return;
    }
    let cards = delegations.cardIds(workspaceId);
    // A run turn can start before its first card is enrolled; its later stop still belongs to that card.
    if (source && "cards" in source && (source.cards.length > 0 || !run))
      cards = cards.filter((card) => source.cards.includes(card));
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
        `Delegated workspace ${workspaceId}${run ? ` · run ${run.id}` : ""} · cards ${cards.join(", ")} · ${status} ${id}`,
      );
  }

  const blockedRun = (run: ReturnType<typeof latest>) =>
    run?.state === "running" && run.blocked ? run.id : null;
  const failed = (agent: Agent) => agent.status === "failed" || agent.deliveryError !== undefined;

  // Unlike filings and run ends, these conditions can be published again after restart.
  delegations.onStart((workspaceId, agentId, cardId) => {
    const coordinatorRun = runs.runOf(workspaceId);
    if (coordinatorRun?.state === "cancelled" || runs.laneOf(workspaceId)) return;
    const currentAgentId = coordinatorRun?.coordinatorAgentId ?? agentId;
    const run = latest(workspaceId);
    if (run?.state === "running" || run?.state === "waiting_user")
      store.run("INSERT INTO bridge_run_exclusions VALUES (?, ?)", run.id, cardId);
    store.run(
      `INSERT INTO bridge_delegation_stops (workspace_id, blocked_run, failed_agent, original_chat, original_card)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id) DO UPDATE SET
       blocked_run = excluded.blocked_run, failed_agent = excluded.failed_agent`,
      workspaceId,
      blockedRun(run),
      failed(agents.get(currentAgentId)) ? currentAgentId : null,
      agentId,
      cardId,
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
    if (agent.kind !== "worker" || agent.role !== "orchestrator" || !agent.active) return false;
    const run = runs.runOf(agent.workspaceId);
    if (run) return run.state !== "cancelled" && run.coordinatorAgentId === agent.id;
    return !runs.laneOf(agent.workspaceId);
  }
  questions.onFiled(({ workspaceId, agentId }, kind, id, runId) => {
    if (!delegations.cardIds(workspaceId).length) return;
    if (!agents.inWorkspace(workspaceId).some((a) => a.id === agentId && worker(a))) return;
    if (!runId) suppressReport(agentId);
    // A pending task PR already sent the planner its inspection request.
    if (kind !== "task-pr") notify(workspaceId, kind, id, runId ? { runId } : turns.get(agentId));
  });

  agents.onChange((agentId, change, settled, queue) => {
    if (!["status", "delivery", "working", "helpers", "queue", "turn"].includes(change)) return;
    const agent = agents.get(agentId);
    if (!worker(agent)) {
      turns.delete(agentId);
      return;
    }
    const { workspaceId, status } = agent;
    if (change === "queue") {
      const turn = turns.get(agentId);
      if (!queue?.consumed) {
        if (turn && queue) turn.continued = queue.continued;
        return;
      }
      if (status !== "busy") return;
      const continued = queue.continued === true;
      if (turn && !turn.continued && continued && turn.reported && !turn.suppressed)
        notify(workspaceId, "reported", agentId, turn);
      const cards = delegations.cardIds(workspaceId);
      if (continued) {
        turns.set(agentId, newTurn(cards, true, true));
      } else if (turn?.continued) {
        turns.set(agentId, newTurn(cards));
      } else if (turn?.handled) {
        const added = cards.filter((card) => !turn.cards.includes(card));
        if (added.length) turns.set(agentId, newTurn(added));
      } else if (turn) {
        turn.cards = cards;
      } else turns.set(agentId, newTurn(cards));
      return;
    }
    if (change === "turn") {
      const turn = turns.get(agentId);
      if (!turn) return;
      turn.reported = settled === "reported";
      if (settled === "continued") turn.continued = true;
      else if (settled === "reported") turn.continued = false;
      turn.suppressed ||= turn.handled || !!agent.helpersRunning || !!agent.workingFor;
      return;
    }
    if (change === "helpers") {
      if (runs.runOf(workspaceId)) suppressReport(agentId);
      return;
    }
    if (change === "working") {
      if (agent.workingFor) suppressReport(agentId);
      return;
    }
    const turn = turns.get(agentId);
    if (change === "status") {
      if (status === "busy") {
        if (turn) return;
        const cards = delegations.cardIds(workspaceId);
        turns.set(agentId, newTurn(cards));
        if (!cards.length) return;
      } else turns.delete(agentId);
    }
    if (failed(agent)) {
      transition(workspaceId, "failed_agent", agentId, turn);
      return;
    }
    if (change === "delivery" || status === "busy") transition(workspaceId, "failed_agent", null);
    if (!settled || settled === "continued" || !turn?.cards.length) return;
    if (
      settled === "reported" &&
      (turn.handled || turn.suppressed || agent.helpersRunning || agent.workingFor)
    )
      return;
    notify(workspaceId, settled, agentId, turn);
  });
  return suppressReport;
}
