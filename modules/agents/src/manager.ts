import { stat } from "node:fs/promises";
import { join } from "node:path";
import { pid } from "node:process";
import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { type AgentTokens, ApiError, type EventHub, type Logger } from "@pi-spore/module-api";
import {
  type Agent,
  type AgentDialog,
  AgentModel,
  type AgentRole,
  type AgentStatus,
  applyPiEvent,
  CATALOG_API,
  type ChatKind,
  type ChatState,
  type ChatTurnsQuery,
  type ChildRun,
  type ChildTranscript,
  type ContextUsage,
  chatActivity,
  chatTitle,
  type DialogAnswer,
  emptyChat,
  parse,
  routedModel,
  type Workspace,
} from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import { Check, Clean } from "typebox/value";
import { cardEnvelope } from "./card-handoff.js";
import {
  type InspectResult,
  parseChildRuns,
  parseInspectReply,
  runningCount,
} from "./child-runs.js";
import type {
  AgentAttention,
  AgentChangeListener,
  AgentHandoff,
  AgentLiveState,
  DeliveryContext,
  LaunchContext,
  ModelCall,
} from "./contract.js";
import { ChatHistory } from "./history.js";
import { ChatImages } from "./images.js";
import {
  modelArgs,
  type RoleDefaults,
  SIDE_CHAT_TOOLS,
  STAGE_REVIEWER_TOOLS,
  STAGE_WORKER_TOOLS,
  WORKSPACE_CHAT_TOOLS,
  withModel,
} from "./launch.js";
import type { ModelCatalog } from "./model-catalog.js";
import { type PiCommand, PiProcess } from "./rpc.js";
import { readTranscript, type Transcript } from "./transcript.js";

interface ModelPick {
  provider: string;
  id: string;
  endpoint: string | null;
}

export interface AgentRecord {
  id: string;
  workspaceId: string;
  role: AgentRole;
  kind: ChatKind;
  /** The workspace's active worker chat, or a side chat: the chat can run. */
  active: boolean;
  title: string | null;
  /** The worker chat a side chat forks on its first start. */
  forkedFrom: string | null;
  sessionFile: string | null;
  createdAt: number;
  /** When the last run ended and the agent began to wait for the user, or null. */
  waitingSince: number | null;
  /** The user closed the chat: it is off the chat bar and Home, and never runs again. Its session file stays. */
  closed: boolean;
  /** The model a new session starts on, `provider/id`, or null for the role's default. */
  model: string | null;
  modelEndpoint: string | null;
  /** The thinking level a new session starts on, or null for the role's default. */
  thinking: string | null;
}

export interface ManagerOptions {
  catalog: ModelCatalog;
  saveEndpoint(agentId: string, endpoint: string | null): void;
  pi: PiCommand;
  events: EventHub;
  log: Logger;
  /** Where new sessions of a workspace go: `<sessionsDir>/<workspace id>/`. */
  sessionsDir: string;
  /** Launch arguments that load the user's Pi setup, for a working folder. */
  resourceArgs(cwd: string): Promise<string[]>;
  /** The model and thinking level a new session of a role starts with. */
  roleDefaults(role: string): Promise<RoleDefaults>;
  /** Environment for an agent's process. The manager adds `PI_SPORE_URL` and `PI_SPORE_TOKEN`. */
  env(agent: AgentRecord, workspace: Workspace): Promise<Record<string, string>>;
  /** What the modules' launch hooks add to one launch, merged (`addLaunchContext`). */
  launchContext(agent: Agent, workspace: Workspace): LaunchContext;
  /** The server's base URL, which spore-bridge calls. */
  url: string;
  /** Issues each process its own bridge token, revoked when the process exits. */
  tokens: AgentTokens;
  now: () => number;
  workspace(id: string): Workspace;
  saveSessionFile(agentId: string, file: string): void;
  /**
   * A model or thinking level the user picked while the chat had no session file on disk. The next new session
   * starts on it.
   */
  saveModel(agentId: string, model: string): void;
  saveThinking(agentId: string, level: string): void;
  saveWaiting(agentId: string, since: number | null): void;
  saveTitle(agentId: string, title: string): void;
  /** Called after a status, dialog, or waiting change, for Home and deliveries. */
  onChange: AgentChangeListener;
  /** Called on each assistant `message_end` with its times and token counts. */
  onModelCall(call: ModelCall): void;
  /** The error of the agent's oldest pending delivery, if any (see `Agent.deliveryError`). */
  deliveryError(agentId: string): string | undefined;
  maxLive: number;
  idleStopMs: number;
  startTimeoutMs: number;
  /** How long a model list from `availableModels()` stays valid. */
  modelsCacheMs: number;
  /** How to launch the short-lived Pi process that lists models when no chat runs. */
  probe(): Promise<{ cwd: string; env: Record<string, string>; args: string[] }>;
  /** Decoded image bytes kept in memory for pages; older images are read from session files again. */
  imageCacheBytes: number;
}

/** What the browser gets on subscribe, and the event types after it (topic `agent:<id>`). */
export type AgentEvent =
  | {
      type: "snapshot";
      agent: Agent;
      model?: AgentModel;
      thinkingLevel?: string;
      contextUsage?: ContextUsage;
      dialogs: AgentDialog[];
      chat: ChatState;
      children: ChildRun[];
    }
  | { type: "pi"; event: unknown }
  /** The agent's pi-subagents helpers changed. */
  | { type: "children"; children: ChildRun[] }
  | { type: "status"; status: AgentStatus; since: number; error?: string }
  /** The chat's title or active flag changed. */
  | { type: "agent"; agent: Agent }
  | { type: "model"; model?: AgentModel; thinkingLevel?: string }
  | { type: "stats"; contextUsage?: ContextUsage }
  | { type: "dialog"; dialog: AgentDialog }
  | { type: "dialog_closed"; dialogId: string }
  | { type: "notice"; level: string; message: string };

interface PendingPrompt {
  continuation: boolean;
  followUp: boolean;
  /** Sent while busy, or answered as queued. */
  queued: boolean;
  disposition?: string;
  message: string;
  queueLabel: string;
}

interface Live {
  record: AgentRecord;
  status: AgentStatus;
  /** When the agent entered its status. */
  since: number;
  error?: string;
  process?: PiProcess;
  /** The bridge token of the running process. */
  token?: string;
  starting?: Promise<PiProcess>;
  preparingContext?: boolean;
  stopping: boolean;
  chat: ChatState;
  /** False until the transcript has been read once, so a stopped agent's snapshot still shows its history. */
  loaded: boolean;
  loading?: Promise<void>;
  history: ChatHistory;
  sequence: number;
  model?: AgentModel;
  thinkingLevel?: string;
  contextUsage?: ContextUsage;
  /** The `turn_end` stats read that has no answer yet, so a busy run asks Pi once at a time. */
  turnStats?: Promise<void>;
  dialogs: Map<string, { dialog: AgentDialog; openedAt: number; timer?: NodeJS.Timeout }>;
  idleTimer?: NodeJS.Timeout;
  /** Background pi-subagents helpers of the running process, from its `subagent-async` widget. */
  children: ChildRun[];
  /** "Waiting for <model>" while the router holds the next request for a busy local model. */
  routerStatus?: string;
  /** What the agent waits on while idle, from `setWorkingFor`: one label per source (module id). */
  workingFor: Map<string, string>;
  /** The last payload error shown, so a broken payload that repeats every second shows one notice. */
  childrenError?: string;
  /** Waiting `/subagents-inspect-rpc` requests, by request id. */
  inspects: Map<string, (result: InspectResult) => void>;
  /**
   * One token per user prompt from just before it is sent until its run's `agent_start`: Pi may have taken it and
   * not started. A prompt that starts no run removes only its own token. `agent_start` and `agent_settled` clear all:
   * their line can come before the continuation of a prompt Pi answered "started", so a token kept there could stay.
   */
  unstarted: Set<symbol>;
  /** Prompts whose start or follow-up event has not been matched, in send order. */
  pendingPrompts: PendingPrompt[];
  /** An agent_start waiting for the user message that identifies its prompt. */
  awaitingStartMessage: boolean;
  followUpContinuations: boolean[];
  continued: boolean;
  /** Server time of the first streamed delta of the assistant message being written. */
  firstTokenAt?: number;
  /** An assistant message did not match `AssistantCall`; logged once per agent. */
  badModelCall?: boolean;
  lastStopReason?: string;
}

const canStartPrompt = (live: Live, prompt: PendingPrompt): boolean =>
  prompt.disposition !== "queued" && (!prompt.queued || live.chat.queue.followUp.length === 0);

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

/** The chat's model as `provider/id`: the one in memory, else the one stored on its row. */
const chatModel = (live: Live): string | undefined =>
  live.model ? `${live.model.provider}/${live.model.id}` : (live.record.model ?? undefined);

/** Pi's dollars for a call, from `usage.cost.total`. Null when the message reports no usable price. */
const priceOf = (cost: unknown): number | null => {
  const total = (cost as { total?: unknown } | null | undefined)?.total;
  return typeof total === "number" && Number.isFinite(total) ? total : null;
};

const isAssistant = (message: unknown): boolean =>
  (message as { role?: unknown } | undefined)?.role === "assistant";

/** The streamed deltas that count as the first token of a reply. */
const TOKEN_DELTAS = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

/**
 * Whether the agent's bridge token is read-only and its tools are an allowlist. Side chats and the reviewer stage
 * roles are. The pipeline checks their work, so they must not change files or run commands.
 */
const isReadOnly = ({ kind, role }: AgentRecord): boolean =>
  kind === "side" || (kind === "stage" && role !== "worker");

/**
 * The tool arguments of an agent: a workspace chat (orchestrator or planner) gets Pi's normal tools less
 * `subagents_enable`, and a stage worker gets them less `contact_supervisor`. A launch hook's tools replace them,
 * except for a planner chat, which keeps Pi's normal tools.
 */
const toolArgs = (record: AgentRecord, tools?: readonly string[]): readonly string[] => {
  if (tools && record.role === "planner")
    throw new Error(`A launch hook gave tools to planner chat ${record.id}`);
  if (tools) return ["--tools", tools.join(","), "--exclude-tools", "mcp__*"];
  if (record.kind === "side") return SIDE_CHAT_TOOLS;
  if (record.kind === "stage")
    return record.role === "worker" ? STAGE_WORKER_TOOLS : STAGE_REVIEWER_TOOLS;
  return WORKSPACE_CHAT_TOOLS;
};

/**
 * Whether the chat's session file is on disk. Pi reports the path when it starts and writes the file only at its
 * first assistant message, so a chat can have a path and no file yet.
 */
const hasSessionFile = async (file: string | null): Promise<boolean> =>
  file !== null && (await stat(file).catch(() => undefined)) !== undefined;

/** The labels of an agent's sources, joined in source name order so the view text does not depend on call order. */
const joinWorkingFor = (labels: Map<string, string>): string =>
  [...labels]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, label]) => label)
    .join("; ");

/** How long a transcript request waits for pi-subagents' reply. */
const INSPECT_TIMEOUT_MS = 10_000;
/** Ids go into a slash command, so they must hold no spaces or newlines. */
const CHILD_ID = /^[A-Za-z0-9:_.-]{1,200}$/;

/** The text of a message's content: a string, or the text blocks of an array. */
const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block as { type?: unknown; text?: unknown }).text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
};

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

/**
 * Runs workspace agents as `pi --mode rpc` processes: at most `maxLive` at once (others wait in order), stops idle
 * ones after `idleStopMs`, and keeps each agent's chat state for browser snapshots.
 */
/**
 * The messages Pi has written to a session file. Pi names the file before its first reply writes it, so a missing
 * file means no turn has ended yet.
 */
const writtenMessages = async (file: string | null): Promise<Transcript["messages"]> => {
  if (!file) return [];
  try {
    return (await readTranscript(file)).messages;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

/** The handoff limits: the last tool calls, the last text, and the start of each call's arguments. */
const HANDOFF_CALLS = 15;
const HANDOFF_TEXT = 1_500;
const HANDOFF_HEAD = 120;

/** A text over `limit` keeps `limit - 1` characters and ends with an ellipsis, so the reader sees it was cut. */
const cut = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

export class AgentManager {
  private readonly agents = new Map<string, Live>();
  private readonly byWorkspace = new Map<string, Set<string>>();
  private readonly waiting: (() => void)[] = [];
  private readonly images: ChatImages;
  private inspectCount = 1;
  private readonly waitingQuestions: (() => void)[] = [];
  private occupiedSlots = 0;
  private modelCache: { at: number; models: AgentModel[] } | undefined;
  private modelsInFlight: Promise<AgentModel[]> | undefined;

  constructor(private readonly options: ManagerOptions) {
    this.images = new ChatImages(options.imageCacheBytes);
  }

  /** Registers an agent the store knows about. Idempotent. */
  track(record: AgentRecord): void {
    if (!this.agents.has(record.id)) {
      const ids = this.byWorkspace.get(record.workspaceId) ?? new Set<string>();
      ids.add(record.id);
      this.byWorkspace.set(record.workspaceId, ids);
      this.agents.set(record.id, {
        record,
        status: "stopped",
        since: record.createdAt,
        stopping: false,
        chat: emptyChat(),
        loaded: false,
        history: new ChatHistory(),
        sequence: 0,
        dialogs: new Map(),
        children: [],
        workingFor: new Map(),
        inspects: new Map(),
        unstarted: new Set(),
        pendingPrompts: [],
        awaitingStartMessage: false,
        followUpContinuations: [],
        continued: false,
      });
    }
  }

  view(id: string): Agent {
    const live = this.get(id);
    const { record } = live;
    const deliveryError = this.options.deliveryError(id);
    return {
      id: record.id,
      workspaceId: record.workspaceId,
      role: record.role,
      kind: record.kind,
      active: record.active,
      ...(record.title === null ? {} : { title: record.title }),
      ...(record.forkedFrom === null ? {} : { forkedFrom: record.forkedFrom }),
      status: live.status,
      statusSince: live.since,
      ...(live.error ? { error: live.error } : {}),
      ...(deliveryError ? { deliveryError } : {}),
      ...(runningCount(live.children) > 0 ? { helpersRunning: runningCount(live.children) } : {}),
      ...(live.workingFor.size > 0 ? { workingFor: joinWorkingFor(live.workingFor) } : {}),
      ...(live.routerStatus ? { routerStatus: live.routerStatus } : {}),
      createdAt: record.createdAt,
    };
  }

  liveState(id: string): AgentLiveState {
    const live = this.get(id);
    const model = chatModel(live);
    const routed = routedModel(live.chat);
    const routedId = routed && `${routed.provider}/${routed.id}`;
    return {
      ...(model ? { model } : {}),
      ...(routedId && routedId !== model ? { routedModel: routedId } : {}),
      children: live.children,
    };
  }

  setWorkingFor(id: string, source: string, label: string | undefined): void {
    const live = this.get(id);
    if (live.workingFor.get(source) === label) return;
    if (label === undefined) live.workingFor.delete(source);
    else live.workingFor.set(source, label);
    // An open chat page follows `agent:<id>`, not `agents:list`.
    this.publish(live, { type: "agent", agent: this.view(id) });
    this.options.onChange(id, "working");
  }

  /** The error of the agent's pending delivery was set or cleared. */
  deliveryChanged(id: string): void {
    this.publish(this.get(id), { type: "agent", agent: this.view(id) });
    this.options.onChange(id, "delivery");
  }

  chatIds(workspaceId: string): Iterable<string> {
    return this.byWorkspace.get(workspaceId) ?? [];
  }

  chats(workspaceId: string): Agent[] {
    return Array.from(this.chatIds(workspaceId), (id) => this.view(id)).sort(
      (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
    );
  }

  failedOrAsking(id: string): boolean {
    const live = this.get(id);
    return live.status === "failed" || live.dialogs.size > 0;
  }

  rename(id: string, title: string): void {
    this.setTitle(this.get(id), title);
  }

  /**
   * Makes a chat able to run or turns it into read-only history. Turning it off stops its process first,
   * and clears what Home shows about it: a failure or a reply waiting for the user. The caller writes the store.
   */
  async setActive(id: string, active: boolean): Promise<void> {
    const live = this.get(id);
    if (live.record.active === active) return;
    live.record.active = active;
    if (!active) {
      await this.stop(id);
      this.setWaiting(live, null);
      if (live.status === "failed") this.setStatus(live, "stopped");
    }
    this.publishChat(live);
  }

  isClosed(id: string): boolean {
    return this.get(id).record.closed;
  }

  /**
   * Closes a chat for good: it stops, and Home forgets it. Other modules may still hold its id, so it
   * stays known. The caller writes the store and has checked that the chat is not working.
   */
  async close(id: string): Promise<void> {
    const live = this.get(id);
    live.record.closed = true;
    live.record.active = false;
    await this.stop(id);
    this.setWaiting(live, null);
    if (live.status === "failed") this.setStatus(live, "stopped");
    this.publishChat(live);
  }

  /**
   * Deletes a chat from memory for retention: it stops, drops its caches, and pages forget it. The caller
   * deletes the store rows and files. Unlike `close`, the id answers 404 afterwards.
   */
  async forget(id: string): Promise<void> {
    const live = this.get(id);
    await this.stop(id);
    for (const dialogId of [...live.dialogs.keys()]) this.closeDialog(live, dialogId);
    this.agents.delete(id);
    const ids = this.byWorkspace.get(live.record.workspaceId);
    ids?.delete(id);
    if (!ids?.size) this.byWorkspace.delete(live.record.workspaceId);
    this.images.forget(id);
    this.options.events.publish("agents:list", { type: "removed", id });
  }

  attention(ids: Iterable<string> = this.agents.keys()): AgentAttention[] {
    return Array.from(ids, (id) => this.agents.get(id))
      .filter((live): live is Live => !!live && !live.record.closed)
      .map((live) => {
        // A question beats the last step: it is what stops the run.
        const activity = live.dialogs.size > 0 ? "Asked a question" : chatActivity(live.chat);
        return {
          agent: this.view(live.record.id),
          since: live.since,
          dialogs: [...live.dialogs.values()].map(({ dialog, openedAt }) => ({ dialog, openedAt })),
          ...(live.record.waitingSince === null ? {} : { waitingSince: live.record.waitingSince }),
          ...(activity === undefined ? {} : { activity }),
        };
      });
  }

  /**
   * The agent no longer waits for the user on Home: the user has seen its last reply, or a message is queued for it.
   */
  seen(id: string): void {
    this.setWaiting(this.get(id), null);
  }

  /** The first events of a chat subscription. Opening the chat counts as seeing the agent's last reply. */
  async snapshot(id: string): Promise<AgentEvent[]> {
    const live = this.get(id);
    await this.loadHistory(live);
    this.setWaiting(live, null);
    return [this.snapshotEvent(live)];
  }

  private async readRecent(id: string) {
    const live = this.get(id);
    await this.loadHistory(live, true);
    return this.get(id);
  }

  async recentSnapshot(id: string) {
    const live = await this.readRecent(id);
    this.setWaiting(live, null);
    return [this.recentEvent(live, this.snapshotEvent(live))];
  }

  async historyPage(id: string, before: string) {
    return (await this.readRecent(id)).history.page(before);
  }

  async turns(id: string, query: ChatTurnsQuery) {
    return (await this.readRecent(id)).history.turns(query);
  }

  private snapshotEvent(live: Live): AgentEvent {
    return {
      type: "snapshot",
      agent: this.view(live.record.id),
      ...(live.model ? { model: live.model } : {}),
      ...(live.thinkingLevel ? { thinkingLevel: live.thinkingLevel } : {}),
      ...(live.contextUsage ? { contextUsage: live.contextUsage } : {}),
      dialogs: [...live.dialogs.values()].map((entry) => entry.dialog),
      chat: live.chat,
      children: live.children,
    };
  }

  /**
   * Sends a user message, with images as Pi `ImageContent` blocks. While the agent works it goes in as `whileBusy`
   * (default steer).
   */
  async prompt(
    id: string,
    message: string,
    whileBusy: "steer" | "followUp" = "steer",
    images: readonly { type: "image"; data: string; mimeType: string }[] = [],
    prepare?: (workspace: Workspace) => Promise<DeliveryContext>,
    continuation = false,
    beforeDispatch?: () => void,
  ) {
    const live = this.get(id);
    let process: PiProcess;
    let context: DeliveryContext | undefined;
    // A waiting agent must not evict this process while the delivery reads its sources.
    if (prepare) live.preparingContext = true;
    try {
      process = await this.ensureRunning(live);
      this.clearIdle(live);
      if (prepare) {
        context = await prepare(this.options.workspace(live.record.workspaceId));
        if (context.text === undefined) {
          return { disposition: "skipped", commit: context.commit };
        }
        this.assertCanRun(live);
        if (this.options.workspace(live.record.workspaceId).state !== "active") {
          throw new Error("Workspace no longer active");
        }
      }
    } finally {
      if (prepare) {
        delete live.preparingContext;
        if (context?.text === undefined) this.armIdle(live);
      }
    }
    if (beforeDispatch) {
      try {
        beforeDispatch();
      } catch (error) {
        this.armIdle(live);
        throw error;
      }
    }
    this.setWaiting(live, null);
    if (live.record.title === null) {
      const card = context && cardEnvelope(message);
      this.setTitle(live, chatTitle(card?.title ?? message));
    }
    // Pi 1.5.0 removes a queued steer on delivery by its text, and only when that text is not empty
    // (`@earendil-works/pi-coding-agent/dist/core/agent-session.js` ~746), so a picture-only steer stays queued
    // forever. A placeholder text works around it; drop this once Pi removes empty queue entries too. Only a queued
    // message gets it, so a picture-only first message keeps its empty text and the chat stays untitled.
    const queue = live.chat.busy || live.chat.compactingSince !== undefined;
    const piMessage =
      queue && images.length > 0 && message.trim() === ""
        ? `(${images.length > 1 ? "images" : "image"})`
        : message;
    const fields = {
      message: context ? `${piMessage}\n\n${context.text}` : piMessage,
      ...(images.length > 0 ? { images } : {}),
      ...(queue ? { streamingBehavior: whileBusy } : {}),
    };
    const token = Symbol("prompt");
    const pending: PendingPrompt = {
      continuation,
      followUp: whileBusy === "followUp",
      queued: queue,
      message: fields.message,
      queueLabel:
        images.length > 0 ? `${fields.message} [${images.length} images]` : fields.message,
    };
    live.pendingPrompts.push(pending);
    live.unstarted.add(token);
    let result: { disposition?: string } | undefined;
    try {
      result = await process.request<{ disposition?: string }>("prompt", fields);
    } catch (error) {
      const index = live.pendingPrompts.indexOf(pending);
      if (index >= 0) live.pendingPrompts.splice(index, 1);
      live.unstarted.delete(token);
      this.armIdle(live);
      throw error;
    }
    const disposition = result?.disposition ?? "started";
    if (live.pendingPrompts.includes(pending)) {
      pending.disposition = disposition;
      if (disposition === "started") pending.queued = false;
      if (disposition === "queued" && whileBusy === "followUp") pending.queued = true;
    }
    // A queued follow-up still needs its queue event to receive its own attribution.
    if (disposition !== "started" && (disposition !== "queued" || whileBusy !== "followUp")) {
      const index = live.pendingPrompts.indexOf(pending);
      if (index >= 0) live.pendingPrompts.splice(index, 1);
    }
    // Only a started run sends the `agent_start` that clears it; a command or a queued message never does.
    if (disposition !== "started") live.unstarted.delete(token);
    if (!continuation) return { disposition, commit: context?.commit };
    return {
      disposition,
      commit: () => {
        context?.commit?.();
        // Pi can settle in the same RPC batch as its acknowledgment, before the delivery commits.
        if (!live.unstarted.size && (live.status === "idle" || live.status === "failed"))
          this.options.onChange(id, "delivery-ended");
      },
    };
  }

  /**
   * The bytes of an image this chat has shown, by its ref. From memory, or else from the session file.
   * Undefined for a ref the chat never showed.
   */
  async image(id: string, ref: string): Promise<{ mimeType: string; bytes: Buffer } | undefined> {
    const live = this.get(id);
    await this.loadHistory(live);
    if (!this.images.knows(id, ref)) return undefined;
    const file = live.record.sessionFile;
    return this.images.read(ref, async () => (file ? (await readTranscript(file)).messages : []));
  }

  async abort(id: string): Promise<void> {
    const live = this.get(id);
    if (live.process?.alive) await live.process.request("abort", {}, 30_000);
  }

  roleDefaults(role: string): Promise<RoleDefaults> {
    return this.options.roleDefaults(role);
  }

  /**
   * The physical models Pi recorded on the agent's assistant messages (a virtual model such as `spore/auto` answers
   * through another one), in first-seen order. The session file is the record, so this works for a stopped
   * agent too.
   */
  async modelsUsed(id: string): Promise<string[]> {
    const used = new Set<string>();
    for (const message of await writtenMessages(this.get(id).record.sessionFile)) {
      if (
        message.role === "assistant" &&
        typeof message.provider === "string" &&
        typeof message.model === "string"
      ) {
        used.add(`${message.provider}/${message.model}`);
      }
    }
    return [...used];
  }

  async turnError(id: string): Promise<{ error: string; provider?: string } | undefined> {
    const { status, error, record, unstarted } = this.get(id);
    if (status === "failed") return error === undefined ? undefined : { error };
    if (status === "busy" || status === "starting" || status === "waiting") return undefined;
    const refused = this.options.deliveryError(id);
    if (refused !== undefined) return { error: refused };
    // A prompt Pi took but has not started is a new run, so the last one's failure no longer counts. A refused
    // message still waits, so its error counts even then.
    if (unstarted.size > 0) return undefined;
    const last = (await writtenMessages(record.sessionFile)).findLast(
      (message) => message.role === "assistant",
    );
    if (last?.stopReason !== "error") return undefined;
    return {
      error:
        typeof last.errorMessage === "string" ? last.errorMessage : "the model returned an error",
      ...(typeof last.provider === "string" ? { provider: last.provider } : {}),
    };
  }

  /** True when the agent is idle and its last assistant message ended on its own; see `Agents.endedRun`. */
  async endedRun(id: string): Promise<boolean> {
    const live = this.get(id);
    const last = (await writtenMessages(live.record.sessionFile)).findLast(
      (message) => message.role === "assistant",
    );
    return (
      live.status === "idle" &&
      live.unstarted.size === 0 &&
      last !== undefined &&
      last.stopReason !== "error" &&
      last.stopReason !== "aborted"
    );
  }

  /** What a fresh agent needs to pick up this agent's work; see `Agents.handoff`. Never reads tool results. */
  async handoff(id: string): Promise<AgentHandoff> {
    const { record } = this.get(id);
    const calls: { name: string; head: string }[] = [];
    let lastText: string | undefined;
    for (const message of await writtenMessages(record.sessionFile)) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      const blocks = message.content as Record<string, unknown>[];
      for (const block of blocks) {
        if (block.type === "toolCall") {
          // JSON.stringify writes no line break, so its whole text is the first line.
          const args = JSON.stringify(block.arguments ?? {});
          calls.push({ name: String(block.name ?? ""), head: cut(args, HANDOFF_HEAD) });
        }
      }
      const text = blocks
        .filter((block) => block.type === "text")
        .map((block) => String(block.text ?? ""))
        .join("\n");
      if (text.trim() !== "") lastText = cut(text, HANDOFF_TEXT);
    }
    return {
      ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
      ...(lastText === undefined ? {} : { lastText }),
      toolCalls: calls.slice(-HANDOFF_CALLS),
    };
  }

  private async applyModel(
    live: Live,
    process: PiProcess,
    { provider, id: modelId, endpoint }: ModelPick,
  ) {
    const ref = `${provider}/${modelId}`;
    const { catalog } = this.options;
    const server = catalog.selection(ref);
    if ((server?.endpoint ?? null) !== endpoint)
      throw new ApiError(409, "server_replaced", "Model server changed. Start a new chat.");
    if (server) {
      const idle = () => !live.chat.busy && !live.unstarted.size && live.status !== "busy";
      if (!idle()) throw new ApiError(409, "agent_busy", "Retry when Pi is idle");
      const generation = await process.syncCatalog(
        this.options.startTimeoutMs,
        "sync",
        server.name,
      );
      if (!idle() || generation !== catalog.list().generation || catalog.selection(ref) !== server)
        throw new ApiError(
          409,
          "catalog_changed",
          "Models changed. Refresh and retry when Pi is idle.",
        );
    }
    const result = await process.request("set_model", { provider, modelId });
    const managed = Check(Type.Object({ api: Type.Literal(CATALOG_API) }), result);
    const model = asModel(result);
    if (!model || model.provider !== provider || model.id !== modelId || managed !== !!server)
      throw new ApiError(502, "model_unconfirmed", `Pi did not confirm ${ref}`);
    if (live.record.modelEndpoint !== endpoint) {
      live.record.modelEndpoint = endpoint;
      this.options.saveEndpoint(live.record.id, endpoint);
    }
    return model;
  }

  async setModel(id: string, provider: string, modelId: string): Promise<AgentModel | undefined> {
    const live = this.get(id);
    // The pipeline judges a stage by the model it ran on, so the model is fixed at creation.
    if (live.record.kind === "stage") {
      throw new ApiError(
        409,
        "stage_model_fixed",
        "A pipeline stage keeps the model it started with",
      );
    }
    const endpoint = this.options.catalog.selection(`${provider}/${modelId}`)?.endpoint ?? null;
    const pick = { provider, id: modelId, endpoint };
    const replacing = !live.process?.alive && !live.starting && !!live.record.modelEndpoint;
    const process = await this.ensureRunning(live, replacing ? pick : undefined);
    if (!replacing) live.model = await this.applyModel(live, process, pick);
    // With no session file yet, the next launch starts a new session on the role default, so keep the pick on the
    // row. A resumed session carries its own model.
    if (!(await hasSessionFile(live.record.sessionFile))) {
      live.record.model = `${provider}/${modelId}`;
      this.options.saveModel(live.record.id, live.record.model);
    }
    this.publishModel(live);
    return live.model;
  }

  async setThinking(id: string, level: string): Promise<void> {
    const live = this.get(id);
    await (await this.ensureRunning(live)).request("set_thinking_level", { level });
    // Pi can clamp a request. Its change event precedes the RPC response and carries the actual level.
    if (live.thinkingLevel !== level) {
      throw new ApiError(409, "thinking_unconfirmed", `Pi did not apply effort ${level}`);
    }
    if (!(await hasSessionFile(live.record.sessionFile))) {
      live.record.thinking = level;
      this.options.saveThinking(live.record.id, level);
    }
    this.publishModel(live);
  }

  async compact(id: string): Promise<void> {
    const live = this.get(id);
    await (await this.ensureRunning(live)).request("compact", {}, 600_000);
    await this.refreshStats(live);
  }

  async models(id: string): Promise<{ models: AgentModel[]; thinkingLevels: string[] }> {
    const live = this.get(id);
    if (live.record.modelEndpoint && !live.process?.alive) {
      // A stopped chat can choose a replacement even if its last model can no longer start.
      return { models: await this.availableModels(), thinkingLevels: ["off"] };
    }
    const process = await this.ensureRunning(live);
    const [models, levels] = await Promise.all([
      this.readModels(process),
      process.request<{ levels?: unknown[] }>("get_available_thinking_levels"),
    ]);
    return {
      models: this.options.catalog.project(models),
      thinkingLevels: (levels?.levels ?? []).filter(
        (level): level is string => typeof level === "string",
      ),
    };
  }

  async commands(id: string): Promise<{ name: string; description?: string; source: string }[]> {
    const process = await this.ensureRunning(this.get(id));
    const result = await process.request<{ commands?: unknown[] }>("get_commands");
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

  answerDialog(id: string, answer: DialogAnswer): void {
    const live = this.get(id);
    const entry = live.dialogs.get(answer.dialogId);
    if (!entry || !live.process?.alive) {
      throw new ApiError(409, "dialog_gone", "That dialog is no longer waiting for an answer");
    }
    live.process.answerDialog(answer);
    this.closeDialog(live, answer.dialogId);
  }

  /** Stops the agent's process. Its session file keeps the conversation. */
  async stop(id: string): Promise<void> {
    const live = this.agents.get(id);
    if (!live) return;
    this.clearIdle(live);
    const process =
      live.process ?? (live.starting ? await live.starting.catch(() => undefined) : undefined);
    if (!process?.alive) return;
    live.stopping = true;
    await process.stop();
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.agents.keys()].map((id) => this.stop(id)));
  }

  liveCount(): number {
    return this.occupiedSlots;
  }

  /**
   * The models Pi offers, with no chat needed. Cached, and one process at a time. An agent that blocks on
   * this call (a bridge request) passes its id as `callerAgentId`. If its process runs, that process answers: a probe
   * would wait for a slot that the caller itself holds, and a lent slot would break `maxLive`.
   */
  async availableModels(callerAgentId?: string): Promise<AgentModel[]> {
    const { catalog } = this.options;
    const cached = this.modelCache;
    if (cached && this.options.now() - cached.at < this.options.modelsCacheMs)
      return catalog.project(cached.models);
    const caller =
      callerAgentId === undefined ? undefined : this.agents.get(callerAgentId)?.process;
    if (caller?.alive) return catalog.project(await this.readModels(caller));
    this.modelsInFlight ??= this.probeModels().finally(() => {
      this.modelsInFlight = undefined;
    });
    return catalog.project(await this.modelsInFlight);
  }

  /** Asks a Pi process for its model list and caches the answer. */
  private async readModels(process: PiProcess): Promise<AgentModel[]> {
    try {
      const data = await process.request("get_available_models", {}, this.options.startTimeoutMs);
      const models = parse(PiModelList, data, "Pi model list")
        .models.filter((model) => model.api !== CATALOG_API)
        .map((row) => {
          if (row.reasoning !== undefined)
            row.thinkingLevels = getSupportedThinkingLevels(row as Model<Api>);
          Clean(AgentModel, row);
          return row;
        });
      this.options.catalog.releaseManualNames(models);
      this.modelCache = { at: this.options.now(), models };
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

  async withQuestionSlot(run: () => Promise<string>): Promise<string> {
    await this.acquireSlot(undefined, true);
    try {
      return await run();
    } finally {
      this.releaseSlot();
    }
  }

  async probeModels(candidate?: string): Promise<AgentModel[]> {
    await this.acquireSlot();
    try {
      const { cwd, env, args } = await this.options.probe();
      const process = new PiProcess(this.options.pi, {
        cwd,
        env,
        args,
        onEvent: () => {},
        onDialog: () => {},
        onNotice: () => {},
        onChildRuns: () => {},
        onRouterStatus: () => {},
        onInspectReply: () => {},
        onExit: () => {},
      });
      try {
        if (candidate) await process.syncCatalog(this.options.startTimeoutMs, "check", candidate);
        return await this.readModels(process);
      } finally {
        await process.stop(1_000);
      }
    } finally {
      this.releaseSlot();
    }
  }

  /**
   * Background helpers that hold a runner process. They count against `maxLive` with the agent processes.
   */
  runningChildren(): number {
    let count = 0;
    for (const live of this.agents.values()) count += runningCount(live.children);
    return count;
  }

  /**
   * What a helper's agent did, read from the agent's process with pi-subagents' `/subagents-inspect-rpc`. `childId`
   * picks one step of a run with several.
   */
  async childTranscript(id: string, runId: string, childId?: string): Promise<ChildTranscript> {
    const ids = childId === undefined ? [runId] : [runId, childId];
    if (!ids.every((value) => CHILD_ID.test(value))) {
      throw new ApiError(400, "bad_child_id", "A helper id has letters, digits, and : _ . - only");
    }
    const live = this.get(id);
    // Helpers are listed only while their agent's process runs (they are cleared when it exits).
    const process = live.process;
    if (!process?.alive || !live.children.some((run) => run.id === runId)) {
      throw new ApiError(404, "child_not_found", "This agent has no helper run with that id");
    }
    const requestId = `spore${this.inspectCount++}`;
    let timer: NodeJS.Timeout | undefined;
    const reply = new Promise<InspectResult>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new ApiError(503, "inspect_timeout", "pi-subagents did not answer in time")),
        INSPECT_TIMEOUT_MS,
      );
      live.inspects.set(requestId, resolve);
    });
    // Nobody awaits it if the prompt below fails; the timeout must not become an unhandled rejection.
    reply.catch(() => undefined);
    try {
      // The reply may arrive before the prompt is answered; the waiter is already registered.
      await process.request("prompt", {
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
      live.inspects.delete(requestId);
    }
  }

  private get(id: string): Live {
    const live = this.agents.get(id);
    if (!live) throw new ApiError(404, "agent_not_found", `No agent ${id}`);
    return live;
  }

  private publish(live: Live, event: AgentEvent): void {
    this.options.events.publish(`agent:${live.record.id}`, event);
    this.publishRecent(live, event);
  }

  private publishRecent(live: Live, event: AgentEvent): void {
    live.sequence++;
    this.options.events.publish(`agent-recent:${live.record.id}`, this.recentEvent(live, event));
  }

  private recentEvent(live: Live, event: AgentEvent) {
    const { sequence } = live;
    if (event.type === "snapshot") {
      const { messages, ...history } = live.history.page();
      return { ...event, sequence, chat: { ...event.chat, messages }, history };
    }
    if (event.type === "pi") {
      // A run ending can echo every message. An entry notification can contain a raw session record.
      const raw = event.event as Record<string, unknown>;
      const { messages: _messages, entry: _entry, ...pi } = raw;
      const history = live.history.onPi(raw);
      if (pi.type === "compaction_end") delete pi.result;
      return { type: "pi", sequence, event: pi, ...(history ? { history } : {}) };
    }
    return { ...event, sequence };
  }

  private setStatus(
    live: Live,
    status: AgentStatus,
    error?: string,
    settled?: "reported" | "continued" | "failed",
  ): void {
    // Pi sends `agent_start` again inside one run when it retries or compacts and continues. The work has not
    // restarted, so the chat keeps counting from the time it went busy.
    if (live.status !== status) live.since = this.options.now();
    live.status = status;
    if (error === undefined) delete live.error;
    else live.error = error;
    this.publish(live, {
      type: "status",
      status,
      since: live.since,
      ...(error === undefined ? {} : { error }),
    });
    this.options.onChange(live.record.id, "status", settled);
  }

  private setWaiting(live: Live, since: number | null): void {
    if (live.record.waitingSince === since) return;
    live.record.waitingSince = since;
    this.options.saveWaiting(live.record.id, since);
    this.options.onChange(live.record.id, "waiting");
  }

  private setTitle(live: Live, title: string): void {
    if (!title || live.record.title === title) return;
    live.record.title = title;
    this.options.saveTitle(live.record.id, title);
    this.publishChat(live);
  }

  private publishChat(live: Live): void {
    this.publish(live, { type: "agent", agent: this.view(live.record.id) });
    this.options.onChange(live.record.id, "chat");
  }

  private publishModel(live: Live): void {
    this.publish(live, {
      type: "model",
      ...(live.model ? { model: live.model } : {}),
      ...(live.thinkingLevel ? { thinkingLevel: live.thinkingLevel } : {}),
    });
  }

  /**
   * Reads what a stopped agent's page needs: its history from the session file, and the model it will run with
   * (the session's last selection, else the role default), so the page shows it before Pi starts.
   */
  private async loadHistory(live: Live, refresh = false): Promise<void> {
    if (live.loading) return live.loading;
    if (live.loaded && (!refresh || !live.record.sessionFile)) return;
    live.loading = this.readHistory(live).finally(() => {
      delete live.loading;
    });
    return live.loading;
  }

  private async readHistory(live: Live): Promise<void> {
    if (live.record.sessionFile) {
      let transcript: Transcript;
      try {
        transcript = await readTranscript(live.record.sessionFile, true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        transcript = { cwd: undefined, messages: [], branch: [] };
      }
      this.get(live.record.id);
      const history = this.images.strip(live.record.id, transcript.messages);
      const changed = live.history.reconcile(
        transcript.branch,
        history,
        live.loaded && !!live.process,
      );
      if (live.loaded) {
        if (changed) this.publishRecent(live, this.snapshotEvent(live));
        return;
      }
      // Live events may have arrived already; keep them after the history.
      const { messages } = [...history, ...live.chat.messages].reduce(
        (chat, message) => applyPiEvent(chat, { type: "message_end", message }),
        emptyChat(),
      );
      live.chat = { ...live.chat, messages };
      if (!live.model && transcript.model) live.model = transcript.model;
      if (!live.thinkingLevel && transcript.thinkingLevel)
        live.thinkingLevel = transcript.thinkingLevel;
      // Chats from before titles existed. A side chat's history starts with its worker's messages, so it is left
      // to its own first message.
      const first = transcript.messages.find((message) => message.role === "user");
      if (live.record.title === null && live.record.forkedFrom === null && first)
        this.setTitle(live, chatTitle(textOf(first.content)));
    }
    if (!live.model || !live.thinkingLevel) {
      const workspace = this.options.workspace(live.record.workspaceId);
      const defaults = await this.newSessionDefaults(
        live,
        this.options.launchContext(this.view(live.record.id), workspace),
      );
      if (!live.model && defaults.provider && defaults.modelId) {
        live.model = { provider: defaults.provider, id: defaults.modelId };
      }
      if (!live.thinkingLevel && defaults.thinking) live.thinkingLevel = defaults.thinking;
    }
    live.loaded = true;
  }

  private ensureRunning(live: Live, replacement?: ModelPick): Promise<PiProcess> {
    if (live.starting) return live.starting;
    if (live.process?.alive) return Promise.resolve(live.process);
    try {
      this.assertCanRun(live);
    } catch (error) {
      return Promise.reject(error);
    }
    live.starting = this.start(live, replacement).finally(() => {
      delete live.starting;
      if (!live.process) this.releaseSlot();
    });
    return live.starting;
  }

  /** Only an active chat runs, and never two worker processes in one workspace. */
  private assertCanRun(live: Live): void {
    const { record } = live;
    if (!record.active) {
      throw new ApiError(
        409,
        "chat_inactive",
        "This is an older orchestrator chat. It is read-only until you make it active again.",
      );
    }
    if (record.kind !== "worker") return;
    for (const other of this.agents.values()) {
      if (
        other !== live &&
        other.record.workspaceId === record.workspaceId &&
        other.record.kind === "worker" &&
        (other.process?.alive || other.starting)
      ) {
        throw new ApiError(
          409,
          "worker_running",
          "Another orchestrator chat of this workspace is still running. Stop it first.",
        );
      }
    }
  }

  /** Background questions never evict a chat. Reserve every slot before yielding. */
  private async acquireSlot(live?: Live, quiet = false): Promise<void> {
    while (this.occupiedSlots + this.runningChildren() >= this.options.maxLive) {
      if (live && live.status !== "waiting") this.setStatus(live, "waiting");
      const queue = quiet ? this.waitingQuestions : this.waiting;
      const turn = new Promise<void>((resolve) => queue.push(resolve));
      if (!quiet) this.evictIdle();
      await turn;
    }
    this.occupiedSlots++;
  }

  private releaseSlot(): void {
    this.occupiedSlots--;
    this.wakeNext();
  }

  private wakeNext(): void {
    (this.waiting.shift() ?? this.waitingQuestions.shift())?.();
  }

  private async start(live: Live, replacement?: ModelPick): Promise<PiProcess> {
    await this.acquireSlot(live);
    const { record } = live;
    const workspace = this.options.workspace(record.workspaceId);
    // The chat may have been switched off while it waited for a slot.
    this.assertCanRun(live);
    if (workspace.state !== "active") {
      throw new ApiError(
        409,
        "workspace_not_active",
        `The workspace is ${workspace.state}; resume it first`,
      );
    }
    this.setStatus(live, "starting");

    let sessionArgs: string[];
    let pick = replacement;
    let context: LaunchContext;
    try {
      // Inside the try: the launch hooks it reads can throw, and the slot must be freed then.
      await this.loadHistory(live, true);
      context = this.options.launchContext(this.view(record.id), workspace);
      const session = await this.sessionFileArgs(live, workspace, context);
      const choice = session.model;
      if (choice && !pick) {
        const selected = this.options.catalog.selection(`${choice.provider}/${choice.id}`);
        if (selected) pick = { ...choice, endpoint: selected.endpoint };
      }
      if (
        record.modelEndpoint &&
        (!pick || (pick.provider === choice?.provider && record.modelEndpoint !== pick.endpoint))
      )
        throw new ApiError(409, "server_replaced", "Model server changed. Start a new chat.");
      sessionArgs = [
        ...session.args,
        ...(session.defaults && !pick ? modelArgs(session.defaults) : []),
        ...toolArgs(record, context.tools),
      ];
    } catch (error) {
      this.setStatus(live, "failed", (error as Error).message);
      throw error;
    }
    const args = [...(await this.options.resourceArgs(workspace.path)), ...sessionArgs];
    const environment = await this.options.env(record, workspace);
    const token = this.options.tokens.issue({
      agentId: record.id,
      workspaceId: workspace.id,
      ...(isReadOnly(record) ? { readOnly: true } : {}),
      ...(record.role === "planner" && record.kind === "worker" ? { readApi: true } : {}),
    });
    const env = {
      ...environment,
      ...context.env,
      PI_SPORE_URL: this.options.url,
      PI_SPORE_SERVER_PID: String(pid),
      PI_SPORE_TOKEN: token,
    };

    const process = new PiProcess(this.options.pi, {
      cwd: workspace.path,
      env,
      args,
      onEvent: (event) => this.onEvent(live, event),
      onDialog: (dialog, timeoutMs) => this.openDialog(live, dialog, timeoutMs),
      onNotice: (level, message) => this.publish(live, { type: "notice", level, message }),
      onChildRuns: (lines) => this.setChildren(live, lines),
      onRouterStatus: (text) => this.setRouterStatus(live, text),
      onInspectReply: (lines) => this.onInspectReply(live, lines),
      onExit: (code, signal) => this.onExit(live, process, code, signal),
    });
    live.process = process;
    live.token = token;
    live.stopping = false;

    let model: AgentModel | undefined;
    let state: {
      model?: unknown;
      thinkingLevel?: unknown;
      sessionFile?: unknown;
      isStreaming?: unknown;
    };
    try {
      // Pi resolves CLI model patterns before extensions can check the complete provider registry.
      if (pick) await this.applyModel(live, process, pick);
      state = await process.request("get_state", {}, this.options.startTimeoutMs);
      model = asModel(state.model);
      if (pick && (model?.provider !== pick.provider || model.id !== pick.id))
        throw new Error("Pi did not restore the selected model. Relaunch Pi.");
    } catch (error) {
      const tail = process.stderrTail();
      live.stopping = true;
      await process.stop(1_000);
      const message = `Pi did not start: ${(error as Error).message}${tail ? `\n${tail}` : ""}`;
      this.setStatus(live, "failed", message);
      throw new ApiError(503, "agent_start_failed", message);
    }

    const forked = record.sessionFile === null && record.forkedFrom !== null;
    if (typeof state.sessionFile === "string" && state.sessionFile !== record.sessionFile) {
      record.sessionFile = state.sessionFile;
      this.options.saveSessionFile(record.id, state.sessionFile);
    }
    if (forked) {
      // The first start of a side chat copied the worker's messages; open pages get them in a new snapshot.
      live.loaded = false;
      await this.loadHistory(live);
      this.publish(live, this.snapshotEvent(live));
    }
    if (model) live.model = model;
    if (typeof state.thinkingLevel === "string") live.thinkingLevel = state.thinkingLevel;
    this.publishModel(live);
    this.setStatus(live, state.isStreaming === true ? "busy" : "idle");
    void this.refreshStats(live);
    this.armIdle(live);
    return process;
  }

  /**
   * `--session` to resume, after checking its folder exists (Pi hangs otherwise); `--fork` for the first
   * start of a side chat with its worker's context; or a new session. Side chats and reviewer stages always get
   * read-only tools.
   */
  private async sessionFileArgs(
    live: Live,
    workspace: Workspace,
    context: LaunchContext,
  ): Promise<{ args: string[]; model?: AgentModel | undefined; defaults?: RoleDefaults }> {
    const file = live.record.sessionFile;
    const dir = join(this.options.sessionsDir, workspace.id);
    if (file && (await hasSessionFile(file))) {
      const { cwd, model } = await readTranscript(file);
      if (cwd && !(await stat(cwd).catch(() => undefined))) {
        throw new ApiError(
          409,
          "session_folder_missing",
          `This chat ran in ${cwd}, which no longer exists. Its history is still readable.`,
        );
      }
      return { args: ["--session", file], model };
    }
    if (live.record.forkedFrom !== null) {
      // The copy keeps the worker's model, so no role model is forced on it.
      const source = this.agents.get(live.record.forkedFrom)?.record.sessionFile;
      if (!source || !(await stat(source).catch(() => undefined))) {
        throw new ApiError(
          409,
          "fork_source_missing",
          "The orchestrator chat this side chat copies has no session file anymore.",
        );
      }
      return {
        args: ["--fork", source, "--session-dir", dir],
        model: (await readTranscript(source)).model,
      };
    }
    const defaults = await this.newSessionDefaults(live, context);
    const model =
      defaults.provider && defaults.modelId
        ? { provider: defaults.provider, id: defaults.modelId }
        : undefined;
    return { args: ["--session-dir", dir], defaults, model };
  }

  /**
   * The model and thinking a new session starts on: the chat's own pick, else the defaults of the role a launch hook
   * gives it (a run coordinator), else of its own role.
   */
  private async newSessionDefaults(live: Live, context: LaunchContext): Promise<RoleDefaults> {
    return withModel(
      await this.options.roleDefaults(context.role ?? live.record.role),
      live.record.model,
      live.record.thinking,
    );
  }

  private onEvent(live: Live, raw: Record<string, unknown>): void {
    // Image data stays on the server; pages fetch it by ref.
    const event = this.images.strip(live.record.id, raw);
    if (event.type === "compaction_start") {
      event.since = this.options.now();
      this.clearIdle(live);
    }
    live.chat = applyPiEvent(live.chat, event);
    this.publish(live, { type: "pi", event });
    if (event.type === "compaction_end") this.armIdle(live);
    if (event.type === "queue_update") {
      // Pi publishes the follow-up queue before accepting a queued prompt and again as it consumes it.
      const origins = live.followUpContinuations;
      const previous = origins.length;
      const count = live.chat.queue.followUp.length;
      if (count > previous) {
        // Match Pi's queue label when possible; otherwise use only an unambiguous request.
        for (let index = previous; index < count; index++) {
          const label = live.chat.queue.followUp[index];
          let promptIndex = live.pendingPrompts.findIndex(
            (prompt) =>
              prompt.followUp && prompt.queueLabel === label && prompt.disposition !== "started",
          );
          if (promptIndex < 0) {
            const candidates = live.pendingPrompts.filter(
              (prompt) => prompt.followUp && prompt.disposition !== "started",
            );
            const candidate = candidates.length === 1 ? candidates[0] : undefined;
            if (candidate) promptIndex = live.pendingPrompts.indexOf(candidate);
          }
          const prompt = promptIndex >= 0 ? live.pendingPrompts[promptIndex] : undefined;
          origins[index] = prompt?.continuation ?? false;
          if (prompt) live.pendingPrompts.splice(promptIndex, 1);
        }
      } else if (count < previous) {
        live.continued = origins.splice(0, previous - count).includes(true);
      }
      this.options.onChange(live.record.id, "queue", undefined, {
        consumed: count < previous,
        continued: live.continued,
      });
    } else if (event.type === "agent_start") {
      if (live.status !== "busy") {
        const confirmed = live.pendingPrompts.findIndex(
          (prompt) => prompt.disposition === "started",
        );
        const candidates = live.pendingPrompts.filter((prompt) => canStartPrompt(live, prompt));
        const candidate = candidates.length === 1 ? candidates[0] : undefined;
        const index =
          confirmed >= 0 ? confirmed : candidate ? live.pendingPrompts.indexOf(candidate) : -1;
        const prompt = index >= 0 ? live.pendingPrompts[index] : undefined;
        if (prompt) {
          live.continued = prompt.continuation;
          live.pendingPrompts.splice(index, 1);
          live.awaitingStartMessage = false;
        } else {
          live.awaitingStartMessage =
            candidates.length > 1 && live.chat.queue.followUp.length === 0;
          if (live.awaitingStartMessage) live.continued = false;
        }
      }
      live.unstarted.clear();
      this.clearIdle(live);
      if (live.status !== "busy") delete live.lastStopReason;
      this.setStatus(live, "busy");
      if (!live.awaitingStartMessage) {
        this.options.onChange(live.record.id, "queue", undefined, {
          consumed: false,
          continued: live.continued,
        });
      }
    } else if (event.type === "agent_settled") {
      if (live.awaitingStartMessage) live.continued = false;
      live.awaitingStartMessage = false;
      live.unstarted.clear();
      this.setRouterStatus(live, undefined);
      if (event.aborted !== true) this.setWaiting(live, this.options.now());
      const reason = live.lastStopReason;
      const settled =
        event.aborted === true || !reason || reason === "aborted"
          ? undefined
          : reason === "error"
            ? "failed"
            : live.continued
              ? "continued"
              : "reported";
      live.continued = false;
      this.setStatus(live, "idle", undefined, settled);
      void this.refreshStats(live);
      this.armIdle(live);
    } else if (event.type === "turn_end") {
      const reason = live.lastStopReason;
      const settled =
        !reason || reason === "aborted"
          ? undefined
          : reason === "error"
            ? "failed"
            : live.continued
              ? "continued"
              : "reported";
      this.options.onChange(live.record.id, "turn", settled);
      // One model response and its tool calls. A run that never settles until its work is done, such as a pipeline
      // worker's, would else show no context until it ends (section 2, Context meter).
      live.turnStats ??= this.refreshStats(live).finally(() => {
        delete live.turnStats;
      });
    } else if (event.type === "thinking_level_changed" && typeof event.level === "string") {
      live.thinkingLevel = event.level;
      this.publishModel(live);
    } else if (
      event.type === "message_start" &&
      (event.message as { role?: unknown })?.role === "user" &&
      live.awaitingStartMessage
    ) {
      const message = event.message as { content?: unknown };
      const text = textOf(message.content);
      const index = live.pendingPrompts.findIndex(
        (prompt) => prompt.message === text && canStartPrompt(live, prompt),
      );
      let prompt = index >= 0 ? live.pendingPrompts[index] : undefined;
      if (!prompt) {
        const candidates = live.pendingPrompts.filter((candidate) =>
          canStartPrompt(live, candidate),
        );
        if (candidates.length === 1) prompt = candidates[0];
      }
      if (prompt) {
        live.continued = prompt.continuation;
        live.pendingPrompts.splice(live.pendingPrompts.indexOf(prompt), 1);
      }
      live.awaitingStartMessage = false;
      this.options.onChange(live.record.id, "queue", undefined, {
        consumed: false,
        continued: live.continued,
      });
    } else if (event.type === "message_start" && isAssistant(event.message)) {
      delete live.firstTokenAt;
    } else if (event.type === "message_update") {
      const delta = (event.assistantMessageEvent as { type?: unknown } | undefined)?.type;
      if (typeof delta === "string" && TOKEN_DELTAS.has(delta))
        live.firstTokenAt ??= this.options.now();
    } else if (event.type === "message_end" && isAssistant(event.message)) {
      this.reportModelCall(live, event.message);
    }
    // Home shows what each agent did last, so a step that ends or a tool that starts refreshes it. Not the
    // streamed tokens: the row would rewrite itself per delta, and a half-written reply says nothing yet.
    if (event.type === "tool_execution_start" || event.type === "message_end")
      this.options.onChange(live.record.id, "activity");
  }

  /** Tells the listeners about one ended assistant message: times and token counts, never its content. */
  private reportModelCall(live: Live, message: unknown): void {
    const firstTokenAt = live.firstTokenAt;
    delete live.firstTokenAt;
    let checked: Static<typeof AssistantCall>;
    try {
      checked = parse(AssistantCall, message, "Pi assistant message");
    } catch (error) {
      if (!live.badModelCall) {
        live.badModelCall = true;
        this.options.log.error("A model call is not recorded", {
          agent: live.record.id,
          error: (error as Error).message,
        });
      }
      return;
    }
    const { record } = live;
    const requestedModel = chatModel(live);
    live.lastStopReason = checked.stopReason;
    const { usage } = checked;
    const cost = priceOf(usage.cost);
    this.options.onModelCall({
      agentId: record.id,
      workspaceId: record.workspaceId,
      role: record.role,
      kind: record.kind,
      ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
      ...(requestedModel ? { requestedModel } : {}),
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
    });
  }

  private setRouterStatus(live: Live, text: string | undefined): void {
    if (live.routerStatus === text) return;
    if (text === undefined) delete live.routerStatus;
    else live.routerStatus = text;
    this.publishChat(live);
  }

  /** Takes the agent's latest helper list. Only a change a page shows is published (the widget repeats each second). */
  private setChildren(live: Live, lines: unknown): void {
    let children: ChildRun[];
    try {
      children = parseChildRuns(lines);
    } catch (error) {
      const message = `Helper runs are not shown: ${(error as Error).message}`;
      if (live.childrenError !== message) {
        live.childrenError = message;
        this.options.log.error("pi-subagents status not understood", {
          agent: live.record.id,
          error: (error as Error).message,
        });
        this.publish(live, { type: "notice", level: "error", message });
      }
      return;
    }
    delete live.childrenError;
    if (JSON.stringify(children) === JSON.stringify(live.children)) return;
    const before = runningCount(live.children);
    live.children = children;
    this.options.onChange(live.record.id, "children");
    if (runningCount(children) !== before) this.options.onChange(live.record.id, "helpers");
    this.publish(live, { type: "children", children });
    if (runningCount(children) < before) this.wakeNext();
    // An agent kept alive by a helper may be idle now.
    if (live.status === "idle") this.armIdle(live);
  }

  private onInspectReply(live: Live, lines: unknown): void {
    let result: InspectResult;
    try {
      result = parseInspectReply(lines);
    } catch (error) {
      this.options.log.error("pi-subagents inspect reply not understood", {
        agent: live.record.id,
        error: (error as Error).message,
      });
      return;
    }
    live.inspects.get(result.requestId)?.(result);
  }

  private openDialog(live: Live, dialog: AgentDialog, timeoutMs: number | undefined): void {
    this.clearIdle(live);
    // Pi answers a timed-out dialog by itself; drop it from the page at the same time.
    const timer = timeoutMs
      ? setTimeout(() => this.closeDialog(live, dialog.id), timeoutMs)
      : undefined;
    live.dialogs.set(dialog.id, {
      dialog,
      openedAt: this.options.now(),
      ...(timer ? { timer } : {}),
    });
    this.publish(live, { type: "dialog", dialog });
    this.options.onChange(live.record.id, "dialog");
  }

  private closeDialog(live: Live, dialogId: string): void {
    const entry = live.dialogs.get(dialogId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    live.dialogs.delete(dialogId);
    this.publish(live, { type: "dialog_closed", dialogId });
    this.options.onChange(live.record.id, "dialog");
    this.armIdle(live);
  }

  private onExit(live: Live, process: PiProcess, code: number | null, signal: string | null): void {
    if (live.process !== process) return;
    this.clearIdle(live);
    live.unstarted.clear();
    live.pendingPrompts.length = 0;
    live.awaitingStartMessage = false;
    live.followUpContinuations.length = 0;
    live.continued = false;
    delete live.process;
    // The helpers' status came from this process. Their runners may live on, but nothing reports them now.
    if (live.children.length > 0) {
      live.children = [];
      this.publish(live, { type: "children", children: [] });
      this.options.onChange(live.record.id, "children");
    }
    live.inspects.clear();
    this.setRouterStatus(live, undefined);
    if (live.token) this.options.tokens.revoke(live.token);
    delete live.token;
    const interrupted =
      live.chat.busy ||
      live.chat.streaming ||
      live.chat.running.length ||
      live.chat.compactingSince !== undefined;
    delete live.chat.compactingSince;
    live.chat = applyPiEvent(live.chat, { type: "agent_settled", aborted: true });
    for (const dialogId of [...live.dialogs.keys()]) this.closeDialog(live, dialogId);
    if (live.stopping) this.setStatus(live, "stopped");
    else {
      const tail = process.stderrTail();
      const error = `Pi exited unexpectedly (${code !== null ? `code ${code}` : signal})${tail ? `\n${tail}` : ""}`;
      this.options.log.error("Agent process exited", { agent: live.record.id, code, signal });
      this.setStatus(live, "failed", error);
    }
    if (interrupted) this.publish(live, this.snapshotEvent(live));
    live.stopping = false;
    // An exit during startup is released by ensureRunning's finally instead.
    if (!live.starting) this.releaseSlot();
  }

  private async refreshStats(live: Live): Promise<void> {
    if (!live.process?.alive) return;
    try {
      const stats = await live.process.request<{ contextUsage?: unknown }>(
        "get_session_stats",
        {},
        10_000,
      );
      const usage = asContextUsage(stats?.contextUsage);
      if (usage) live.contextUsage = usage;
      else delete live.contextUsage;
      this.publish(live, { type: "stats", ...(usage ? { contextUsage: usage } : {}) });
    } catch {
      // Stats are a display nicety; a failure here must not fail the run.
    }
  }

  /** Starts the idle clock when nothing is running, queued, or waiting for an answer. */
  private armIdle(live: Live): void {
    this.clearIdle(live);
    if (!this.isIdle(live)) return;
    live.idleTimer = setTimeout(() => void this.stop(live.record.id), this.options.idleStopMs);
    live.idleTimer.unref();
    this.evictIdle();
  }

  private isIdle(live: Live): boolean {
    if (live.preparingContext || live.chat.compactingSince !== undefined) return false;
    const queued = live.chat.queue.steering.length + live.chat.queue.followUp.length;
    if (!live.process?.alive || live.chat.busy || queued > 0 || live.dialogs.size > 0) return false;
    // A running helper delivers its result to this process.
    return runningCount(live.children) === 0;
  }

  /**
   * Stops idle agents, longest idle first, so waiting chats can start. A stopped chat restarts in about 1 s,
   * so idleness must not block work. Agents already stopping count as slots on their way.
   */
  private evictIdle(): void {
    let freeing = 0;
    const candidates: Live[] = [];
    for (const live of this.agents.values()) {
      if (live.stopping && live.process?.alive) freeing++;
      else if (this.isIdle(live)) candidates.push(live);
    }
    candidates.sort((a, b) => a.since - b.since);
    for (const live of candidates.slice(0, Math.max(0, this.waiting.length - freeing))) {
      void this.stop(live.record.id);
    }
  }

  private clearIdle(live: Live): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    delete live.idleTimer;
  }
}
