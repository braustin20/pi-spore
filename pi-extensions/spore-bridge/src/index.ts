/**
 * spore-bridge: the workbench tools of pi-spore agents. pi-spore loads it into every agent with
 * `-e`, with `PI_SPORE_URL` and an agent token in the environment. Outside pi-spore it adds nothing and says so.
 */
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { ChatTasks, ProjectQuestionReceipt } from "@pi-spore/shared";
import Type from "typebox";
import { registerArtifactTools } from "./artifacts.js";
import { registerCardTools } from "./cards.js";
import {
  BridgeClient,
  type BridgeEnv,
  bridgeEnv,
  LogAnswer,
  QuestionAnswer,
  type Run,
  RunAnswer,
} from "./client.js";
import { registerProjectCompaction } from "./compaction.js";
import { registerServerGuard } from "./guard.js";
import { registerHelperTool } from "./helpers.js";
import { registerKnowledge } from "./knowledge.js";
import { registerMemoryTools } from "./memory.js";
import { registerPipelineTools } from "./pipeline.js";
import { registerProjectPeers } from "./project-peers.js";
import { planParams, questionArtifact, registerProjectQuestionTools } from "./project-questions.js";
import { registerReportTool } from "./report.js";
import { applyRules } from "./rules.js";
import { registerRunTools } from "./runs.js";
import { registerProjectStatusTool } from "./status.js";
import { registerWorkspaceEvidence } from "./workspace-evidence.js";

/** How long one wait for a run may hold a request; the server caps it at 30 s. */
const WAIT_MS = 25_000;
const ENDED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

const text = (value: string) => [{ type: "text" as const, text: value }];

/** One option of a `select` or `multiselect` step. Same shape and limits as shared's `QuestionOption`. */
const questionOption = Type.Object(
  {
    label: Type.String({
      minLength: 1,
      maxLength: 200,
      description: "The short text the user picks",
    }),
    description: Type.Optional(
      Type.String({
        maxLength: 1_000,
        description: "What picking this option means, in Markdown",
      }),
    ),
    preview: Type.Optional(
      Type.String({
        maxLength: 4_000,
        description: "A code example or text diagram for this option, in a code block",
      }),
    ),
  },
  { additionalProperties: false },
);

const stepPrompt = Type.String({
  minLength: 1,
  maxLength: 4_000,
  description: "The question of this step, in Markdown",
});

const choiceStep = <T extends "select" | "multiselect">(type: T) =>
  Type.Object(
    {
      type: Type.Literal(type),
      prompt: stepPrompt,
      options: Type.Array(questionOption, { minItems: 2, maxItems: 8 }),
      recommended: Type.Optional(
        Type.Integer({ minimum: 0, description: "Index of the option you recommend, if any" }),
      ),
      allowOther: Type.Optional(
        Type.Boolean({ description: "Whether the user may answer in their own words" }),
      ),
    },
    { additionalProperties: false },
  );

/** One step of a multi-step question. Same shape and limits as shared's `QuestionStep`. */
const questionStep = Type.Union([
  Type.Object({ type: Type.Literal("text"), prompt: stepPrompt }, { additionalProperties: false }),
  choiceStep("select"),
  choiceStep("multiselect"),
  Type.Object(
    {
      type: Type.Literal("confirm"),
      prompt: stepPrompt,
      recommended: Type.Optional(
        Type.Boolean({ description: "The answer you recommend: true for yes, false for no" }),
      ),
    },
    { additionalProperties: false },
  ),
]);

function outcome(run: Run): string {
  if (run.status === "succeeded") return "succeeded";
  if (run.status === "failed") {
    const how =
      run.exitCode !== undefined
        ? `with exit code ${run.exitCode}`
        : (run.error ?? (run.signal ? `on ${run.signal}` : ""));
    return `failed ${how}`.trim();
  }
  if (run.status === "interrupted") return "was interrupted because the pi-spore server stopped";
  return run.status;
}

/** Starts an action, waits for it to end, and returns its outcome with the log tail. */
async function runAction(
  client: BridgeClient,
  name: string,
  receipt: string,
  signal: AbortSignal | undefined,
  onUpdate: ((message: string) => void) | undefined,
): Promise<{ run: Run; report: string }> {
  let { run } = await client.call(RunAnswer, "runs", {
    body: { action: name },
    receipt,
    ...(signal ? { signal } : {}),
  });
  onUpdate?.(`${name}: ${run.status}`);
  try {
    while (!ENDED.has(run.status)) {
      ({ run } = await client.call(RunAnswer, `runs/${run.id}?wait=${WAIT_MS}`, {
        ...(signal ? { signal } : {}),
      }));
      onUpdate?.(`${name}: ${run.status}`);
    }
  } catch (error) {
    if (signal?.aborted) {
      // The model stopped waiting; the run must not go on without anyone reading it.
      await client.call(RunAnswer, `runs/${run.id}/cancel`, { body: {} }).catch(() => undefined);
    }
    throw error;
  }
  const log = await client.call(LogAnswer, `runs/${run.id}/log`);
  const tail = log.text.trimEnd();
  const report = [
    `Action "${name}" ${outcome(run)} (run ${run.id}).`,
    tail ? `${log.truncated ? "Last part of the log" : "Log"}:\n${tail}` : "The log is empty.",
  ].join("\n");
  return { run, report };
}

export default function sporeBridge(pi: ExtensionAPI) {
  // A spawned helper may inherit the bridge token, never the parent chat's evidence key.
  const evidenceKey = process.env.PI_SPORE_EVIDENCE_KEY;
  delete process.env.PI_SPORE_EVIDENCE_KEY;
  let env: BridgeEnv;
  try {
    env = bridgeEnv(process.env);
  } catch (error) {
    const message = (error as Error).message;
    pi.on("session_start", (_event, ctx) => {
      if (ctx.hasUI) ctx.ui.notify(`${message}. Its tools are off.`, "warning");
    });
    return;
  }
  const client = new BridgeClient(env);
  registerServerGuard(pi, env);

  // pi-spore's rules replace the user's global AGENTS.md in agents.
  pi.on("before_agent_start", (event) => {
    applyRules(event.systemPromptOptions, getAgentDir(), env);
  });

  // A stage agent asks its run's asking chat (ask_orchestrator) and a lane agent asks its
  // coordinator (ask_coordinator), because only those paths hold the pipeline. Every other chat asks the user here.
  if (env.runRole !== "lane" && env.chatKind !== "stage")
    pi.registerTool({
      name: "request_human_input",
      label: "Ask the user",
      description:
        "File a question for the user on pi-spore's Home page and end your turn. The user answers when they can, " +
        "maybe hours later or after a restart; the answer arrives as a new user message. Write the question so you " +
        "can continue from the answer alone. Give choices when there are a few clear options; the user may still " +
        "answer in their own words. For several related decisions, use steps: each step is one question of type " +
        "text, select, multiselect, or confirm. Put each option's details in its description, and a code example " +
        "or a text diagram in a code block in its preview. Keep each prompt short. Pass relevant files, such as a " +
        "plan, brief, or approved visual, in artifacts for optional reading; each shows as a Read button on the " +
        "question. The prompt must remain self-contained.",
      promptSnippet:
        "Ask the user a question that waits on Home; the answer arrives later as a message",
      promptGuidelines: [
        "Use request_human_input when you need a decision or information only the user has. Call it alone, as the last tool call of your turn, then stop.",
        "If an ask_user tool is also available, use ask_user only for a quick choice while the user is watching the chat; it blocks and is lost if the process stops. Prefer request_human_input otherwise.",
        ...(env.chatKind === "worker" && !env.helper
          ? [
              "Use ask_project_agent first for unresolved routine project gaps. Keep genuine user choices, explicit user review, and PR decline feedback here. Never duplicate a pending consultation or Home question.",
            ]
          : []),
        "Ask several related decisions in one request_human_input call with steps; put each option's details in its description and a code example or text diagram in its preview.",
      ],
      parameters: Type.Object({
        homePlan: Type.Optional(
          Type.Object(
            {
              cardId: Type.String({ minLength: 1 }),
              plan: Type.Required(planParams, { additionalProperties: false }),
            },
            {
              description:
                "Legacy pre-upgrade task PR plans only: direct Home confirmation when a legacy grant requires TaskPlan/taskRuns. Omit for normal starts.",
              additionalProperties: false,
            },
          ),
        ),
        question: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4_000,
            description:
              "The question, with the context needed to answer it. Use it with `choices` and `recommended`, never with `steps`",
          }),
        ),
        choices: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
            minItems: 2,
            maxItems: 8,
            description: "Short answer options, if there are a few clear ones",
          }),
        ),
        recommended: Type.Optional(
          Type.Integer({ minimum: 0, description: "Index of the choice you recommend, if any" }),
        ),
        steps: Type.Optional(
          Type.Array(questionStep, {
            minItems: 1,
            maxItems: 6,
            description:
              "Related decisions the user answers in order, instead of `question` and `choices`",
          }),
        ),
        artifacts: Type.Optional(
          Type.Array(questionArtifact, {
            minItems: 1,
            maxItems: 6,
            description:
              "Optional artifact files for reading, such as a plan, brief, or approved visual. Each shows as a Read button; the prompt must remain self-contained",
          }),
        ),
      }),
      async execute(toolCallId, params, signal) {
        if (params.homePlan) {
          if (!evidenceKey || Object.keys(params).length !== 1)
            throw new Error("Send homePlan alone from the owning chat");
          const receipt = await client.call(ProjectQuestionReceipt, "project-questions", {
            body: { ...params.homePlan, homeOnly: true },
            evidenceKey,
            receipt: toolCallId,
            ...(signal ? { signal } : {}),
          });
          return {
            content: text(
              `Plan confirmation ${receipt.requestId}: ${receipt.state}. Wait for the Home decision.`,
            ),
            details: {
              questionId:
                receipt.state === "escalated" ? receipt.homeQuestionId : receipt.requestId,
            },
            terminate: true,
          };
        }
        const { question } = await client.call(QuestionAnswer, "questions", {
          body: {
            ...(params.question !== undefined ? { question: params.question } : {}),
            ...(params.choices ? { choices: params.choices } : {}),
            ...(params.recommended !== undefined ? { recommended: params.recommended } : {}),
            ...(params.steps ? { steps: params.steps } : {}),
            ...(params.artifacts ? { artifacts: params.artifacts } : {}),
          },
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        });
        return {
          content: text(
            `The question is on the user's Home page (question ${question.id}). Stop now. ` +
              "The answer arrives as a new user message.",
          ),
          details: { questionId: question.id },
          terminate: true,
        };
      },
    });

  // Side chats get only request_human_input and the two read-only artifact tools (the launch allowlist),
  // so the card tools and artifacts_write stay off there.
  registerCardTools(pi, client, env, evidenceKey);
  registerProjectStatusTool(pi, client, env);
  registerProjectQuestionTools(pi, client, env, evidenceKey);
  if (env.chatKind === "worker" && env.runRole !== "lane" && !env.helper) {
    pi.registerTool({
      name: "update_tasks",
      label: "Update chat tasks",
      description:
        "Optional progress display for this chat, not a gate or a source of approval. Send {} to read the current list after a restart or compaction. Send tasks to replace the entire ordered list and optional activity line; several tasks may be active. Use {tasks: []} to clear. Only coordinators can attach laneId from run_status.",
      promptSnippet: "Read or replace this chat's optional live task list",
      parameters: Type.Partial(ChatTasks, { additionalProperties: false }),
      executionMode: "sequential",
      async execute(receipt, params, signal) {
        if (!evidenceKey) throw new Error("Missing PI_SPORE_EVIDENCE_KEY; restart this chat");
        const options = { evidenceKey, ...(signal ? { signal } : {}) };
        if (!Object.keys(params).length) {
          const list = await client.call(ChatTasks, "tasks", options);
          return { content: text(JSON.stringify(list)), details: undefined };
        }
        await client.call(Type.Object({ updated: Type.Literal(true) }), "tasks", {
          ...options,
          body: params,
          receipt,
        });
        return { content: text("Tasks updated."), details: undefined };
      },
    });
  }
  if (env.chatKind === "planner" && !env.runRole && !env.helper) {
    const requireActivePlanner = registerWorkspaceEvidence(pi, client, evidenceKey);
    registerProjectCompaction(pi, requireActivePlanner);
    registerProjectPeers(pi, client, evidenceKey);
  }
  registerKnowledge(pi, client, env);
  registerMemoryTools(pi, client, env);
  registerArtifactTools(pi, client);
  registerReportTool(pi, client, env);
  registerRunTools(pi, client, env);
  registerPipelineTools(pi, client, env, evidenceKey);
  // The run coordinator starts read-only helpers and gets the capability ceiling.
  registerHelperTool(pi, env);

  pi.registerTool({
    name: "check",
    label: "Check",
    description:
      "Run the project's check action (type checks, lint, compile) in this workspace and return its result and " +
      "the end of its log.",
    promptSnippet: "Run the project's checks and get their errors",
    promptGuidelines: [
      "Run check after you change code and before you say the work is done. Fix what it reports and run check again.",
    ],
    parameters: Type.Object({}),
    async execute(toolCallId, _params, signal, onUpdate) {
      const { run, report } = await runAction(client, "check", toolCallId, signal, (message) =>
        onUpdate?.({ content: text(message), details: undefined }),
      );
      return { content: text(report), details: { runId: run.id, status: run.status } };
    },
  });

  pi.registerTool({
    name: "run_action",
    label: "Run action",
    description:
      "Run a named action from the project's .pi-spore/config.toml (for example test) in this workspace, wait " +
      "for it to end, and return its result and the end of its log. With background it returns at once.",
    promptSnippet: "Run a named project action such as test",
    promptGuidelines: [
      "Use run_action for the project's named commands (such as test) instead of guessing the command line.",
      "Use background for servers and other long runs, then stop them with stop_action.",
    ],
    parameters: Type.Object({
      name: Type.String({
        pattern: "^[a-z0-9_-]{1,64}$",
        description: "The action name, such as test",
      }),
      background: Type.Optional(
        Type.Boolean({
          description:
            "Return at once with the run id and log path instead of waiting. Stop the run with stop_action.",
        }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate) {
      if (params.background) {
        const { run } = await client.call(RunAnswer, "runs", {
          body: { action: params.name },
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        });
        return {
          content: text(
            `Action "${params.name}" started in the background (run ${run.id}, ${run.status}). ` +
              `Its log is at ${run.logPath}. Stop it with stop_action { "runId": "${run.id}" }.`,
          ),
          details: { runId: run.id, status: run.status },
        };
      }
      const { run, report } = await runAction(client, params.name, toolCallId, signal, (message) =>
        onUpdate?.({ content: text(message), details: undefined }),
      );
      return { content: text(report), details: { runId: run.id, status: run.status } };
    },
  });

  pi.registerTool({
    name: "stop_action",
    label: "Stop action",
    description:
      "Stop a run of an action that is still going, such as one started with background.",
    promptSnippet: "Stop a running action by its run id",
    parameters: Type.Object({
      runId: Type.String({ minLength: 1, description: "The run id that run_action returned" }),
    }),
    async execute(toolCallId, params, signal) {
      const { run } = await client.call(
        RunAnswer,
        `runs/${encodeURIComponent(params.runId)}/cancel`,
        { body: {}, receipt: toolCallId, ...(signal ? { signal } : {}) },
      );
      return {
        content: text(`Run ${run.id} of action "${run.action}" is ${run.status}.`),
        details: { runId: run.id, status: run.status },
      };
    },
  });
}
