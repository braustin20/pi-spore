import { AgentsKey } from "@pi-spore/mod-agents/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type BridgeCaller, type ServerHost } from "@pi-spore/module-api";
import type { AnswerProjectQuestionRequest, AskProjectAgentRequest } from "@pi-spore/shared";
import type {
  Assignments,
  DecisionImpact,
  ExceptionCause,
  ExceptionFact,
  ProjectQuestions,
  Questions,
  SupervisedDecision,
  SupervisedIssue,
} from "./contract.js";
import { RECHECK_PUBLICATION } from "./contract.js";

export const SUPERVISED_DECISIONS = `CREATE TABLE attention_supervised_decisions (
  project_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  home_id TEXT NOT NULL,
  affected TEXT,
  PRIMARY KEY (project_id, version_id, card_id, issue_id)
);
CREATE UNIQUE INDEX attention_decision_owner ON attention_supervised_decisions(home_id) WHERE affected IS NOT NULL;
INSERT INTO attention_supervised_decisions
SELECT project_id, json_extract(assignment,'$.versionId'), json_extract(assignment,'$.cardId'),
       id, home_id, json_array(json_extract(assignment,'$.cardId'))
FROM attention_project_questions WHERE assignment IS NOT NULL AND home_id IS NOT NULL`;

export const LINKED_DECISIONS = `ALTER TABLE attention_supervised_decisions ADD COLUMN linked INTEGER NOT NULL DEFAULT 0;
UPDATE attention_supervised_decisions SET linked = 1, affected = json_array(card_id)
WHERE rowid IN (SELECT min(rowid) FROM attention_supervised_decisions GROUP BY home_id HAVING count(affected) = 0)`;

type Escalation = Extract<AnswerProjectQuestionRequest, { kind: "escalate" }>;

const reasons: Record<ExceptionCause, string> = {
  publication: "The supervised PR needs review.",
  authority: "The authorization for this work could not be verified.",
  scope: "The current work no longer matches the approved plan.",
  failure: "The work failed and cannot continue automatically.",
  evidence: "The required result could not be verified.",
  delivery: "A message could not reach the assigned agent.",
};

function fallback(cause: ExceptionCause, detail?: string) {
  if (cause === "publication")
    return {
      question: "What should happen to this supervised publication?",
      reason: detail ?? reasons.publication,
      tried:
        "Checked publication evidence. Keep on hold until resolved. Rechecking cannot adopt a new head, retry a send or expand permission.",
      options: ["Keep on hold", RECHECK_PUBLICATION],
      recommended: 0,
    };
  return {
    question: "How should we resolve this blocker?",
    reason: reasons[cause],
    tried: "Checked the plan and current status. No automatic fix was safe.",
    options: ["Investigate within the existing plan", "Prepare a revised plan for review"],
    recommended: 0,
  };
}

const plain = (text: string) =>
  text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[\\`*_{}[\]()<>#!|~]/g, "\\$&");
// Leave room in the Home step for the public explanation, even on large plans.
function links(cards: DecisionImpact["held"], separator: string) {
  let text = "";
  for (const [index, { id, title }] of cards.entries()) {
    const link = `[${plain(title)}](#/board/${id})`;
    if (text.length + link.length > 500) return `${text} [+${cards.length - index} more](#/board)`;
    text += (index ? separator : "") + link;
  }
  return text || "None confirmed";
}

export function supervisedDecisions(
  host: ServerHost,
  questions: Questions,
  assignments: () => Assignments,
  changed: () => void,
) {
  const { store } = host;
  const agents = host.use(AgentsKey);
  const workspaces = host.use(WorkspacesKey);
  const decision: ProjectQuestions["decision"] = ({ projectId, versionId, cardId, issueId }) => {
    const row = store.get<{
      id: string;
      state: SupervisedDecision["state"];
      answer: string | null;
    }>(
      `SELECT d.home_id AS id, coalesce(q.state, a.state, 'closed') AS state, q.answer
       FROM attention_supervised_decisions d
       LEFT JOIN attention_questions q ON q.id = d.home_id
       LEFT JOIN attention_approvals a ON a.id = d.home_id
       WHERE d.project_id = ? AND d.version_id = ? AND d.card_id = ? AND d.issue_id = ?`,
      projectId,
      versionId,
      cardId,
      issueId,
    );
    if (row)
      return { id: row.id, state: row.state, ...(row.answer !== null && { answer: row.answer }) };
  };

  function restoreHolds() {
    const open = store.all<SupervisedIssue & { affected: string }>(
      `SELECT project_id AS projectId, version_id AS versionId, card_id AS cardId,
              issue_id AS issueId, affected FROM attention_supervised_decisions
       WHERE affected IS NOT NULL AND home_id IN (
         SELECT id FROM attention_questions WHERE state = 'open'
         UNION ALL SELECT id FROM attention_approvals WHERE state = 'open'
       )`,
    );
    for (const issue of open) assignments().hold(issue, JSON.parse(issue.affected));
  }

  function record(
    issue: SupervisedIssue,
    homeId: string,
    impact: DecisionImpact | undefined,
    linked: boolean,
    fact?: ExceptionFact,
  ): SupervisedDecision {
    const affected = impact?.held.map((card) => card.id);
    store.run(
      "INSERT INTO attention_supervised_decisions VALUES (?, ?, ?, ?, ?, ?, ?)",
      issue.projectId,
      issue.versionId,
      issue.cardId,
      issue.issueId,
      homeId,
      affected ? JSON.stringify(affected) : null,
      Number(linked),
    );
    if (affected) assignments().hold(issue, affected, fact);
    return { id: homeId, state: "open" };
  }

  function file(
    issue: SupervisedIssue,
    impact: DecisionImpact,
    caller: BridgeCaller,
    request: Omit<Escalation, "kind" | "requestId">,
    disposition: AskProjectAgentRequest["disposition"] | null,
    observed?: ExceptionCause,
  ) {
    if (
      !request.tried ||
      new Set(request.options.map((s) => s.trim().toLowerCase())).size !== request.options.length
    )
      throw new ApiError(
        400,
        "bad_escalation",
        "Give tried and distinct options for supervised work",
      );
    const question = [
      plain(request.question),
      `Held: ${links(impact.held, " → ")}   Can continue: ${links(impact.continuing(), ", ")}`,
      plain(request.reason),
      `Tried: ${plain(request.tried)}`,
      `[Project Agent](#/project-agents/${issue.projectId}) · Answering does not approve work or PRs.`,
    ].join("\n\n");
    if (question.length > 4_000)
      throw new ApiError(400, "bad_escalation", "Shorten the public explanation for Home");
    const home = questions.file(caller, {
      question,
      choices: request.options,
      recommended: request.recommended,
    });
    const cause = disposition ? (disposition === "uncertain" ? "evidence" : "scope") : observed;
    return record(issue, home.id, impact, false, cause && { cause, observed: cause === observed });
  }

  const ensureDecision: ProjectQuestions["ensureDecision"] = async (issue, source, beforeFile) => {
    const previous = decision(issue);
    if (previous) return previous;
    const impact = await assignments().impact(issue);
    const request = store.get<{
      agentId: string;
      workspaceId: string;
      state: string;
      deliveryId: string | null;
      disposition: AskProjectAgentRequest["disposition"] | null;
    }>(
      `SELECT agent_id AS agentId, workspace_id AS workspaceId, state, delivery_id AS deliveryId,
              json_extract(request, '$.disposition') AS disposition
       FROM attention_project_questions WHERE id = ? AND project_id = ? AND inquiry = 0
       AND json_extract(assignment,'$.versionId') = ? AND json_extract(assignment,'$.cardId') = ?`,
      issue.issueId,
      issue.projectId,
      issue.versionId,
      issue.cardId,
    );
    let origin: BridgeCaller | undefined = request;
    if (!origin && "cause" in source) {
      const planner = await workspaces.planner(issue.projectId);
      const chat = await agents.activeWorker(planner.id);
      origin = { workspaceId: planner.id, agentId: chat.id };
    }
    return store.transaction(() => {
      const previous = decision(issue);
      if (previous) return previous;
      const facts = impact();
      beforeFile?.();
      if ("existingId" in source) {
        const places = workspaces.list({ projectId: issue.projectId });
        const workspaceId = facts.workspaceId ?? places.find((w) => w.planner)?.id;
        const open = questions
          .openDecisions(new Set(places.map((w) => w.id)))
          .find((d) => d.id === source.existingId);
        if (
          request ||
          !open ||
          (open.supervised
            ? open.supervised.versionId !== issue.versionId ||
              open.supervised.cardId !== issue.cardId
            : open.workspaceId !== workspaceId)
        )
          throw new ApiError(409, "decision_changed", "No matching open decision for this member");
        // One scope per Home ID, even when several issue keys point to it.
        const result = record(issue, open.id, open.supervised ? undefined : facts, true);
        if (!open.supervised) changed();
        return result;
      }
      if (!origin) throw new Error("Missing Project Agent workspace");
      if (request && (request.state !== "pending" || request.workspaceId !== facts.workspaceId))
        throw new ApiError(409, "question_changed", "No matching pending consultation");
      const result = file(
        issue,
        facts,
        origin,
        fallback(source.cause, source.detail),
        request?.disposition,
        source.cause,
      );
      if (request) {
        store.run(
          "UPDATE attention_project_questions SET state = 'escalated', home_id = ?, delivery_id = NULL, updated_at = ? WHERE id = ?",
          result.id,
          host.now(),
          issue.issueId,
        );
        if (request.deliveryId) agents.cancelDelivery(request.deliveryId);
      }
      changed();
      return result;
    });
  };
  function owner(id: string) {
    const row = store.get<{ linked: number }>(
      "SELECT linked FROM attention_supervised_decisions WHERE home_id = ? AND affected IS NOT NULL",
      id,
    );
    return row && (row.linked ? "linked" : "supervised");
  }
  return { decision, ensureDecision, file, owner, restoreHolds };
}
