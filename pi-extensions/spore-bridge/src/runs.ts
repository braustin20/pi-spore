/**
 * Run tools: the coordinator of a run starts, revises, cuts, merges, and declines lanes and
 * answers their questions; an agent in a lane asks its coordinator. The server checks who may call each route.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import Type, { type Static } from "typebox";
import { ApprovalAnswer } from "./cards.js";
import { type BridgeClient, type BridgeEnv, QuestionAnswer } from "./client.js";

const LaneAnswer = Type.Object({
  lane: Type.Object({ id: Type.String(), name: Type.String(), state: Type.String() }),
});

const LaneStatus = Type.Object({
  id: Type.String(),
  name: Type.String(),
  wave: Type.Integer(),
  state: Type.String(),
  workspace: Type.Optional(Type.String()),
  stage: Type.Optional(Type.String()),
  round: Type.Optional(Type.Integer()),
  blocked: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  diff: Type.Optional(Type.String()),
});
const StatusAnswer = Type.Object({
  status: Type.Object({
    runId: Type.String(),
    name: Type.String(),
    state: Type.String(),
    lanes: Type.Array(LaneStatus),
  }),
});

const text = (value: string) => [{ type: "text" as const, text: value }];

const laneLine = (lane: Static<typeof LaneStatus>) =>
  [
    `- "${lane.name}" (${lane.id}), wave ${lane.wave}, ${lane.state}`,
    ...(lane.workspace ? [`workspace "${lane.workspace}"`] : []),
    ...(lane.stage ? [`stage ${lane.stage}`] : []),
    ...(lane.round !== undefined ? [`round ${lane.round}`] : []),
    ...(lane.diff ? [`diff ${lane.diff}`] : []),
    ...(lane.message ? [`message: ${lane.message}`] : []),
    ...(lane.blocked ? [`blocked: ${lane.blocked}`] : []),
  ].join(", ");

export function registerRunTools(pi: ExtensionAPI, client: BridgeClient, env: BridgeEnv): void {
  if (!env.runRole) return;
  const runId = env.runId as string;
  pi.registerTool({
    name: "run_status",
    label: "Run status",
    description:
      "Read the state of this run and of each lane: its stage, round, diff, and why it is blocked. It changes nothing.",
    promptSnippet: "Read the state of this run and its lanes",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      const { status } = await client.call(
        StatusAnswer,
        `run-status/${runId}`,
        signal ? { signal } : {},
      );
      return {
        content: text(
          [
            `Run "${status.name}" (${status.runId}) is ${status.state}.`,
            ...status.lanes.map(laneLine),
          ].join("\n"),
        ),
        details: status,
      };
    },
  });

  if (env.runRole === "lane") {
    pi.registerTool({
      name: "ask_coordinator",
      label: "Ask the coordinator",
      description:
        "File a question for the coordinator of your run and end your turn. The answer arrives later as a new " +
        "message, maybe after a restart.",
      promptSnippet: "Ask your run's coordinator a question; the answer arrives later as a message",
      promptGuidelines: [
        "Use ask_coordinator when the brief leaves a decision open. Call it alone, as the last tool call of your turn, then stop.",
        "Write the question so you can continue the work from the answer alone.",
      ],
      parameters: Type.Object({
        question: Type.String({
          minLength: 1,
          maxLength: 4_000,
          description: "The question, with the context needed to answer it",
        }),
      }),
      async execute(toolCallId, params, signal) {
        const { question } = await client.call(QuestionAnswer, "coordinator/questions", {
          body: params,
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        });
        return {
          content: text(
            `The question is with your coordinator (question ${question.id}). Stop now. The answer arrives as a new message.`,
          ),
          details: { questionId: question.id },
          terminate: true,
        };
      },
    });
    return;
  }
  if (env.runRole !== "coordinator") return;

  /** Calls a lane route and says where the lane is. */
  const laneCall = async (
    path: string,
    body: unknown,
    receipt: string,
    signal: AbortSignal | undefined,
    verb: string,
  ) => {
    const { lane } = await client.call(LaneAnswer, path, {
      body,
      receipt,
      ...(signal ? { signal } : {}),
    });
    return { lane, summary: `Lane "${lane.name}" (${lane.id}) ${verb}; it is ${lane.state}.` };
  };

  pi.registerTool({
    name: "start_lane",
    label: "Start lane",
    description:
      "Add a lane to this run. A lane is one piece of the work, built by a pipeline in its own workspace once every " +
      "lane of a lower wave and every lane in dependsOn is merged. The brief is an artifact you wrote in this workspace.",
    promptSnippet: "Start a lane of this run from a brief artifact",
    // Pi then runs this message's tool calls one by one, so an artifacts_write before it is done first.
    executionMode: "sequential",
    promptGuidelines: [
      "A spec-only Yes, advice or pending receipt never authorizes lanes. Stay within the named action and runs. Keep independent review, all gates and separate approvals.",
      "Write each lane's brief with artifacts_write first, then call start_lane with its path.",
    ],
    parameters: Type.Object({
      name: Type.String({ minLength: 1, maxLength: 120, description: "Short lane name" }),
      brief: Type.String({ minLength: 1, description: "Artifact path of the brief" }),
      wave: Type.Integer({
        minimum: 1,
        description: "Lanes of wave 2 start after every lane of wave 1 is merged",
      }),
      dependsOn: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), { description: "Ids of lanes to wait for" }),
      ),
      cardId: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "The id of the card this lane does, from kanban_list_cards. One card per lane at most.",
        }),
      ),
      pipeline: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Pipeline id; defaults to pr-conflict for PR conflict briefs, otherwise default",
        }),
      ),
      model: Type.Optional(
        Type.String({
          pattern: "^[^\\s/]+/\\S+$",
          description: "provider/id; a model above the worker default needs the user's approval",
        }),
      ),
      bugFix: Type.Optional(
        Type.Boolean({
          description:
            "true when this lane fixes a bug someone observed. A failed gate alone is not a bug fix. Require proof of failure for that bug and success with the fix. Ask for a new regression test if no existing test reproduces it. Default: true when the lane's card has the bug label, else false",
        }),
      ),
    }),
    async execute(toolCallId, params, signal) {
      const { summary, lane } = await laneCall("lanes", params, toolCallId, signal, "was added");
      return { content: text(summary), details: { laneId: lane.id } };
    },
  });

  pi.registerTool({
    name: "revise_lane",
    label: "Revise lane",
    description:
      "Send a passed or failed lane back with a new brief (an artifact path). The lane's worker gets the brief as a " +
      "fix turn, then one fresh reviewer and the gates check it. If the worker chat is gone, the lane's full pipeline " +
      "runs again. With a model (provider/id), the lane moves to it: a fresh worker on that model runs the lane's full " +
      "pipeline in the same workspace. The model gets the same checks as a lane's model: Pi must run it, and a model " +
      "above the worker default needs the user's approval.",
    promptSnippet: "Send a lane back with a new brief",
    executionMode: "sequential",
    promptGuidelines: [
      "Use revise_lane for a small, exact change, not to investigate or recheck a failed test. Name each ask in the brief, since the reviewer checks the brief's asks.",
    ],
    parameters: Type.Object({
      laneId: Type.String({ minLength: 1 }),
      brief: Type.String({ minLength: 1, description: "Artifact path of the new brief" }),
      model: Type.Optional(
        Type.String({
          pattern: "^[^\\s/]+/\\S+$",
          description:
            "provider/id; moves the lane to this model with a fresh worker and the full pipeline. A model above the worker default needs the user's approval",
        }),
      ),
    }),
    async execute(toolCallId, params, signal) {
      const { summary, lane } = await laneCall(
        "lanes/revise",
        params,
        toolCallId,
        signal,
        "was sent back",
      );
      return { content: text(summary), details: { laneId: lane.id } };
    },
  });

  pi.registerTool({
    name: "cut_lane",
    label: "Cut lane",
    description:
      "Send leftover cuts of a passed lane to that lane's worker. It makes only those cuts, with no review, then the " +
      "gates run. The result arrives later as a message.",
    promptSnippet: "Send leftover cuts of a passed lane to its worker",
    executionMode: "sequential",
    promptGuidelines: [
      "Use cut_lane for leftover conciseness cuts on a passed lane before merge_lane: only removals or simplifications. Use revise_lane for real fixes, missing tests, or when cut_lane refuses.",
    ],
    parameters: Type.Object({
      laneId: Type.String({ minLength: 1 }),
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
      const { summary, lane } = await laneCall(
        "lanes/cut",
        params,
        toolCallId,
        signal,
        "was sent its cuts",
      );
      return { content: text(summary), details: { laneId: lane.id } };
    },
  });

  pi.registerTool({
    name: "merge_lane",
    label: "Merge lane",
    description:
      "Merge a passed lane into the run's line. pi-spore commits the merge only if the run's gates pass on the merged " +
      "tree. The result arrives later as a message.",
    promptSnippet: "Merge a passed lane into the run line; the result arrives later as a message",
    promptGuidelines: [
      "Read the lane's diff artifact before you call merge_lane. After it, stop and wait for the result message.",
    ],
    parameters: Type.Object({ laneId: Type.String({ minLength: 1 }) }),
    async execute(toolCallId, params, signal) {
      const { summary, lane } = await laneCall(
        "lanes/merge",
        params,
        toolCallId,
        signal,
        "is being merged",
      );
      return {
        content: text(`${summary} The result arrives later as a message.`),
        details: { laneId: lane.id },
      };
    },
  });

  pi.registerTool({
    name: "decline_lane",
    label: "Decline lane",
    description:
      "Drop a waiting, passed, or failed lane that will not be merged: its work was replaced by another lane or is no " +
      "longer needed. Nothing is merged or deleted: the lane's workspace and branch stay. The user reads the lane and " +
      "your reason on the run PR approval, so open_run_pr works afterwards.",
    promptSnippet: "Drop a lane that will not be merged, with the reason",
    promptGuidelines: [
      "Use decline_lane for lane work you replaced elsewhere or no longer need, and give the reason: the user sees it before the run's PR opens.",
    ],
    parameters: Type.Object({
      laneId: Type.String({ minLength: 1 }),
      reason: Type.String({
        minLength: 1,
        maxLength: 2_000,
        description: "Why the lane will not merge",
      }),
    }),
    async execute(toolCallId, params, signal) {
      const { summary, lane } = await laneCall(
        "lanes/decline",
        params,
        toolCallId,
        signal,
        "is declined",
      );
      return { content: text(summary), details: { laneId: lane.id } };
    },
  });

  pi.registerTool({
    name: "answer_lane",
    label: "Answer lane",
    description:
      "Answer a question a lane agent asked with ask_coordinator. The answer is delivered to that agent as a message.",
    promptSnippet: "Answer a lane agent's question",
    promptGuidelines: [
      "Answer from the spec. Consult ask_project_agent first for unresolved routine gaps. Wait for the result before calling answer_lane. Keep known user-only decisions direct.",
    ],
    parameters: Type.Object({
      questionId: Type.String({ minLength: 1, description: "The question id in the message" }),
      answer: Type.String({ minLength: 1, maxLength: 8_000 }),
    }),
    async execute(toolCallId, params, signal) {
      const { question } = await client.call(QuestionAnswer, "coordinator/answers", {
        body: params,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: text(`The answer to question ${question.id} was sent to the lane agent.`),
        details: { questionId: question.id },
      };
    },
  });

  pi.registerTool({
    name: "open_run_pr",
    label: "Ask to open the run's PR",
    description:
      "Ask the user to open the one PR of this run, then end your turn. Call it only when every lane is merged or " +
      "declined. One Home approval unless the user delegated this task PR and the Project Agent decides on the reviewed integration. Wait for the result.",
    promptSnippet: "Ask the user to open the run's PR once every lane is merged or declined",
    promptGuidelines: ["Call open_run_pr alone, as the last tool call of your turn, then stop."],
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 256, description: "The PR title" }),
      body: Type.String({ maxLength: 65_536, description: "The PR body: what the run built" }),
    }),
    async execute(toolCallId, params, signal) {
      const { approval } = await client.call(ApprovalAnswer, "coordinator/pr", {
        body: params,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: text(
          `The request is on the user's Home page (approval ${approval.id}: ${approval.title}). Stop now. ` +
            "The decision arrives as a new user message.",
        ),
        details: { approvalId: approval.id },
        terminate: true,
      };
    },
  });
}
