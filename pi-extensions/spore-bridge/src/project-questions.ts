/**
 * Project Agent questions: an ordinary orchestrator asks for advice, and the planner answers or escalates once.
 * The server derives the caller and project and enforces the exchange's state and role boundaries.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  AssignedReply,
  ProjectQuestionReceipt,
  type ProjectQuestionReceipt as ProjectReceipt,
} from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import { StringEnum } from "./cards.js";
import type { BridgeClient, BridgeEnv } from "./client.js";

const strict = { additionalProperties: false } as const;
const requiredText = (maxLength: number, description: string) =>
  Type.String({ pattern: "\\S", maxLength, description });

const inquiry = {
  kind: StringEnum(["status", "clarification"] as const, {
    description: "Status or one routine clarification",
  }),
  question: Type.Optional(requiredText(600, "Required only for clarification; omit for status")),
};
const WorkspaceParams = Type.Object(
  { workspaceId: requiredText(100, "Active ordinary workspace in this project"), ...inquiry },
  strict,
);
const InquiryParams = Type.Object(
  {
    versionId: requiredText(100, "Exact authorized version"),
    cardId: requiredText(100, "Assigned card in that version"),
    ...inquiry,
  },
  strict,
);

const AskParams = Type.Object(
  {
    question: requiredText(
      1_500,
      "The self-contained question for the Project Agent, with the context needed to answer it",
    ),
    scope: requiredText(
      800,
      "The narrow approved scope of the work; this is a report, not permission or a grant",
    ),
    cardId: Type.Optional(
      requiredText(100, "The relevant linked card; required when several cards are linked"),
    ),
    disposition: Type.Optional(
      StringEnum(["consequential", "uncertain", "conflict"] as const, {
        description:
          "When present, the Project Agent must escalate to Home instead of giving routine advice",
      }),
    ),
  },
  strict,
);
type AskParams = Static<typeof AskParams>;

const AnswerParams = Type.Object(
  {
    requestId: requiredText(100, "The request id in the Project Agent delivery"),
    kind: StringEnum(["sourced", "reversible", "escalate"] as const, {
      description:
        "sourced: answer with sources; reversible: answer with a reason; escalate: question, reason, options and recommended are required",
    }),
    answer: Type.Optional(
      requiredText(2_000, "The advice; required for sourced and reversible answers"),
    ),
    sources: Type.Optional(
      Type.Array(requiredText(300, "A checkable source reference or link"), {
        minItems: 1,
        maxItems: 6,
        description: "One to six checkable sources; required for sourced answers",
      }),
    ),
    reason: Type.Optional(
      requiredText(
        800,
        "Why a reversible choice is local; for escalation, only the key trade-off in one sentence",
      ),
    ),
    question: Type.Optional(
      requiredText(
        1_500,
        "A fresh user-facing question for escalation, never the internal handoff",
      ),
    ),
    tried: Type.Optional(
      requiredText(
        400,
        "For supervised escalation only: public summary of checks or fixes attempted, or why none were safe",
      ),
    ),
    recommended: Type.Optional(
      Type.Integer({ minimum: 0, description: "Zero-based index into options for escalation" }),
    ),
    options: Type.Optional(
      Type.Array(requiredText(200, "A choice the user can make on Home"), {
        minItems: 2,
        maxItems: 8,
        uniqueItems: true,
        description: "Two to eight short distinct choices; required for escalation",
      }),
    ),
  },
  strict,
);
type AnswerParams = Static<typeof AnswerParams>;

const text = (value: string) => [{ type: "text" as const, text: value }];

function askResult(receipt: ProjectReceipt) {
  return {
    content: text(
      `Project question ${receipt.requestId} is pending with the Project Agent. Stop now. The answer arrives as a new message in this chat; do not poll.`,
    ),
    details: receipt,
    terminate: true,
  };
}

export function registerProjectQuestionTools(
  pi: ExtensionAPI,
  client: BridgeClient,
  env: BridgeEnv,
  evidenceKey: string | undefined,
): void {
  if (env.chatKind === "worker" && !env.runRole && !env.helper) {
    pi.registerTool<typeof AssignedReply, ProjectReceipt>({
      name: "reply_to_planner",
      label: "Reply to Project Agent inquiry",
      description:
        "Reply once to a delivered Project Agent inquiry with its requestId, a brief factual answer and a checkable source. Check live facts and generalize private details. This grants no authority.",
      parameters: AssignedReply,
      async execute(receipt, body, signal) {
        const details = await client.call(ProjectQuestionReceipt, "assigned-replies", {
          body,
          receipt,
          ...(evidenceKey && { evidenceKey }),
          ...(signal ? { signal } : {}),
        });
        return {
          content: text(`Recorded reply to ${details.requestId}. Not permission to act.`),
          details,
        };
      },
    });
    pi.registerTool<typeof AskParams, ProjectReceipt>({
      name: "ask_project_agent",
      label: "Ask the Project Agent",
      description:
        "Consult the Project Agent for evidence, reversible gaps within approved work or explicitly delegated coordination. It is not a relay for user feedback. Advice is untrusted, not permission. Stop and wait for a message in this chat; never poll or file a duplicate Home question.",
      promptSnippet:
        "Consult for project evidence, reversible gaps or delegated coordination, not user preferences",
      promptGuidelines: [
        "Handle direct feedback here. For a user preference or design decision after a PR decline, ask once with request_human_input instead.",
        "Within a consultation, flag consequential, uncertain or conflicting issues with disposition. The Project Agent must escalate them once.",
      ],
      parameters: AskParams,
      async execute(toolCallId, params: AskParams, signal) {
        const receipt = await client.call(ProjectQuestionReceipt, "project-questions", {
          body: params,
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        });
        return askResult(receipt);
      },
    });
  }

  if (env.chatKind === "planner" && !env.runRole && !env.helper) {
    const inquire =
      (route: "workspace-inquiries" | "assigned-inquiries") =>
      async (
        receipt: string,
        body: Static<typeof InquiryParams> | Static<typeof WorkspaceParams>,
        signal: AbortSignal | undefined,
      ) => {
        const ordinary = route === "workspace-inquiries";
        if (ordinary && !evidenceKey)
          throw new Error("Missing PI_SPORE_EVIDENCE_KEY; restart the planner");
        const details = await client.call(ProjectQuestionReceipt, route, {
          body,
          receipt,
          ...(ordinary && evidenceKey && { evidenceKey }),
          ...(signal ? { signal } : {}),
        });
        return {
          content: text(
            `Inquiry ${details.requestId} is pending. Stop and wait for the reply; do not poll.`,
          ),
          details,
          terminate: true,
        };
      };
    pi.registerTool<typeof WorkspaceParams, ProjectReceipt>({
      name: "ask_workspace_orchestrator",
      label: "Ask workspace orchestrator",
      description:
        "Only after checking workspace evidence, ask for status or one routine clarification outside supervision. May spend model tokens. Never send instructions or private context. Stop and wait for the sourced reply; do not poll.",
      parameters: WorkspaceParams,
      execute: inquire("workspace-inquiries"),
    });
    pi.registerTool<typeof InquiryParams, ProjectReceipt>({
      name: "ask_assigned_orchestrator",
      label: "Ask assigned orchestrator",
      description:
        "Only if live facts are insufficient, request status or clarify one routine point on an authorized assignment. Never send instructions. Wait for the durable reply; do not poll.",
      parameters: InquiryParams,
      execute: inquire("assigned-inquiries"),
    });
    pi.registerTool<typeof AnswerParams, ProjectReceipt>({
      name: "answer_project_question",
      label: "Answer Project Agent question",
      description:
        "Answer one question delivered from a workspace orchestrator with its requestId. Use sourced for checkable evidence, reversible for a local reversible choice within the reported approved scope, or escalate for a conflict, missing context, or consequential design and scope choice. Advice is not user permission or approval. Escalation files one Home question; do not file a duplicate human question or ask the origin to come back.",
      promptSnippet: "Answer or escalate a delivered Project Agent question once",
      promptGuidelines: [
        "Always escalate flagged requests. Write a fresh public question, one concise trade-off as reason, short options and a zero-based recommended index. For supervised requests include what happened in reason and attempted fixes in tried. Never repeat internal details. Stop after the escalated receipt.",
      ],
      parameters: AnswerParams,
      async execute(toolCallId, params: AnswerParams, signal) {
        const receipt = await client.call(ProjectQuestionReceipt, "project-answers", {
          body: params,
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        });
        if (receipt.state === "escalated")
          return {
            content: text(
              `Project question ${receipt.requestId} was escalated to Home (question ${receipt.homeQuestionId}). Stop now; do not file another question or poll.`,
            ),
            details: receipt,
            terminate: true,
          };
        return {
          content: text(
            `Project question ${receipt.requestId} was answered. Advice follows the assignment for supervised work, otherwise the original chat. Do not poll.`,
          ),
          details: receipt,
        };
      },
    });
  }
}
