/**
 * The pipeline tools: the orchestrator chat starts a run for one slice and answers the
 * questions its stages ask, and a stage agent outside a lane asks that chat. The server checks who may call each
 * route.
 */

import Type from "typebox";
import { type BridgeClient, type BridgeEnv, QuestionAnswer } from "./client.js";
import { TestProof } from "./report.js";
import type { Registry } from "./workbench.js";

const contributingRunIds = Type.Optional(
  Type.Array(Type.String({ minLength: 1 }), {
    uniqueItems: true,
    description:
      "Exact completed passes contributing to this comparison, separate from correction links. Include every contributing slice, not unrelated work.",
  }),
);

const PipelineRunAnswer = Type.Object({
  run: Type.Object({
    id: Type.String(),
    pipelineId: Type.String(),
    state: Type.String(),
    rootId: Type.Optional(Type.String()),
  }),
});

export function registerPipelineTools(
  pi: Registry,
  client: BridgeClient,
  env: BridgeEnv,
  evidenceKey?: string,
) {
  // A stage agent in a lane asks its coordinator with ask_coordinator instead.
  if (env.chatKind === "stage" && env.runRole !== "lane") {
    pi.registerTool({
      name: "ask_orchestrator",
      label: "Ask the orchestrator",
      description:
        "File a question for the chat that started this pipeline and end your turn. The answer arrives later as a " +
        "new message, maybe after a restart.",
      promptSnippet:
        "Ask the chat that started this pipeline; the answer arrives later as a message",
      promptGuidelines: [
        "Use ask_orchestrator when the brief leaves a decision open. Call it alone, as the last tool call of your turn, then stop.",
        "Write the question so the work can go on from the answer alone.",
      ],
      parameters: Type.Object({
        question: Type.String({
          minLength: 1,
          maxLength: 4_000,
          description: "The question, with the context needed to answer it",
        }),
      }),
      async execute(toolCallId, params, signal) {
        const { question } = await client.call(QuestionAnswer, "stage-questions", {
          body: params,
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `The question is with the chat that started this pipeline (question ${question.id}). Stop now. The answer arrives as a new message.`,
            },
          ],
          details: { questionId: question.id },
          terminate: true,
        };
      },
    });
    return;
  }
  if (env.chatKind !== "worker" || env.runRole === "lane" || env.helper) return;

  pi.registerTool({
    name: "run_deferred_gates",
    label: "Run deferred gates",
    description:
      "Run the pending checks on an unchanged revision when disputing review findings. Does not accept the findings or restart reviewers.",
    executionMode: "sequential",
    parameters: Type.Object({ run: Type.String({ minLength: 1, description: "Pipeline run id" }) }),
    async execute(toolCallId, params, signal) {
      const { run } = await client.call(
        PipelineRunAnswer,
        `pipelines/${encodeURIComponent(params.run)}/deferred-gates`,
        {
          body: {},
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        },
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `Gates started for ${run.id}. Wait for the result; do not poll.`,
          },
        ],
        details: { runId: run.id },
        terminate: !env.runRole,
      };
    },
  });
  pi.registerTool({
    name: "recheck_gate",
    label: "Recheck test",
    description:
      "Use the one shared recheck of a test that failed twice on approved work. No worker or review restarts.",
    promptSnippet: "Recheck one waiting test on the same approved revision",
    executionMode: "sequential",
    promptGuidelines: [
      "Inspect the failure read-only first. A matching failure on unchanged base is evidence only. A failed gate alone is not a bug fix. Changed work needs normal review and gates.",
    ],
    parameters: Type.Object({
      run: Type.String({ minLength: 1, description: "Pipeline run id from the waiting message" }),
      failureId: Type.String({ minLength: 1, description: "Failed retry id from that message" }),
    }),
    async execute(toolCallId, params, signal) {
      const { run } = await client.call(
        PipelineRunAnswer,
        `pipelines/${encodeURIComponent(params.run)}/recheck`,
        {
          body: { failureId: params.failureId },
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        },
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `Recheck requested for ${run.id}. Wait for the result; do not poll.`,
          },
        ],
        details: { runId: run.id },
        terminate: !env.runRole,
      };
    },
  });
  pi.registerTool({
    name: "review_task_pr",
    label: "Review task PR",
    description:
      "For a task PR grant: reuse exact complete approval or run one independent cumulative review and all gates on the clean final branch or integration. No worker, fixes, or publication. Supply name only when a legacy pre-upgrade plan requires it.",
    executionMode: "sequential",
    parameters: Type.Object({
      name: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 80,
          description: "Optional review name; required only for a legacy pre-upgrade plan",
        }),
      ),
      pipeline: Type.String({ minLength: 1 }),
      previousRunId: Type.Optional(
        Type.String({ minLength: 1, description: "Exact tip of the logical task to review again" }),
      ),
      contributingRunIds,
      brief: Type.String({
        minLength: 1,
        description: "Workspace artifact for the complete PR brief",
      }),
      tests: Type.Array(TestProof, {
        description:
          "Additional tests and proofs in this workspace. Previous worker manifests are included automatically.",
      }),
      bugFix: Type.Optional(Type.Boolean()),
    }),
    async execute(toolCallId, { tests, ...request }, signal) {
      if (!evidenceKey) throw new Error("Missing PI_SPORE_EVIDENCE_KEY; restart this chat");
      const { run } = await client.call(PipelineRunAnswer, "pipelines", {
        body: { ...request, taskReview: { tests } },
        evidenceKey,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: [
          {
            type: "text",
            text:
              run.state === "passed"
                ? `Reused full review and gates ${run.id}. No new work started. Publication still requires approval.`
                : `Review ${run.id} started. Wait for its result.`,
          },
        ],
        details: { runId: run.id, ...(run.state === "passed" && { reused: true }) },
        terminate: run.state !== "passed",
      };
    },
  });
  if (env.runRole) return;

  pi.registerTool({
    name: "stop_pipeline",
    label: "Stop pending correction",
    description:
      "End an unresolved Changes requested result without fixing or accepting it. This does not cancel an active worker or authorize publication.",
    executionMode: "sequential",
    parameters: Type.Object({
      run: Type.String({ minLength: 1, description: "The latest pass ID awaiting your decision" }),
    }),
    async execute(toolCallId, { run }, signal) {
      await client.call(PipelineRunAnswer, `pipelines/${encodeURIComponent(run)}/stop`, {
        body: {},
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: [{ type: "text", text: `Stopped ${run}. Review evidence preserved.` }],
        details: { runId: run },
      };
    },
  });
  pi.registerTool({
    name: "start_pipeline",
    label: "Start pipeline",
    description:
      "Send one slice through this workspace's pipeline. Its worker stage writes the code; reviewers and gates " +
      "check it in one pass. With review, reuse exact full approval or run independent review and gates only. " +
      "The brief is an artifact you wrote in this workspace. One run per workspace at a time. The end " +
      "comes back to this chat as a message.",
    promptSnippet: "Start a pipeline run for one slice from a brief artifact",
    // Pi then runs this message's tool calls one by one, so an artifacts_write before it is done first.
    executionMode: "sequential",
    promptGuidelines: [
      "Work within the approved scope. Write the brief with artifacts_write and call start_pipeline in the same turn. Wait for a new pass to report; do not poll. Reused approval returns immediately.",
    ],
    parameters: Type.Object({
      brief: Type.String({ minLength: 1, description: "Artifact path of the brief" }),
      contributingRunIds,
      previousRunId: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "For an intentional correction only: exact latest pass ID from the result. Keep the same pipeline to reuse its worker when available.",
        }),
      ),
      freshWorker: Type.Optional(
        Type.Boolean({
          description: "Use a fresh implementation worker for this correction, retaining history.",
        }),
      ),
      pipeline: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Pipeline id; defaults to pr-conflict for PR conflict briefs, otherwise default",
        }),
      ),
      name: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 80,
          description: "Short name of this slice, such as 'push_line tool'",
        }),
      ),
      review: Type.Optional(
        Type.Object(
          {
            tests: Type.Array(TestProof, {
              description: "All added tests and any regression proofs",
            }),
          },
          {
            description:
              "Independent review and gates only, with a cumulative brief after a PR decline",
            additionalProperties: false,
          },
        ),
      ),
      bugFix: Type.Optional(
        Type.Boolean({
          description:
            "true when this slice fixes a bug someone observed: the card has the bug label, the user reported it, or a reviewer, a gate, or a live test found it. A failed gate alone is not a bug fix. Require proof of failure for that bug and success with the fix. Ask for a new regression test if no existing test reproduces it. Default false",
        }),
      ),
    }),
    async execute(toolCallId, params, signal) {
      const { run } = await client.call(PipelineRunAnswer, "pipelines", {
        body: params,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: [
          {
            type: "text" as const,
            text:
              run.state === "passed"
                ? `Reused full review and gates ${run.id}. No new work started. Publication still requires approval.`
                : `Pipeline run ${run.id} (${run.pipelineId}) started; it is ${run.state}. Stop now. Its end arrives as a new message; do not poll.`,
          },
        ],
        details: {
          runId: run.id,
          ...(run.rootId && { rootId: run.rootId }),
          ...(run.state === "passed" && { reused: true }),
        },
        terminate: run.state !== "passed",
      };
    },
  });

  pi.registerTool({
    name: "answer_stage",
    label: "Answer stage",
    description:
      "Answer a question a pipeline stage agent asked with ask_orchestrator. The answer is delivered to that agent " +
      "as a message, and its stage goes on.",
    promptSnippet: "Answer a stage agent's question",
    promptGuidelines: [
      "Answer from the approved scope and plan. Consult ask_project_agent first for unresolved routine project gaps. Keep genuine user-only decisions on Home.",
    ],
    parameters: Type.Object({
      questionId: Type.String({ minLength: 1, description: "The question id in the message" }),
      answer: Type.String({ minLength: 1, maxLength: 8_000 }),
    }),
    async execute(toolCallId, params, signal) {
      const { question } = await client.call(QuestionAnswer, "stage-answers", {
        body: params,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: [
          {
            type: "text" as const,
            text: `The answer to question ${question.id} was sent to the stage agent; it goes on with its turn.`,
          },
        ],
        details: { questionId: question.id },
      };
    },
  });
}
