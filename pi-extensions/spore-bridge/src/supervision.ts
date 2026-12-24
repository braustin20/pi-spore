import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  PlanCoverage,
  PlanCoverageRequest,
  ProposeSupervisionRequest,
  PublicationFeedbackReview,
  PublicationInspection,
  PullRequest,
  ResultReceipt,
  ReviewSupervisionRequest,
  SubmitNonCodeRequest,
  SupervisionApprovalReceipt,
  SupervisionApprovalRequest,
  SupervisionDraft,
  SupervisionReview,
} from "@pi-spore/shared";
import Type from "typebox";
import type { BridgeClient, BridgeEnv } from "./client.js";

const text = (value: string) => [{ type: "text" as const, text: value }];

export function registerSupervisionTools(
  pi: ExtensionAPI,
  client: BridgeClient,
  env: BridgeEnv,
): void {
  if (env.runRole || env.helper) return;
  if (env.chatKind === "worker") {
    pi.registerTool({
      name: "plan_coverage",
      label: "Check plan coverage",
      description:
        "Read this chat's live supervised plan before relying on prior consent. Null means ordinary planning and user confirmation. On denial, stop and ask the user.",
      parameters: PlanCoverageRequest,
      async execute(_toolCallId, _params, signal) {
        const plan = await client.call(
          PlanCoverage,
          "supervision/coverage",
          signal ? { signal } : {},
        );
        return {
          content: text(plan ? JSON.stringify(plan) : "No coverage. Confirm the plan on Home."),
          details: plan,
        };
      },
    });
    pi.registerTool({
      name: "review_pr_feedback",
      label: "Classify supervised PR feedback",
      description:
        "Only for a supervised feedback prompt. Classify that exact digest. Choose routine-bots only for routine bot issues with all human comments nonblocking. Hold human requests, new scope or uncertainty. Never edit from this prompt. Call alone and stop.",
      parameters: PublicationFeedbackReview,
      async execute(toolCallId, params, signal) {
        const receipt = await client.call(PublicationFeedbackReview, "supervision/feedback", {
          body: params,
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        });
        return {
          content: text("Classification recorded. Stop here."),
          details: receipt,
          terminate: true,
        };
      },
    });
    for (const create of [true, false]) {
      pi.registerTool({
        name: create ? "open_supervised_pr" : "update_supervised_pr",
        label: create ? "Open supervised PR" : "Update supervised PR",
        description:
          (create
            ? "Open the one new PR only with publication in live plan_coverage."
            : "Update only for an assigned routine PR fix, using the original PR text.") +
          " Every configured step must pass on the final revision. Without publication.policy = configured, independent review and gates are mandatory. Inspect the exact outgoing diff, text and images for scope, checks and privacy. Supply the approved repository, line, base and full base and head commit IDs. Never retry an uncertain send. Call alone and stop.",
        parameters: PublicationInspection,
        async execute(toolCallId, params, signal) {
          const { pr } = await client.call(
            Type.Object({ pr: Type.Pick(PullRequest, ["number", "url", "headId"]) }),
            create ? "workspace/pr" : "workspace/push",
            { body: params, receipt: toolCallId, ...(signal ? { signal } : {}) },
          );
          return {
            content: text(
              `${create ? "Opened" : "Updated"} PR #${pr.number} (${pr.url}). Stop here.`,
            ),
            details: pr,
            terminate: true,
          };
        },
      });
    }
    pi.registerTool({
      name: "submit_non_code_result",
      label: "Submit non-code result",
      description:
        "Submit one workspace text artifact for Home review and end your turn. Only for this chat's supervised non-code result. Never request a PR for it.",
      parameters: SubmitNonCodeRequest,
      async execute(toolCallId, params, signal) {
        const receipt = await client.call(ResultReceipt, "supervision/results", {
          body: params,
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        });
        return {
          content: text(
            `Submitted version ${receipt.version} for Home review (approval ${receipt.approvalId}). Stop and wait for the decision.`,
          ),
          details: receipt,
          terminate: true,
        };
      },
    });
  }
  if (env.chatKind !== "planner") return;

  pi.registerTool<typeof ProposeSupervisionRequest, SupervisionDraft>({
    name: "propose_supervision",
    label: "Propose supervision draft",
    description:
      "Save an immutable, inert supervision proposal for this project when the user explicitly asks. Select exact card ids or one label, with one plan per member. The draft fixes the members and records scope, checks, open decisions, pipeline choices and reasons, separate prerequisite and overlap order, independent and outside work, results, and active limit. Use full kanban records, not the current-work summary. Saving does not edit the board, request approval, start work, or grant consent; never re-expand a saved label or silently add prerequisites.",
    promptSnippet: "Save an inert supervision proposal for exact user-selected cards",
    promptGuidelines: [
      "Use only for an explicit user proposal request. Keep private notes, personal identifiers, machine details, local paths, and transcripts out of the proposal.",
      "Preserve card models. Plan a separate isolated workspace per card. Set result.base for both PR and non-code results; use null for an unresolved base.",
      "Use review_supervision to inspect the exact saved version and current changes before any future decision. An inert save is not consent.",
    ],
    parameters: ProposeSupervisionRequest,
    async execute(toolCallId, params: ProposeSupervisionRequest, signal) {
      const draft = await client.call(SupervisionDraft, "supervision/propose", {
        body: params,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: text(
          `Saved inert supervision version ${draft.versionId}. No board edit, approval, or start was made; this is not consent.\n${JSON.stringify(draft)}`,
        ),
        details: draft,
      };
    },
  });

  pi.registerTool<typeof ReviewSupervisionRequest, SupervisionReview>({
    name: "review_supervision",
    label: "Review supervision draft",
    description:
      "Read this project's latest inert supervision version, or one exact versionId. Returns the immutable saved draft beside current material changes for its fixed member ids, without re-expanding a saved label. Use it to review scope, targets, dependencies, availability, and outside progress. This read changes nothing and grants no consent or execution authority.",
    promptSnippet: "Review the latest or an exact inert supervision version",
    promptGuidelines: [
      "Show the saved version and fixed members, current changes separately from blocker progress, and any unresolved decisions or targets.",
      "A clean review is not approval. Stop for revision on material changes, missing terms or open choices.",
    ],
    parameters: ReviewSupervisionRequest,
    async execute(_toolCallId, params: ReviewSupervisionRequest, signal) {
      const review = await client.call(SupervisionReview, "supervision/review", {
        body: params,
        ...(signal ? { signal } : {}),
      });
      return {
        content: text(
          `Supervision review of version ${review.draft.versionId}; current changes are shown separately and nothing was changed. This is not consent.\n${JSON.stringify(review)}`,
        ),
        details: review,
      };
    },
  });

  pi.registerTool({
    name: "request_supervision_approval",
    label: "Request supervision approval",
    description:
      "Only when the user explicitly asks to delegate the reviewed work, file a Home approval for one exact versionId. Call alone and stop. This request does not authorize work.",
    parameters: SupervisionApprovalRequest,
    async execute(toolCallId, params, signal) {
      const receipt = await client.call(
        SupervisionApprovalReceipt,
        "supervision/request-approval",
        {
          body: params,
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        },
      );
      return {
        content: text(
          `Home approval ${receipt.approvalId} for version ${params.versionId}. This receipt is not consent. Stop now.`,
        ),
        details: receipt,
        terminate: true,
      };
    },
  });
}
