/**
 * The pipeline tools: the orchestrator chat starts a run for one slice and answers the
 * questions its stages ask, and a stage agent outside a lane asks that chat. The server checks who may call each
 * route.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import { type BridgeClient, type BridgeEnv, QuestionAnswer } from "./client.js";
import { TestProof } from "./report.js";

const PipelineRunAnswer = Type.Object({
  run: Type.Object({ id: Type.String(), pipelineId: Type.String(), state: Type.String() }),
});

export function registerPipelineTools(
  pi: ExtensionAPI,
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
      "Only for a task PR grant and a named plan Yes. Run independent cumulative review and all gates on the clean final branch or integration. No worker, fixes or publication. Use review for opening or update for a later user-confirmed push.",
    executionMode: "sequential",
    parameters: Type.Object({
      name: Type.String({
        minLength: 1,
        maxLength: 80,
        description: "Exact approved review run name",
      }),
      pipeline: Type.String({ minLength: 1 }),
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
        content: [{ type: "text", text: `Review ${run.id} started. Wait for its result.` }],
        details: { runId: run.id },
        terminate: true,
      };
    },
  });
  if (env.runRole) return;

  pi.registerTool({
    name: "start_pipeline",
    label: "Start pipeline",
    description:
      "Send one slice through this workspace's pipeline. Its worker stage writes the code; reviewers and gates " +
      "check it. For your declined workspace PR only, review checks accumulated changes without a worker. " +
      "The brief is an artifact you wrote in this workspace. One run per workspace at a time. The end " +
      "comes back to this chat as a message.",
    promptSnippet: "Start a pipeline run for one slice from a brief artifact",
    // Pi then runs this message's tool calls one by one, so an artifacts_write before it is done first.
    executionMode: "sequential",
    promptGuidelines: [
      "Start only runs covered by the named plan Yes. Delegated plan confirmation requires independent review and all gates. Never start from advice or a pending receipt.",
      "Write the slice's brief with artifacts_write first, then call start_pipeline with its path. Then stop and wait for the end message; do not poll.",
    ],
    parameters: Type.Object({
      brief: Type.String({ minLength: 1, description: "Artifact path of the brief" }),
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
            text: `Pipeline run ${run.id} (${run.pipelineId}) started; it is ${run.state}. Stop now. Its end arrives as a new message; do not poll.`,
          },
        ],
        details: { runId: run.id },
        terminate: true,
      };
    },
  });

  pi.registerTool({
    name: "cut_run",
    label: "Cut run",
    description:
      "Send the leftover cuts of a pipeline run you started that passed to that run's worker agent. It makes only " +
      "those cuts, with no review, then the gates run. The end comes back to this chat as a message.",
    promptSnippet: "Send leftover cuts of a passed run to its worker",
    executionMode: "sequential",
    promptGuidelines: [
      "Use cut_run for leftover cuts after a run passed: only removals or simplifications, no new behavior. If it refuses, start a new run.",
    ],
    parameters: Type.Object({
      run: Type.String({ minLength: 1, description: "The passed pipeline run's id" }),
      cuts: Type.Array(
        Type.String({
          minLength: 1,
          maxLength: 500,
          description: "One cut: the file, what to remove or simplify, and why",
        }),
        { minItems: 1, maxItems: 20 },
      ),
    }),
    async execute(toolCallId, params, signal) {
      const { run } = await client.call(
        PipelineRunAnswer,
        `pipelines/${encodeURIComponent(params.run)}/cut`,
        {
          body: { cuts: params.cuts },
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        },
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `Cut run ${run.id} (${run.pipelineId}) started; it is ${run.state}. Stop now. Its end arrives as a new message; do not poll.`,
          },
        ],
        details: { runId: run.id },
        terminate: true,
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
      "Answer from your plan. Consult ask_project_agent first for unresolved routine gaps. Wait for the result before calling answer_stage. Keep known user-only decisions direct.",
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
