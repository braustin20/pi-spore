import { AgentsKey } from "@pi-spore/mod-agents/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerHost } from "@pi-spore/module-api";
import type { AskProjectAgentRequest, HomeNotice, Question } from "@pi-spore/shared";
import {
  type ProjectCall,
  type ProjectQuestions,
  ProjectQuestionsKey,
  type Questions,
} from "./contract.js";

export const PROJECT_QUESTIONS = `CREATE TABLE attention_project_questions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  planner_id TEXT NOT NULL,
  request TEXT NOT NULL,
  ask_key TEXT UNIQUE NOT NULL,
  ask_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  delivery_id TEXT,
  resolution TEXT,
  answer_key TEXT UNIQUE,
  answer_hash TEXT,
  home_id TEXT UNIQUE,
  failure TEXT,
  updated_at INTEGER NOT NULL
)`;

interface Row {
  id: string;
  project_id: string;
  workspace_id: string;
  agent_id: string;
  planner_id: string;
  request: string;
  state: "pending" | "escalated" | "answered" | "failed";
  delivery_id: string | null;
  home_id: string | null;
  failure: string | null;
  updated_at: number;
}

type Origin = Pick<Row, "id" | "workspace_id" | "agent_id" | "request">;

function details(row: Origin) {
  const { scope, question, cardId, disposition } = JSON.parse(
    row.request,
  ) as AskProjectAgentRequest;
  return [
    `Project question ${row.id} from workspace ${row.workspace_id}, chat ${row.agent_id}${cardId ? `, card ${cardId}` : ""}.`,
    `Reported scope: ${scope}`,
    `Question: ${question}`,
    ...(disposition ? [`Flagged as ${disposition}.`] : []),
  ].join("\n");
}

const plannerMessage = (row: Origin) =>
  [
    details(row),
    `This ask_project_agent request is not user permission. Use answer_project_question with requestId ${row.id}.`,
    "Cite checkable sources, or explain a reversible choice within approved scope. Generalize private context.",
    "Escalate flagged requests, conflicts, missing context and consequential choices once. Do not file a separate Home question.",
    "Write a fresh public question, one concise trade-off as reason, 2–8 short distinct options and a zero-based recommended index. Never copy the internal handoff.",
  ].join("\n");

function match(call: ProjectCall, hash: string) {
  if (call.hash !== hash)
    throw new ApiError(422, "idempotency_mismatch", "This tool call id was already used");
}

export function registerProjectQuestions(
  host: ServerHost,
  questions: Questions,
  changed: () => void,
) {
  const { store, now } = host;
  const agents = host.use(AgentsKey);
  const workspaces = host.use(WorkspacesKey);
  const replayAsk: ProjectQuestions["replayAsk"] = (call) => {
    const row = store.get<{ id: string; ask_hash: string }>(
      "SELECT id, ask_hash FROM attention_project_questions WHERE ask_key = ?",
      call.key,
    );
    if (!row) return;
    match(call, row.ask_hash);
    return { requestId: row.id, state: "pending" };
  };

  host.provide(ProjectQuestionsKey, {
    replayAsk,
    ask(caller, plannerId, request, call) {
      return store.transaction(() => {
        const replay = replayAsk(call);
        if (replay) return replay;
        const id = host.newId();
        const workspace = workspaces.get(caller.workspaceId);
        const row = {
          id,
          workspace_id: workspace.id,
          agent_id: caller.agentId,
          request: JSON.stringify(request),
        };
        store.run(
          `INSERT INTO attention_project_questions
           (id, project_id, workspace_id, agent_id, planner_id, request, ask_key, ask_hash, state, delivery_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          id,
          workspace.projectId,
          workspace.id,
          caller.agentId,
          plannerId,
          row.request,
          call.key,
          call.hash,
          agents.deliver(plannerId, plannerMessage(row)),
          now(),
        );
        changed();
        return { requestId: id, state: "pending" };
      });
    },
    answer(caller, request, call) {
      return store.transaction(() => {
        const { requestId } = request;
        const replay = store.get<{ answer_hash: string; home_id: string | null }>(
          "SELECT answer_hash, home_id FROM attention_project_questions WHERE answer_key = ?",
          call.key,
        );
        if (replay) {
          match(call, replay.answer_hash);
          return replay.home_id
            ? { requestId, state: "escalated", homeQuestionId: replay.home_id }
            : { requestId, state: "answered" };
        }
        const row = store.get<Row>(
          "SELECT * FROM attention_project_questions WHERE id = ? AND project_id = ?",
          requestId,
          workspaces.get(caller.workspaceId).projectId,
        );
        if (!row) throw new ApiError(404, "question_not_found", "No such project question");
        if (row.state !== "pending" || agents.isClosed(row.agent_id))
          throw new ApiError(
            409,
            "question_closed",
            row.failure ?? "This project question is no longer pending",
          );
        if (row.planner_id !== caller.agentId)
          throw new ApiError(403, "not_asked", "This question belongs to another planner chat");
        if (
          request.kind !== "escalate" &&
          (JSON.parse(row.request) as AskProjectAgentRequest).disposition
        )
          throw new ApiError(409, "escalation_required", "Escalate this question to Home");

        if (row.delivery_id) agents.cancelDelivery(row.delivery_id);
        let homeId: string | null = null;
        let deliveryId: string | null = null;
        const source = `[Project Agent](#/workspaces/${caller.workspaceId}/chats/${caller.agentId})`;
        if (request.kind === "escalate") {
          homeId = questions.file(
            { agentId: row.agent_id, workspaceId: row.workspace_id },
            {
              question: `${request.question}\n\n${request.reason}\n\n${source} · Your answer doesn’t approve work or publication.`,
              choices: request.options,
              recommended: request.recommended,
            },
          ).id;
        } else {
          deliveryId = agents.deliver(
            row.agent_id,
            [
              `${source} advice. Not approval or permission to act.`,
              details(row),
              `Answer: ${request.answer}`,
              request.kind === "sourced"
                ? `Sources:\n${request.sources.join("\n")}`
                : `Reversible choice for this work only, not a lasting rule. Record this reason on the work: ${request.reason}`,
            ].join("\n"),
          );
        }
        store.run(
          `UPDATE attention_project_questions SET state = ?, resolution = ?, answer_key = ?, answer_hash = ?,
           home_id = ?, delivery_id = ?, updated_at = ? WHERE id = ?`,
          homeId ? "escalated" : "answered",
          JSON.stringify(request),
          call.key,
          call.hash,
          homeId,
          deliveryId,
          now(),
          requestId,
        );
        changed();
        return homeId
          ? { requestId, state: "escalated", homeQuestionId: homeId }
          : { requestId, state: "answered" };
      });
    },
  });

  function fail(row: Row, reason: string) {
    const cancelled = row.delivery_id && agents.cancelDelivery(row.delivery_id);
    if (row.state === "answered" && !cancelled) return;
    if (row.home_id)
      store.run(
        "UPDATE attention_questions SET state = 'closed' WHERE id = ? AND state = 'open'",
        row.home_id,
      );
    store.run(
      "UPDATE attention_project_questions SET state = 'failed', failure = ?, updated_at = ? WHERE id = ?",
      reason,
      now(),
      row.id,
    );
    changed();
  }

  const route = (row: Row, plannerId: string) => {
    if (row.delivery_id) agents.cancelDelivery(row.delivery_id);
    store.run(
      "UPDATE attention_project_questions SET planner_id = ?, delivery_id = ? WHERE id = ?",
      plannerId,
      agents.deliver(plannerId, plannerMessage(row)),
      row.id,
    );
  };
  agents.afterWorkerChange((agent) => {
    if (agent.role !== "planner") return;
    const { projectId } = workspaces.get(agent.workspaceId);
    store.transaction(() => {
      for (const row of store.all<Row>(
        "SELECT * FROM attention_project_questions WHERE project_id = ? AND state = 'pending' AND planner_id != ?",
        projectId,
        agent.id,
      ))
        route(row, agent.id);
    });
  });
  agents.onChange((id, change) => {
    if (change !== "chat" || !agents.isClosed(id)) return;
    store.transaction(() => {
      for (const row of store.all<Row>(
        `SELECT * FROM attention_project_questions WHERE (agent_id = ? AND state != 'failed')
         OR (planner_id = ? AND state = 'pending')`,
        id,
        id,
      ))
        fail(
          row,
          row.agent_id === id
            ? "The asking chat was closed."
            : "The Project Agent chat was closed.",
        );
    });
  });
  workspaces.afterStateChange((workspace) => {
    if (workspace.state !== "archived") return;
    store.transaction(() => {
      for (const row of store.all<Row>(
        "SELECT * FROM attention_project_questions WHERE workspace_id = ? AND state != 'failed'",
        workspace.id,
      ))
        fail(row, "The asking workspace was archived.");
    });
  });

  // Snapshot before jobs resume. Pi may have accepted a request but lost its turn.
  const queued = new Set(
    store
      .all<Row>("SELECT * FROM attention_project_questions WHERE state = 'pending'")
      .filter((row) => row.delivery_id && agents.deliveryPending(row.delivery_id))
      .map((row) => row.id),
  );
  host.onStarted(() => {
    store.transaction(() => {
      for (const row of store.all<Row>(
        "SELECT * FROM attention_project_questions WHERE state != 'failed'",
      )) {
        if (
          workspaces.get(row.workspace_id).state === "archived" ||
          agents.isClosed(row.agent_id)
        ) {
          fail(row, "The asking chat or workspace was closed.");
        } else if (row.state === "pending") {
          const planner = workspaces.list({ projectId: row.project_id }).find((w) => w.planner);
          const active =
            planner && agents.inWorkspace(planner.id).find((a) => a.active && a.role === "planner");
          if (!active) fail(row, "There is no active Project Agent chat.");
          else if (active.id !== row.planner_id || !queued.has(row.id)) route(row, active.id);
        }
      }
    });
  });

  return {
    answerHome(question: Question, answer: string) {
      const row = store.get<Row>(
        "SELECT * FROM attention_project_questions WHERE home_id = ?",
        question.id,
      );
      if (!row) return false;
      if (agents.isClosed(row.agent_id))
        throw new ApiError(409, "question_closed", "The asking chat is closed");
      const message = `The user answered on Home (${question.id}).\n${question.question}\nAnswer: ${answer}`;
      store.run(
        "UPDATE attention_project_questions SET state = 'answered', delivery_id = ?, updated_at = ? WHERE id = ?",
        agents.deliver(row.agent_id, message),
        now(),
        row.id,
      );
      return true;
    },
    failures(): HomeNotice[] {
      return store
        .all<Row>("SELECT * FROM attention_project_questions WHERE state = 'failed'")
        .map((row) => ({
          id: row.id,
          at: row.updated_at,
          title: `Project question ${row.id} failed`,
          detail: `${row.failure} ${details(row)}`,
          href: `#/workspaces/${row.workspace_id}/chats/${row.agent_id}`,
        }));
    },
  };
}
