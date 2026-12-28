import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pid } from "node:process";
import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { ApiError, type Logger } from "@pi-spore/module-api";
import {
  type Agent,
  AgentModel,
  CATALOG_API,
  type ChildTranscript,
  type ContextUsage,
  type DialogAnswer,
  parse,
  type Workspace,
} from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import { Check, Clean } from "typebox/value";
import { type InspectResult, parseChildRuns, parseInspectReply } from "./child-runs.js";
import {
  agentEnv,
  modelArgs,
  SIDE_CHAT_TOOLS,
  STAGE_REVIEWER_TOOLS,
  STAGE_WORKER_TOOLS,
  WORKSPACE_CHAT_TOOLS,
} from "./launch.js";
import type { ModelCatalog } from "./model-catalog.js";
import { answerQuestion } from "./pi-question.js";
import { type PiCommand, PiProcess, PiRefusal } from "./rpc.js";
import {
  type Emit,
  PromptUnconfirmed,
  type Runtime,
  type Session,
  type SessionPrompt,
  type SessionState,
} from "./runtime.js";
import { readTranscript } from "./transcript.js";

export interface PiOptions {
  pi: PiCommand;
  url: string;
  log: Logger;
  now(): number;
  sessionsDir: string;
  startTimeoutMs: number;
  resourceArgs(cwd: string): Promise<string[]>;
  env(agent: Agent, workspace: Workspace): Promise<Record<string, string>>;
  agentDir: string;
  home: string;
  baseEnv: Readonly<Record<string, string | undefined>>;
  catalog: ModelCatalog;
  roleDefaults: NonNullable<Runtime["roleDefaults"]>;
}

/** The fields of Pi's assistant message a model call reads. Open: Pi has more, content among them. */
const AssistantCall = Type.Object({
  provider: Type.String(),
  model: Type.String(),
  timestamp: Type.Integer(),
  stopReason: Type.String(),
  usage: Type.Object({
    input: Type.Number(),
    output: Type.Number(),
    cacheRead: Type.Number(),
    cacheWrite: Type.Number(),
    reasoning: Type.Optional(Type.Number()),
    // A message with an unusable price is still a call: `priceOf` gives up on the price, never on the call.
    cost: Type.Optional(Type.Unknown()),
  }),
  durationMs: Type.Optional(Type.Number()),
  thinkingLevel: Type.Optional(Type.String()),
  errorMessage: Type.Optional(Type.String()),
});

/** Pi's dollars for a call, from `usage.cost.total`. Null when the message reports no usable price. */
const priceOf = (cost: unknown): number | null => {
  const total = (cost as { total?: unknown } | null | undefined)?.total;
  return typeof total === "number" && Number.isFinite(total) ? total : null;
};

/** The streamed deltas that count as the first token of a reply. */
const TOKEN_DELTAS = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

/**
 * The tool arguments of an agent: a workspace chat (orchestrator or planner) gets Pi's normal tools less
 * `subagents_enable`, and a stage worker gets them less `contact_supervisor`. A launch hook's tools replace them,
 * except for a planner chat, which keeps Pi's normal tools.
 */
const toolArgs = (record: Agent, tools?: readonly string[]): readonly string[] => {
  if (tools) return ["--tools", tools.join(","), "--exclude-tools", "mcp__*"];
  if (record.kind === "side") return SIDE_CHAT_TOOLS;
  if (record.kind === "stage")
    return record.role === "worker" ? STAGE_WORKER_TOOLS : STAGE_REVIEWER_TOOLS;
  return WORKSPACE_CHAT_TOOLS;
};

/** How long a transcript request waits for pi-subagents' reply. */
const INSPECT_TIMEOUT_MS = 10_000;
/** Ids go into a slash command, so they must hold no spaces or newlines. */
const CHILD_ID = /^[A-Za-z0-9:_.-]{1,200}$/;

const PiModelList = Type.Object({
  models: Type.Array(
    Type.Object({
      ...AgentModel.properties,
      api: Type.Optional(Type.String()),
      thinkingLevelMap: Type.Optional(
        Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()])),
      ),
    }),
  ),
});

const asModel = (value: unknown): AgentModel | undefined => {
  if (!Check(AgentModel, value)) return undefined;
  Clean(AgentModel, value);
  return value;
};

const asContextUsage = (value: unknown): ContextUsage | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.contextWindow !== "number") return undefined;
  return {
    tokens: typeof raw.tokens === "number" ? raw.tokens : null,
    contextWindow: raw.contextWindow,
    percent: typeof raw.percent === "number" ? raw.percent : null,
  };
};

const Message = Type.Object({ role: Type.String() });
const Acceptance = Type.Object({
  disposition: Type.Union([
    Type.Literal("started"),
    Type.Literal("queued"),
    Type.Literal("handled"),
  ]),
});
const State = Type.Object({
  sessionFile: Type.String({ minLength: 1 }),
  model: Type.Optional(Type.Unknown()),
  thinkingLevel: Type.Optional(Type.String()),
  isStreaming: Type.Optional(Type.Boolean()),
});

function piSession(session: Session): PiSession {
  if (!(session instanceof PiSession)) throw new Error("Expected a Pi session");
  return session;
}

export function piRuntime(options: PiOptions): Runtime {
  return {
    id: "pi",
    capabilities: ["bridge", "fork", "images", "queue"],
    operations: {
      stats: (session) => piSession(session).stats(),
      answerDialog: (session, answer) => piSession(session).answerDialog(answer),
      models: (session) => piSession(session).models(),
      levels: (session) => piSession(session).levels(),
      syncCatalog: (session, name) => piSession(session).syncCatalog(name),
      select: (session, provider, id, managed) => piSession(session).select(provider, id, managed),
      effort: (session, level) => piSession(session).effort(level),
      compact: (session) => piSession(session).compact(),
      commands: (session) => piSession(session).commands(),
      inspect: (session, ids) => piSession(session).inspect(ids),
    },
    roleDefaults: options.roleDefaults,
    async question(dispatch) {
      const { pi, agentDir, home, catalog, baseEnv } = options;
      const defaults = await options.roleDefaults("planner");
      return answerQuestion({ pi, agentDir, home, catalog, defaults, env: baseEnv }, dispatch);
    },
    // Pi removes a queued steer by nonempty text, even for a picture-only prompt.
    queueText: (text, images) =>
      images && !text.trim() ? (images > 1 ? "(images)" : "(image)") : text,
    async history(ref, purpose, reserved) {
      const launching = purpose === "resume" || purpose === "fork";
      if (!isAbsolute(ref) || !ref.endsWith(".jsonl"))
        throw new ApiError(409, "incompatible_session", "Expected a Pi session file");
      const transcript = await readTranscript(ref, purpose === "page", launching).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (reserved) return undefined;
        throw new ApiError(
          409,
          "session_missing",
          "Saved Pi session is missing. Restore its file before continuing.",
        );
      });
      const cwd = transcript?.cwd;
      if (purpose === "resume" && cwd && !(await stat(cwd).catch(() => undefined))) {
        throw new ApiError(
          409,
          "session_folder_missing",
          `This chat ran in ${cwd}, which no longer exists. Its history is still readable.`,
        );
      }
      return transcript;
    },
    async launch(input, emit) {
      const { agent, workspace, context, defaults, resume, fork, bridgeToken } = input;
      if (!bridgeToken) throw new Error("Missing Pi bridge token");
      const dir = join(options.sessionsDir, workspace.id);
      const args = [
        ...(await options.resourceArgs(workspace.path)),
        ...(resume
          ? ["--session", resume]
          : [...(fork ? ["--fork", fork] : []), "--session-dir", dir]),
        ...modelArgs(defaults),
        ...toolArgs(agent, context.tools),
      ];
      const env = {
        ...(await options.env(agent, workspace)),
        ...context.env,
        PI_SPORE_URL: options.url,
        PI_SPORE_SERVER_PID: String(pid),
        PI_SPORE_TOKEN: bridgeToken,
      };
      return new PiSession(options, agent.id, { cwd: workspace.path, env, args }, emit);
    },
    async probe(candidate) {
      const cwd = options.home;
      const env = agentEnv(options.baseEnv, { PI_SPORE_HOME: cwd });
      delete env.PI_SPORE_URL;
      delete env.PI_SPORE_TOKEN;
      const process = new PiProcess(options.pi, {
        cwd,
        env,
        args: [...(await options.resourceArgs(cwd)), "--no-session"],
        onEvent: () => {},
        onDialog: () => {},
        onNotice: () => {},
        onChildRuns: () => {},
        onRouterStatus: () => {},
        onInspectReply: () => {},
        onExit: () => {},
      });
      try {
        if (candidate) await process.syncCatalog(options.startTimeoutMs, "check", candidate);
        return await readModels(process, options.startTimeoutMs);
      } finally {
        await process.stop(1_000);
      }
    },
  };
}

async function readModels(process: PiProcess, timeout: number): Promise<AgentModel[]> {
  try {
    const data = await process.request("get_available_models", {}, timeout);
    const models = parse(PiModelList, data, "Pi model list")
      .models.filter((model) => model.api !== CATALOG_API)
      .map((row) => {
        if (row.reasoning !== undefined)
          row.thinkingLevels = getSupportedThinkingLevels(row as Model<Api>);
        Clean(AgentModel, row);
        return row;
      });
    return models;
  } catch (error) {
    const tail = process.stderrTail();
    throw new ApiError(
      502,
      "models_unavailable",
      `Could not list models: ${(error as Error).message}${tail ? `\n${tail}` : ""}`,
    );
  }
}

class PiSession implements Session {
  private readonly process: PiProcess;
  private readonly inspects = new Map<string, (result: InspectResult) => void>();
  private inspectCount = 1;
  private firstTokenAt?: number;
  private badModelCall = false;
  private childrenError?: string;
  private reason?: string;

  constructor(
    private readonly options: PiOptions,
    private readonly agentId: string,
    config: { cwd: string; env: Record<string, string>; args: string[] },
    private readonly emit: Emit,
  ) {
    this.process = new PiProcess(options.pi, {
      ...config,
      onEvent: (event) => this.event(event),
      onDialog: (dialog, timeoutMs) => emit({ kind: "dialog", dialog, timeoutMs }),
      onNotice: (level, message) => emit({ kind: "notice", level, message }),
      onChildRuns: (lines) => this.children(lines),
      onRouterStatus: (text) => emit({ kind: "router", text }),
      onInspectReply: (lines) => this.onInspectReply(lines),
      onExit: (code, signal) => {
        this.inspects.clear();
        const tail = this.process.stderrTail();
        emit({
          kind: "exit",
          reason: `Pi exited unexpectedly (${code !== null ? `code ${code}` : signal})${tail ? `\n${tail}` : ""}`,
        });
      },
    });
  }
  get alive() {
    return this.process.alive;
  }
  async ready(): Promise<SessionState> {
    try {
      const state = parse(
        State,
        await this.process.request("get_state", {}, this.options.startTimeoutMs),
        "Pi session state",
      );
      if (!isAbsolute(state.sessionFile) || !state.sessionFile.endsWith(".jsonl"))
        throw new Error("Expected a Pi session file");
      const model = asModel(state.model);
      const reserved = await stat(state.sessionFile).then(
        () => false,
        (error) => {
          if (error.code !== "ENOENT") throw error;
          return true;
        },
      );
      return {
        ref: state.sessionFile,
        reserved,
        ...(model && { model }),
        ...(state.thinkingLevel && { thinkingLevel: state.thinkingLevel }),
        busy: state.isStreaming === true,
      };
    } catch (error) {
      const tail = this.process.stderrTail();
      throw new Error(`Pi did not start: ${(error as Error).message}${tail ? `\n${tail}` : ""}`);
    }
  }
  async prompt({ text, images, whileBusy }: SessionPrompt) {
    try {
      const result = await this.process.request("prompt", {
        message: text,
        ...(images.length && { images }),
        streamingBehavior: whileBusy,
      });
      return parse(Acceptance, result, "Pi prompt acceptance").disposition;
    } catch (error) {
      if (error instanceof PiRefusal) throw error;
      throw new PromptUnconfirmed((error as Error).message, { cause: error });
    }
  }
  async cancel() {
    await this.process.request("abort", {}, 30_000);
  }
  stop(reason?: "startup-failed") {
    return this.process.stop(reason === "startup-failed" ? 1_000 : undefined);
  }
  answerDialog(answer: DialogAnswer) {
    this.process.answerDialog(answer);
  }
  async stats() {
    const stats = await this.process.request<{ contextUsage?: unknown }>(
      "get_session_stats",
      {},
      10_000,
    );
    return asContextUsage(stats?.contextUsage);
  }
  models() {
    return readModels(this.process, this.options.startTimeoutMs);
  }
  async levels() {
    const levels = await this.process.request<{ levels?: unknown[] }>(
      "get_available_thinking_levels",
    );
    return (levels?.levels ?? []).filter((level): level is string => typeof level === "string");
  }
  syncCatalog(name: string) {
    return this.process.syncCatalog(this.options.startTimeoutMs, "sync", name);
  }
  async select(provider: string, modelId: string, server: boolean) {
    const result = await this.process.request("set_model", { provider, modelId });
    const managed = Check(Type.Object({ api: Type.Literal(CATALOG_API) }), result);
    const model = asModel(result);
    if (!model || model.provider !== provider || model.id !== modelId || managed !== server)
      throw new ApiError(502, "model_unconfirmed", `Pi did not confirm ${provider}/${modelId}`);
    return model;
  }
  async effort(level: string) {
    await this.process.request("set_thinking_level", { level });
  }
  async compact() {
    await this.process.request("compact", {}, 600_000);
  }
  async commands() {
    const result = await this.process.request<{ commands?: unknown[] }>("get_commands");
    return (result?.commands ?? []).flatMap((raw) => {
      const command = raw as { name?: unknown; description?: unknown; source?: unknown };
      if (typeof command.name !== "string" || command.name === CATALOG_API) return [];
      return [
        {
          name: command.name,
          source: typeof command.source === "string" ? command.source : "unknown",
          ...(typeof command.description === "string" ? { description: command.description } : {}),
        },
      ];
    });
  }

  async inspect(ids: string[]): Promise<ChildTranscript> {
    if (!ids.every((value) => CHILD_ID.test(value))) {
      throw new ApiError(400, "bad_child_id", "A helper id has letters, digits, and : _ . - only");
    }
    const requestId = `spore${this.inspectCount++}`;
    let timer: NodeJS.Timeout | undefined;
    const reply = new Promise<InspectResult>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new ApiError(503, "inspect_timeout", "pi-subagents did not answer in time")),
        INSPECT_TIMEOUT_MS,
      );
      this.inspects.set(requestId, resolve);
    });
    // Nobody awaits it if the prompt below fails; the timeout must not become an unhandled rejection.
    reply.catch(() => undefined);
    try {
      // The reply may arrive before the prompt is answered; the waiter is already registered.
      await this.process.request("prompt", {
        message: `/subagents-inspect-rpc ${requestId} ${ids.join(" ")} --lines 50`,
      });
      const result = await reply;
      if (result.error) {
        const gone = result.error.code === "not_found" || result.error.code === "stale";
        throw new ApiError(
          gone ? 404 : 503,
          gone ? "child_not_found" : "inspect_failed",
          `pi-subagents: ${result.error.message}`,
        );
      }
      if (!result.transcript) throw new ApiError(503, "inspect_failed", "Empty reply");
      return result.transcript;
    } finally {
      clearTimeout(timer);
      this.inspects.delete(requestId);
    }
  }

  private children(lines: unknown) {
    let children: ReturnType<typeof parseChildRuns>;
    try {
      children = parseChildRuns(lines);
    } catch (error) {
      const message = `Helper runs are not shown: ${(error as Error).message}`;
      if (this.childrenError === message) return;
      this.childrenError = message;
      this.options.log.error("pi-subagents status not understood", {
        agent: this.agentId,
        error: (error as Error).message,
      });
      this.emit({ kind: "notice", level: "error", message });
      return;
    }
    delete this.childrenError;
    this.emit({ kind: "helpers", children });
  }

  private onInspectReply(lines: unknown): void {
    let result: InspectResult;
    try {
      result = parseInspectReply(lines);
    } catch (error) {
      this.options.log.error("pi-subagents inspect reply not understood", {
        agent: this.agentId,
        error: (error as Error).message,
      });
      return;
    }
    this.inspects.get(result.requestId)?.(result);
  }

  private event(raw: Record<string, unknown>) {
    const { message, toolCallId } = raw;
    switch (raw.type) {
      case "agent_start":
        return this.emit({ kind: "started" }, raw);
      case "agent_settled": {
        const outcome =
          raw.aborted === true || this.reason === "aborted"
            ? "cancelled"
            : this.reason === "error"
              ? "failed"
              : this.reason
                ? "completed"
                : "unknown";
        delete this.reason;
        // In Pi, aborting a run and clearing the queue are separate operations.
        return this.emit({ kind: "finished", outcome, retainsQueue: true }, raw);
      }
      case "turn_end":
        return this.emit({ kind: "step" }, raw);
      case "compaction_start": {
        const since = this.options.now();
        return this.emit({ kind: "compacting", since }, { ...raw, since });
      }
      case "compaction_end":
        return this.emit({ kind: "compacted" }, raw);
      case "queue_update":
        return this.emit(
          { kind: "queue", steering: strings(raw.steering), followUp: strings(raw.followUp) },
          raw,
        );
      case "thinking_level_changed":
        if (typeof raw.level === "string")
          return this.emit({ kind: "effort", level: raw.level }, raw);
        break;
      case "tool_execution_start":
        if (typeof toolCallId === "string" && typeof raw.toolName === "string")
          return this.emit(
            { kind: "toolStarted", id: toolCallId, name: raw.toolName, args: raw.args },
            raw,
          );
        break;
      case "tool_execution_update":
        if (typeof toolCallId === "string")
          return this.emit(
            { kind: "toolProgress", id: toolCallId, partial: raw.partialResult },
            raw,
          );
        break;
      case "tool_execution_end":
        if (typeof toolCallId === "string")
          return this.emit(
            { kind: "toolEnded", id: toolCallId, failed: raw.isError === true, result: raw.result },
            raw,
          );
        break;
      case "message_start":
        if (Check(Message, message)) {
          if (message.role === "assistant") delete this.firstTokenAt;
          return this.emit({ kind: "stream", message }, raw);
        }
        break;
      case "message_update": {
        const delta = raw.assistantMessageEvent;
        if (Check(Delta, delta)) {
          if (TOKEN_DELTAS.has(delta.type)) this.firstTokenAt ??= this.options.now();
          if (delta.type === "text_delta" && typeof delta.delta === "string")
            return this.emit({ kind: "text", chunk: delta.delta }, raw);
        }
        break;
      }
      case "message_end":
        if (Check(Message, message)) {
          // Pi flushes the reserved file with the first conversation entry, not setup changes.
          if (message.role === "user" || message.role === "assistant")
            this.emit({ kind: "historyEstablished" });
          if (message.role === "assistant") this.reportModelCall(message);
          return this.emit({ kind: "message", message }, raw);
        }
        break;
    }
    this.emit({ kind: "display" }, raw);
  }
  private reportModelCall(message: unknown): void {
    const firstTokenAt = this.firstTokenAt;
    delete this.firstTokenAt;
    let checked: Static<typeof AssistantCall>;
    try {
      checked = parse(AssistantCall, message, "Pi assistant message");
    } catch (error) {
      if (!this.badModelCall) {
        this.badModelCall = true;
        this.options.log.error("A model call is not recorded", {
          agent: this.agentId,
          error: (error as Error).message,
        });
      }
      return;
    }
    this.reason = checked.stopReason;
    const { usage } = checked;
    const cost = priceOf(usage.cost);
    this.emit({
      kind: "call",
      call: {
        provider: checked.provider,
        model: checked.model,
        ...(checked.thinkingLevel === undefined ? {} : { thinkingLevel: checked.thinkingLevel }),
        startedAt: checked.timestamp,
        ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
        endedAt:
          checked.durationMs === undefined
            ? this.options.now()
            : checked.timestamp + checked.durationMs,
        usage: {
          input: usage.input,
          output: usage.output,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
          reasoning: usage.reasoning ?? 0,
          ...(cost === null ? {} : { cost }),
        },
        stopReason: checked.stopReason,
        ...(checked.errorMessage === undefined ? {} : { errorMessage: checked.errorMessage }),
      },
    });
  }
}
const Delta = Type.Object({ type: Type.String(), delta: Type.Optional(Type.Unknown()) });
const strings = (raw: unknown): string[] => (Check(Type.Array(Type.String()), raw) ? raw : []);
