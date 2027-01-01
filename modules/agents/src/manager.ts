import { randomUUID } from "node:crypto";
import { type AgentTokens, ApiError, type EventHub, type Logger } from "@pi-spore/module-api";
import { parseLocalPin } from "@pi-spore/router";
import {
  type Agent,
  type AgentDialog,
  type AgentModel,
  type AgentRole,
  type AgentStatus,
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
  isNativeRuntime,
  type NativeRuntime,
  routedModel,
  type Workspace,
} from "@pi-spore/shared";
import { cardEnvelope } from "./card-handoff.js";
import { runningCount } from "./child-runs.js";
import type {
  AgentAttention,
  AgentChangeListener,
  AgentHandoff,
  AgentLiveState,
  DeliveryContext,
  LaunchContext,
  ModelCall,
  OpenWorkbench,
} from "./contract.js";
import { ChatHistory, interruptedChat, projectEvent, restoredMessages } from "./history.js";
import { ChatImages } from "./images.js";
import { type RoleDefaults, withModel } from "./launch.js";
import type { ModelCatalog } from "./model-catalog.js";
import {
  type Emit,
  type Permission,
  PromptUnconfirmed,
  type Runtime,
  requireCapability,
  requireOperation,
  type Session,
  type SessionEvent,
  unsupported,
} from "./runtime.js";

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
  runtime: string;
  ref: string | null;
  reserved: boolean;
  incompatible: boolean;
  interrupted: boolean;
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
  runtime: Runtime;
  native: Record<NativeRuntime, Runtime>;
  events: EventHub;
  log: Logger;
  checkBridge(kind: ChatKind, role: AgentRole): void;
  /** What the modules' launch hooks add to one launch, merged (`addLaunchContext`). */
  launchContext(agent: Agent, workspace: Workspace): LaunchContext;
  /** Issues each process its own bridge token, revoked when the process exits. */
  tokens: AgentTokens;
  openWorkbench?: OpenWorkbench;
  now: () => number;
  workspace(id: string): Workspace;
  saveRef(agentId: string, ref: string, reserved: boolean, runtime: string): void;
  saveInterrupted(agentId: string, interrupted: boolean): void;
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
  /** How long a model list from `availableModels()` stays valid. */
  modelsCacheMs: number;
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
  | { type: "pi"; event: Record<string, unknown> }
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
  sentWhileBusy: boolean;
  disposition?: "started" | "queued" | "unconfirmed";
  earlyFinishes: Set<symbol>;
  queueCleared?: boolean;
  message: string;
  queueLabel: string;
}

interface Live {
  record: AgentRecord;
  status: AgentStatus;
  /** When the agent entered its status. */
  since: number;
  error?: string;
  session?: Session;
  nativeStage?: "fresh" | "spent" | "completed";
  permissions: Map<string, { request: Permission; respond(choiceId: string): void }>;
  cancelling?: boolean;
  /** The bridge token of the running process. */
  token?: string;
  workbench?: AbortController;
  starting?: Promise<Session>;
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
  /** A refusal or command must not erase an interruption from a previous session. */
  priorInterruption: boolean;
  /** Dispatched prompts awaiting a start, queue update or refusal, in send order. */
  pendingPrompts: PendingPrompt[];
  /** An agent_start waiting for the user message that identifies its prompt. */
  awaitingStartMessage: boolean;
  followUpContinuations: boolean[];
  continued: boolean;
  lastStopReason?: string;
}

const hasQueue = (live: Live): boolean =>
  live.chat.queue.steering.length > 0 || live.chat.queue.followUp.length > 0;

const hasActivity = (live: Live): boolean =>
  !!live.chat.streaming ||
  live.chat.running.length > 0 ||
  live.permissions.size > 0 ||
  hasQueue(live);

const hasTurn = (live: Live): boolean =>
  live.status === "busy" || live.pendingPrompts.length > 0 || hasActivity(live);

const hasWork = (live: Live): boolean =>
  !!live.starting || live.status === "starting" || live.status === "waiting" || hasTurn(live);

const confirmedStart = (live: Live) =>
  live.pendingPrompts.find((prompt) => prompt.disposition === "started");

const canStartPrompt = (live: Live, prompt: PendingPrompt): boolean =>
  prompt.disposition === "started" ||
  (prompt.disposition !== "queued" &&
    !prompt.earlyFinishes.size &&
    (!prompt.sentWhileBusy || live.chat.queue.followUp.length === 0));

/** The chat's model as `provider/id`: the one in memory, else the one stored on its row. */
const chatModel = (live: Live): string | undefined =>
  live.model ? `${live.model.provider}/${live.model.id}` : (live.record.model ?? undefined);

/**
 * Whether the agent's bridge token is read-only and its tools are an allowlist. Side chats and the reviewer stage
 * roles are. The pipeline checks their work, so they must not change files or run commands.
 */
const isReadOnly = ({ kind, role }: AgentRecord): boolean =>
  kind === "side" || (kind === "stage" && role !== "worker");

/** The labels of an agent's sources, joined in source name order so the view text does not depend on call order. */
const joinWorkingFor = (labels: Map<string, string>): string =>
  [...labels]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, label]) => label)
    .join("; ");

/** The text of a message's content: a string, or the text blocks of an array. */
const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block as { type?: unknown; text?: unknown }).text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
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
  private readonly waitingQuestions: (() => void)[] = [];
  private occupiedSlots = 0;
  private modelCache: { at: number; models: AgentModel[] } | undefined;
  private modelsInFlight: Promise<AgentModel[]> | undefined;

  constructor(private readonly options: ManagerOptions) {
    this.images = new ChatImages(options.imageCacheBytes);
  }

  /** Registers an agent the store knows about. Idempotent. */
  track(record: AgentRecord, created = false): void {
    if (!this.agents.has(record.id)) {
      const ids = this.byWorkspace.get(record.workspaceId) ?? new Set<string>();
      ids.add(record.id);
      this.byWorkspace.set(record.workspaceId, ids);
      this.agents.set(record.id, {
        record,
        ...(isNativeRuntime(record.runtime) && {
          nativeStage: created ? ("fresh" as const) : ("spent" as const),
        }),
        // Restart is not a runtime failure. A failure would invalidate unrelated reviewed work.
        status: "stopped",
        ...(record.interrupted && {
          error: "The last turn was interrupted. Send a new message to continue.",
        }),
        permissions: new Map(),
        since: record.createdAt,
        stopping: false,
        chat: emptyChat(),
        loaded: false,
        history: new ChatHistory(),
        sequence: 0,
        dialogs: new Map(),
        children: [],
        workingFor: new Map(),
        priorInterruption: record.interrupted,
        pendingPrompts: [],
        awaitingStartMessage: false,
        followUpContinuations: [],
        continued: false,
      });
    }
  }

  private runtime(record: AgentRecord): Runtime {
    const runtime = isNativeRuntime(record.runtime)
      ? this.options.native[record.runtime]
      : this.options.runtime;
    if (record.runtime !== runtime.id)
      throw new ApiError(
        409,
        "runtime_unavailable",
        `This chat needs runtime ${record.runtime}; ${runtime.id} cannot resume it`,
      );
    if (record.incompatible || record.ref === "")
      throw new ApiError(
        409,
        "incompatible_session",
        `Incompatible session data for runtime ${runtime.id}`,
      );
    return runtime;
  }

  checkRuntime(id: string) {
    const { record } = this.get(id);
    const runtime = this.runtime(record);
    if (isNativeRuntime(runtime.id)) {
      if (
        record.kind !== "stage" ||
        !["worker", "reviewer", "adversarial-reviewer"].includes(record.role) ||
        record.modelEndpoint ||
        record.forkedFrom
      )
        unsupported(runtime, "non-pipeline chats");
      return runtime;
    }
    this.options.checkBridge(record.kind, record.role);
    if (record.model || record.modelEndpoint) requireOperation(runtime, "select");
    if (record.modelEndpoint) requireOperation(runtime, "syncCatalog");
    if (record.thinking) requireOperation(runtime, "effort");
    if (record.forkedFrom && record.ref === null) requireCapability(runtime, "fork");
    return runtime;
  }

  checkPrompt(id: string, text: string, images: number) {
    const live = this.get(id);
    const runtime = this.checkRuntime(id);
    if (images) requireCapability(runtime, "images");
    if (text.trim().startsWith("/")) requireOperation(runtime, "commands");
    if (hasTurn(live) || live.chat.compactingSince !== undefined)
      requireCapability(runtime, "queue");
  }

  private markInterrupted(live: Live, interrupted: boolean) {
    // Stage recovery belongs to the pipeline's report/continue protocol.
    if (live.record.kind === "stage" || live.record.interrupted === interrupted) return;
    this.options.saveInterrupted(live.record.id, interrupted);
    live.record.interrupted = interrupted;
  }

  view(id: string): Agent {
    const live = this.get(id);
    const { record } = live;
    const deliveryError = this.options.deliveryError(id);
    return {
      id: record.id,
      ...(isNativeRuntime(record.runtime) && { runtime: record.runtime }),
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
    const model = live.nativeStage !== undefined && !live.record.ref ? undefined : chatModel(live);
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

  isWorking(id: string): boolean {
    return hasWork(this.get(id));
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
    this.checkPrompt(id, message, images.length);
    let process: Session;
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
    this.checkPrompt(id, message, images.length);
    if (live.session !== process || !process.alive || live.stopping)
      throw new ApiError(503, "session_stopped", "Session stopped before prompt dispatch");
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
    const queue = hasTurn(live) || live.chat.compactingSince !== undefined;
    const body =
      queue && this.options.runtime.queueText
        ? this.options.runtime.queueText(message, images.length)
        : message;
    const text = context ? `${body}\n\n${context.text}` : body;
    const pending: PendingPrompt = {
      continuation,
      followUp: whileBusy === "followUp",
      sentWhileBusy: queue,
      earlyFinishes: new Set(),
      message: text,
      queueLabel: images.length > 0 ? `${text} [${images.length} images]` : text,
    };
    if (!hasTurn(live)) delete live.cancelling;
    this.markInterrupted(live, true);
    live.pendingPrompts.push(pending);
    let disposition: Awaited<ReturnType<Session["prompt"]>>;
    const runtime = this.runtime(live.record);
    const controller = live.nativeStage
      ? live.workbench
      : runtime.capabilities?.includes("mcp")
        ? new AbortController()
        : undefined;
    try {
      const workbench =
        controller && !live.nativeStage ? this.connect(live, process, controller) : undefined;
      disposition = await process.prompt({
        text,
        images,
        whileBusy,
        ...(workbench && { workbench }),
      });
      if (disposition !== "started") controller?.abort();
    } catch (error) {
      controller?.abort();
      if (error instanceof PromptUnconfirmed) {
        // No receipt can claim an earlier finish. A later start or queue entry can still match.
        pending.disposition = "unconfirmed";
        pending.earlyFinishes.clear();
      } else {
        this.releasePrompt(live, pending);
      }
      throw error;
    }
    if (live.pendingPrompts.includes(pending)) {
      const [finish] = pending.earlyFinishes;
      if (disposition === "started" && finish) {
        for (const prompt of live.pendingPrompts) prompt.earlyFinishes.delete(finish);
        this.releasePrompt(live, pending);
      } else if (disposition === "handled" || (disposition === "queued" && pending.queueCleared)) {
        this.releasePrompt(live, pending);
      } else {
        pending.disposition = disposition;
        if (disposition === "queued" && live.status === "idle") this.setStatus(live, "busy");
      }
    }
    if (!continuation) return { disposition, commit: context?.commit };
    return {
      disposition,
      commit: () => {
        context?.commit?.();
        // Pi can settle in the same RPC batch as its acknowledgment, before the delivery commits.
        if (!hasTurn(live) && (live.status === "idle" || live.status === "failed"))
          this.options.onChange(id, "delivery-ended");
      },
    };
  }

  private releasePrompt(live: Live, pending: PendingPrompt) {
    // A start, queue event, settlement or exit may already have consumed this dispatch.
    const index = live.pendingPrompts.indexOf(pending);
    if (index < 0) return;
    live.pendingPrompts.splice(index, 1);
    if (!hasTurn(live)) this.markInterrupted(live, live.priorInterruption);
    this.armIdle(live);
  }

  /**
   * The bytes of an image this chat has shown, by its ref. From memory, or else from the session file.
   * Undefined for a ref the chat never showed.
   */
  async image(id: string, ref: string): Promise<{ mimeType: string; bytes: Buffer } | undefined> {
    const live = this.get(id);
    await this.loadHistory(live);
    if (!this.images.knows(id, ref)) return undefined;
    return this.images.read(ref, () => this.writtenMessages(live.record));
  }

  async abort(id: string): Promise<void> {
    const live = this.get(id);
    const session = live.session;
    if (!session?.alive) return;
    live.cancelling = true;
    live.workbench?.abort();
    live.permissions.clear();
    try {
      await session.cancel();
    } catch (error) {
      if (live.session === session) delete live.cancelling;
      throw error;
    }
  }

  roleDefaults(role: string): Promise<RoleDefaults> {
    const { runtime } = this.options;
    if (!runtime.roleDefaults) unsupported(runtime, "role defaults");
    return runtime.roleDefaults(role);
  }

  private async history(record: AgentRecord, purpose: "read" | "page" | "resume" | "fork") {
    const runtime = this.runtime(record);
    if (record.ref === null) return;
    const ref = record.ref;
    const history = await runtime.history(ref, purpose, record.reserved);
    if (history && record.ref === ref) this.establishHistory(record);
    if (!history && (!record.reserved || runtime.id !== "pi"))
      throw new ApiError(409, "incompatible_session", `Missing ${runtime.id} session`);
    return history;
  }

  private establishHistory(record: AgentRecord) {
    if (!record.reserved || !record.ref) return;
    this.options.saveRef(record.id, record.ref, false, record.runtime);
    record.reserved = false;
  }

  private async writtenMessages(record: AgentRecord) {
    return (await this.history(record, "read"))?.messages ?? [];
  }

  /**
   * The physical models Pi recorded on the agent's assistant messages (a virtual model such as `spore/auto` answers
   * through another one), in first-seen order. The session file is the record, so this works for a stopped
   * agent too.
   */
  async modelsUsed(id: string): Promise<string[]> {
    const { record } = this.get(id);
    if (isNativeRuntime(record.runtime)) {
      const model = (await this.history(record, "read"))?.model;
      return model ? [`${model.provider}/${model.id}`] : [];
    }
    const used = new Set<string>();
    for (const message of await this.writtenMessages(record)) {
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
    const live = this.get(id);
    const { status, error, record } = live;
    if (status === "failed") return error === undefined ? undefined : { error };
    if (status === "busy" || status === "starting" || status === "waiting") return undefined;
    if (live.nativeStage === "spent" && status === "stopped" && !live.starting)
      return { error: "Native stage interrupted." };
    const refused = this.options.deliveryError(id);
    if (refused !== undefined) return { error: refused };
    // A prompt Pi took but has not started is a new run, so the last one's failure no longer counts. A refused
    // message still waits, so its error counts even then.
    if (hasTurn(live)) return undefined;
    const last = (await this.writtenMessages(record)).findLast(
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
    const last = (await this.writtenMessages(live.record)).findLast(
      (message) => message.role === "assistant",
    );
    return (
      live.status === "idle" &&
      !hasTurn(live) &&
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
    for (const message of await this.writtenMessages(record)) {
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
      ...(record.runtime === "pi" && record.ref ? { sessionFile: record.ref } : {}),
      ...(lastText === undefined ? {} : { lastText }),
      toolCalls: calls.slice(-HANDOFF_CALLS),
    };
  }

  checkModelSelection(ref: string): string | null {
    const { runtime, catalog } = this.options;
    requireOperation(runtime, "select");
    const server = catalog.selection(ref);
    if (server) requireOperation(runtime, "syncCatalog");
    return server?.endpoint ?? null;
  }

  private async applyModel(
    live: Live,
    process: Session,
    { provider, id: modelId, endpoint }: ModelPick,
  ) {
    const ref = `${provider}/${modelId}`;
    const { catalog, runtime } = this.options;
    const select = requireOperation(runtime, "select");
    const server = catalog.selection(ref);
    if ((server?.endpoint ?? null) !== endpoint)
      throw new ApiError(409, "server_replaced", "Model server changed. Start a new chat.");
    if (server) {
      const idle = () => !hasTurn(live);
      if (!idle()) throw new ApiError(409, "agent_busy", "Retry when Pi is idle");
      const sync = requireOperation(runtime, "syncCatalog");
      const generation = await sync(process, server.name);
      if (!idle() || generation !== catalog.list().generation || catalog.selection(ref) !== server)
        throw new ApiError(
          409,
          "catalog_changed",
          "Models changed. Refresh and retry when Pi is idle.",
        );
    }
    const model = await select(process, provider, modelId, !!server);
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
    this.runtime(live.record);
    const endpoint = this.checkModelSelection(`${provider}/${modelId}`);
    const pick = { provider, id: modelId, endpoint };
    const replacing = !live.session?.alive && !live.starting && !!live.record.modelEndpoint;
    const process = await this.ensureRunning(live, replacing ? pick : undefined);
    if (!replacing) live.model = await this.applyModel(live, process, pick);
    // With no session file yet, the next launch starts a new session on the role default, so keep the pick on the
    // row. A resumed session carries its own model.
    if (!(await this.history(live.record, "read"))) {
      live.record.model = `${provider}/${modelId}`;
      this.options.saveModel(live.record.id, live.record.model);
    }
    this.publishModel(live);
    return live.model;
  }

  async setThinking(id: string, level: string): Promise<void> {
    const live = this.get(id);
    if (live.record.kind === "stage")
      throw new ApiError(409, "stage_model_fixed", "A pipeline stage keeps its effort");
    const runtime = this.runtime(live.record);
    const effort = requireOperation(runtime, "effort");
    await effort(await this.ensureRunning(live), level);
    // Pi can clamp a request. Its change event precedes the RPC response and carries the actual level.
    if (live.thinkingLevel !== level) {
      throw new ApiError(
        409,
        "thinking_unconfirmed",
        `${runtime.id} did not apply effort ${level}`,
      );
    }
    if (!(await this.history(live.record, "read"))) {
      live.record.thinking = level;
      this.options.saveThinking(live.record.id, level);
    }
    this.publishModel(live);
  }

  async compact(id: string): Promise<void> {
    const live = this.get(id);
    const compact = requireOperation(this.runtime(live.record), "compact");
    await compact(await this.ensureRunning(live));
    await this.refreshStats(live);
  }

  async models(id: string): Promise<{ models: AgentModel[]; thinkingLevels: string[] }> {
    const live = this.get(id);
    const runtime = this.runtime(live.record);
    if (live.record.modelEndpoint && !live.session?.alive) {
      // A stopped chat can choose a replacement even if its last model can no longer start.
      return { models: await this.availableModels(), thinkingLevels: ["off"] };
    }
    const list = requireOperation(runtime, "models");
    const levels = requireOperation(runtime, "levels");
    const session = await this.ensureRunning(live);
    const [models, thinkingLevels] = await Promise.all([list(session), levels(session)]);
    return { models: this.options.catalog.project(this.cacheModels(models)), thinkingLevels };
  }

  async commands(id: string) {
    const live = this.get(id);
    const commands = requireOperation(this.runtime(live.record), "commands");
    return commands(await this.ensureRunning(live));
  }

  permissions(id: string) {
    return Array.from(this.get(id).permissions, ([handle, { request }]) => ({
      ...structuredClone(request),
      handle,
    }));
  }

  answerPermission(id: string, handle: string, choiceId: string) {
    const live = this.get(id);
    const entry = live.permissions.get(handle);
    if (!entry || !live.session?.alive || live.stopping)
      throw new ApiError(
        409,
        "permission_gone",
        "That permission request is no longer pending in this session",
      );
    if (!entry.request.choices.some((choice) => choice.id === choiceId))
      throw new ApiError(400, "invalid_choice", "Choose an offered permission option by ID");
    live.permissions.delete(handle);
    entry.respond(choiceId);
  }

  answerDialog(id: string, answer: DialogAnswer): void {
    const live = this.get(id);
    const respond = requireOperation(this.runtime(live.record), "answerDialog");
    const entry = live.dialogs.get(answer.dialogId);
    if (!entry || !live.session?.alive) {
      throw new ApiError(409, "dialog_gone", "That dialog is no longer waiting for an answer");
    }
    respond(live.session, answer);
    this.closeDialog(live, answer.dialogId);
  }

  /** Stops the agent's process. Its session file keeps the conversation. */
  async stop(id: string): Promise<void> {
    const live = this.agents.get(id);
    if (!live) return;
    this.clearIdle(live);
    const process =
      live.session ?? (live.starting ? await live.starting.catch(() => undefined) : undefined);
    // A failed native session revokes access immediately, before its process group and broker drain.
    if (!process || (!process.alive && !live.nativeStage)) return;
    live.stopping = true;
    live.workbench?.abort();
    await process.stop();
    if (live.nativeStage) await live.starting?.catch(() => undefined);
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
    const { catalog, runtime } = this.options;
    if (callerAgentId !== undefined) this.runtime(this.get(callerAgentId).record);
    const cached = this.modelCache;
    if (cached && this.options.now() - cached.at < this.options.modelsCacheMs)
      return catalog.project(cached.models);
    const caller =
      callerAgentId === undefined ? undefined : this.agents.get(callerAgentId)?.session;
    if (caller?.alive) {
      const list = requireOperation(runtime, "models");
      return catalog.project(this.cacheModels(await list(caller)));
    }
    this.modelsInFlight ??= this.probeModels().finally(() => {
      this.modelsInFlight = undefined;
    });
    return catalog.project(await this.modelsInFlight);
  }

  private cacheModels(models: AgentModel[]) {
    this.options.catalog.releaseManualNames(models);
    this.modelCache = { at: this.options.now(), models };
    return models;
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
    const { runtime } = this.options;
    if (!runtime.probe) unsupported(runtime, "model discovery");
    await this.acquireSlot();
    try {
      return this.cacheModels(await runtime.probe(candidate));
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
    const live = this.get(id);
    const inspect = requireOperation(this.runtime(live.record), "inspect");
    const session = live.session;
    if (!session?.alive || !live.children.some((run) => run.id === runId))
      throw new ApiError(404, "child_not_found", "This agent has no helper run with that id");
    return inspect(session, childId === undefined ? [runId] : [runId, childId]);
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
      return { type: "pi", sequence, ...live.history.recent(event.event) };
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
    if (live.loaded && (!refresh || !live.record.ref)) return;
    live.loading = this.readHistory(live).finally(() => {
      delete live.loading;
    });
    return live.loading;
  }

  private async readHistory(live: Live): Promise<void> {
    const runtime = this.runtime(live.record);
    if (live.record.ref) {
      const transcript = (await this.history(live.record, "page")) ?? { messages: [], branch: [] };
      this.get(live.record.id);
      const history = this.images.strip(live.record.id, transcript.messages);
      const changed = live.history.reconcile(
        transcript.branch,
        history,
        live.loaded && !!live.session,
      );
      if (live.loaded) {
        if (changed) this.publishRecent(live, this.snapshotEvent(live));
        return;
      }
      // Live events may have arrived already; keep them after the history.
      const messages = restoredMessages([...history, ...live.chat.messages]);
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
    if (runtime.roleDefaults && (!live.model || !live.thinkingLevel)) {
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

  private ensureRunning(live: Live, replacement?: ModelPick): Promise<Session> {
    if (live.starting) return live.starting;
    if (live.session?.alive) return Promise.resolve(live.session);
    try {
      this.checkRuntime(live.record.id);
      this.assertCanRun(live);
    } catch (error) {
      return Promise.reject(error);
    }
    live.starting = this.start(live, replacement).finally(() => {
      delete live.starting;
      if (live.session) this.armIdle(live);
      else this.releaseSlot();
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
        (other.session?.alive || other.starting)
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

  private async start(live: Live, replacement?: ModelPick): Promise<Session> {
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

    const runtime = this.runtime(record);
    let session: Session | undefined;
    let early: Parameters<Emit>[] | undefined = [];
    try {
      if (isNativeRuntime(runtime.id)) {
        if (live.nativeStage !== "fresh" || record.ref) unsupported(runtime, "native stage replay");
        live.nativeStage = "spent";
      }
      const previous = await this.history(record, "resume");
      await this.loadHistory(live, true);
      const context = this.options.launchContext(this.view(record.id), workspace);
      if (context.tools && record.role === "planner")
        throw new Error(`A launch hook gave tools to planner chat ${record.id}`);
      const resume = previous && record.ref;
      let fork: string | undefined;
      let choice = previous?.model;
      let defaults: RoleDefaults = {};
      if (!resume && record.forkedFrom !== null) {
        requireCapability(runtime, "fork");
        const parent = this.agents.get(record.forkedFrom)?.record;
        if (!parent?.ref || parent.workspaceId !== record.workspaceId || parent.kind !== "worker")
          throw new ApiError(
            409,
            "fork_source_missing",
            "Missing orchestrator session for this side chat",
          );
        const source = await this.history(parent, "fork");
        if (!source)
          throw new ApiError(
            409,
            "fork_source_missing",
            "The orchestrator chat this side chat copies has no session file anymore.",
          );
        choice = source.model;
        fork = parent.ref;
      } else if (!resume) {
        defaults = runtime.roleDefaults
          ? await this.newSessionDefaults(live, context)
          : withModel({}, record.model, record.thinking);
        if (defaults.provider && defaults.modelId)
          choice = { provider: defaults.provider, id: defaults.modelId };
      }
      let pick = replacement;
      if (choice && !pick && runtime.operations?.select) {
        const selected = this.options.catalog.selection(`${choice.provider}/${choice.id}`);
        if (selected) pick = { ...choice, endpoint: selected.endpoint };
      }
      if (
        record.modelEndpoint &&
        (!pick || (pick.provider === choice?.provider && record.modelEndpoint !== pick.endpoint))
      )
        throw new ApiError(409, "server_replaced", "Model server changed. Start a new chat.");
      if (pick?.endpoint) requireOperation(runtime, "syncCatalog");
      if (runtime.capabilities?.includes("bridge"))
        live.token = this.options.tokens.issue({
          agentId: record.id,
          workspaceId: workspace.id,
          ...(isReadOnly(record) ? { readOnly: true } : {}),
          ...(record.role === "planner" && record.kind === "worker" ? { readApi: true } : {}),
        });
      const receive: Emit = (event, display) => {
        if (!session || live.session !== session) return;
        if (event.kind === "exit") this.onExit(live, event.reason);
        else this.onEvent(live, event, display);
      };
      session = await runtime.launch(
        {
          agent: this.view(record.id),
          workspace,
          context: runtime.capabilities?.includes("mcp") ? {} : context,
          defaults: pick ? {} : defaults,
          ...(resume && { resume }),
          ...(fork && { fork }),
          ...(live.token && { bridgeToken: live.token }),
        },
        (...args) => {
          if (early) early.push(args);
          else receive(...args);
        },
      );
      live.session = session;
      live.stopping = false;
      for (const args of early) receive(...args);
      early = undefined;
      const checkAlive = () => {
        if (!session?.alive || live.session !== session || live.stopping)
          throw new Error(live.error ?? "Session exited during launch");
      };
      checkAlive();
      if (pick) {
        await this.applyModel(live, session, pick);
        checkAlive();
      }
      const state = await session.ready(
        live.nativeStage ? this.connect(live, session, new AbortController()) : undefined,
      );
      checkAlive();
      if (pick && (state.model?.provider !== pick.provider || state.model.id !== pick.id))
        throw new Error("Runtime did not restore the selected model");
      if (record.kind === "stage" && (runtime.id === "pi" || live.nativeStage)) {
        // A virtual Pi session may restore its physical model rather than its launch ref.
        const pin = context.env?.PI_SPORE_LOCAL_PIN;
        const expected =
          resume && record.model === "spore/auto" ? (pin ? parseLocalPin(pin) : undefined) : record;
        if (
          expected?.model &&
          (`${state.model?.provider}/${state.model?.id}` !== expected.model ||
            (expected.thinking && state.thinkingLevel !== expected.thinking))
        )
          throw new Error(
            `Runtime did not confirm stage model ${expected.model}${expected.thinking ? ` (${expected.thinking})` : ""}`,
          );
      }
      if (resume && state.ref !== resume)
        throw new Error("Runtime did not restore the requested session");
      if (!state.ref || state.ref === fork)
        throw new Error("Runtime did not create a distinct session");
      if (state.reserved && (resume || fork))
        throw new Error("Runtime did not restore saved history");
      if (state.ref !== record.ref || record.reserved !== !!state.reserved) {
        this.options.saveRef(record.id, state.ref, !!state.reserved, runtime.id);
        record.ref = state.ref;
        record.reserved = !!state.reserved;
      }
      if (fork) {
        live.loaded = false;
        await this.loadHistory(live);
        checkAlive();
        this.publish(live, this.snapshotEvent(live));
      }
      if (state.model) live.model = state.model;
      if (state.thinkingLevel) live.thinkingLevel = state.thinkingLevel;
      this.publishModel(live);
      if (state.busy && live.status === "starting") {
        live.chat = { ...live.chat, busy: true };
        this.markInterrupted(live, true);
      }
      if (live.status === "starting") this.setStatus(live, live.chat.busy ? "busy" : "idle");
      void this.refreshStats(live);
      return session;
    } catch (error) {
      early = undefined;
      if (session && live.session === session) {
        live.stopping = true;
        if (session.alive || live.nativeStage) await session.stop("startup-failed");
        if (live.session === session) this.onExit(live, "Session exited during launch");
      }
      this.revoke(live);
      if (live.status !== "failed") this.setStatus(live, "failed", (error as Error).message);
      if (session) throw new ApiError(503, "agent_start_failed", (error as Error).message);
      throw error;
    }
  }

  private connect(live: Live, session: Session, controller: AbortController) {
    if (!this.options.openWorkbench) throw new Error("Missing workbench");
    live.workbench?.abort();
    live.workbench = controller;
    const agent = this.view(live.record.id);
    const workspace = this.options.workspace(agent.workspaceId);
    return this.options.openWorkbench(
      agent,
      workspace,
      this.options.launchContext(agent, workspace),
      session.signal ? AbortSignal.any([controller.signal, session.signal]) : controller.signal,
      () =>
        !controller.signal.aborted &&
        live.session === session &&
        session.alive &&
        !live.stopping &&
        !live.cancelling,
    );
  }

  private revoke(live: Live) {
    live.workbench?.abort();
    delete live.workbench;
    if (live.token) this.options.tokens.revoke(live.token);
    delete live.token;
  }

  /**
   * The model and thinking a new session starts on: the chat's own pick, else the defaults of the role a launch hook
   * gives it (a run coordinator), else of its own role.
   */
  private async newSessionDefaults(live: Live, context: LaunchContext): Promise<RoleDefaults> {
    return withModel(
      await this.roleDefaults(context.role ?? live.record.role),
      live.record.model,
      live.record.thinking,
    );
  }

  private matchQueued(live: Live, followUp: boolean, label: string) {
    // Extensions can transform a queue label. Only guess when there's one possible origin.
    const candidates = live.pendingPrompts.filter(
      (prompt) => prompt.followUp === followUp && prompt.disposition !== "started",
    );
    const prompt =
      candidates.find((candidate) => candidate.message === label) ??
      candidates.find((candidate) => candidate.queueLabel === label) ??
      (candidates.length === 1 ? candidates[0] : undefined);
    if (prompt) live.pendingPrompts.splice(live.pendingPrompts.indexOf(prompt), 1);
    return prompt;
  }

  private project(live: Live, event: SessionEvent, display?: Record<string, unknown>) {
    const projected = projectEvent(
      live.chat,
      event,
      (raw) => this.images.strip(live.record.id, raw),
      display,
    );
    if (projected) {
      live.chat = projected.chat;
      this.publish(live, projected.update);
    }
  }

  private onEvent(live: Live, event: SessionEvent, display?: Record<string, unknown>) {
    // Work can make a session busy before the runtime signals the start used for attribution.
    const wasStarted = live.chat.busy;
    const previousQueue = live.chat.queue;
    this.project(live, event, display);
    const queueChanged =
      event.kind === "queue" &&
      (event.steering.length !== previousQueue.steering.length ||
        event.followUp.length !== previousQueue.followUp.length);
    const beforeStart =
      live.status === "starting" ||
      (live.status === "idle" && (live.pendingPrompts.length > 0 || queueChanged));
    if (event.kind === "permission") {
      if (live.stopping || live.cancelling || (!beforeStart && live.status !== "busy")) return;
      // A buffered request can precede an exit. Record the work, but never offer a dead request.
      if (!live.session?.alive) return this.markInterrupted(live, true);
      live.permissions.set(randomUUID(), {
        request: structuredClone(event.request),
        respond: event.respond,
      });
    }
    if (beforeStart && (queueChanged || hasActivity(live))) {
      this.markInterrupted(live, true);
      this.clearIdle(live);
      this.setStatus(live, "busy");
    }
    switch (event.kind) {
      case "historyEstablished":
        return this.establishHistory(live.record);
      case "notice":
        return this.publish(live, { type: "notice", message: event.message, level: event.level });
      case "dialog":
        return this.openDialog(live, event.dialog, event.timeoutMs);
      case "helpers":
        return this.setChildren(live, event.children);
      case "router":
        return this.setRouterStatus(live, event.text);
      case "compacting":
        return this.clearIdle(live);
      case "compacted":
        return this.armIdle(live);
      case "call": {
        const { record } = live;
        const requestedModel = chatModel(live);
        live.lastStopReason = event.call.stopReason;
        this.options.onModelCall({
          ...event.call,
          agentId: record.id,
          workspaceId: record.workspaceId,
          role: record.role,
          kind: record.kind,
          ...(record.runtime === "pi" && record.ref ? { sessionFile: record.ref } : {}),
          ...(requestedModel && { requestedModel }),
        });
        return;
      }
    }
    if (event.kind === "queue") {
      const { steering, followUp } = live.chat.queue;
      for (const label of steering.slice(previousQueue.steering.length))
        this.matchQueued(live, false, label);
      const origins = live.followUpContinuations;
      const previous = origins.length;
      const count = followUp.length;
      for (const label of followUp.slice(previous))
        origins.push(this.matchQueued(live, true, label)?.continuation ?? false);
      if (count < previous) {
        const consumed = origins.splice(0, previous - count);
        live.continued = live.status === "busy" && consumed.includes(true);
      }
      if (!hasTurn(live)) {
        this.markInterrupted(live, live.priorInterruption);
        this.armIdle(live);
      }
      this.options.onChange(live.record.id, "queue", undefined, {
        consumed: count < previous,
        continued: live.continued,
      });
    } else if (event.kind === "started") {
      this.markInterrupted(live, true);
      if (!wasStarted) {
        const candidates = live.pendingPrompts.filter((prompt) => canStartPrompt(live, prompt));
        const prompt =
          confirmedStart(live) ?? (candidates.length === 1 ? candidates[0] : undefined);
        if (prompt) {
          live.continued = prompt.continuation;
          live.pendingPrompts.splice(live.pendingPrompts.indexOf(prompt), 1);
          live.awaitingStartMessage = false;
        } else {
          live.awaitingStartMessage =
            candidates.length > 1 && live.chat.queue.followUp.length === 0;
          if (live.awaitingStartMessage) live.continued = false;
        }
      }
      this.clearIdle(live);
      if (!wasStarted) delete live.lastStopReason;
      this.setStatus(live, "busy");
      if (!live.awaitingStartMessage) {
        this.options.onChange(live.record.id, "queue", undefined, {
          consumed: false,
          continued: live.continued,
        });
      }
    } else if (event.kind === "finished") {
      live.workbench?.abort();
      delete live.workbench;
      delete live.cancelling;
      live.permissions.clear();
      if (live.awaitingStartMessage) live.continued = false;
      if (!wasStarted || live.awaitingStartMessage) {
        const started = confirmedStart(live);
        if (started) {
          live.continued = started.continuation;
          live.pendingPrompts.splice(live.pendingPrompts.indexOf(started), 1);
        } else {
          // Only one outstanding receipt can claim this finish, and only if it started a turn.
          const finish = Symbol();
          for (const prompt of live.pendingPrompts) {
            if (!prompt.disposition) prompt.earlyFinishes.add(finish);
          }
        }
      }
      if (!event.retainsQueue) {
        live.pendingPrompts = live.pendingPrompts.filter(
          (prompt) => prompt.disposition !== "queued",
        );
        for (const prompt of live.pendingPrompts) prompt.queueCleared = true;
        live.followUpContinuations.length = 0;
        if (hasQueue(live)) this.project(live, { kind: "queue", steering: [], followUp: [] });
      }
      live.priorInterruption = false;
      this.markInterrupted(live, live.pendingPrompts.length > 0 || hasQueue(live));
      live.awaitingStartMessage = false;
      this.setRouterStatus(live, undefined);
      if (event.outcome !== "cancelled") this.setWaiting(live, this.options.now());
      const settled =
        event.outcome === "failed"
          ? "failed"
          : event.outcome === "completed"
            ? live.continued
              ? "continued"
              : "reported"
            : undefined;
      live.continued = false;
      this.setStatus(live, "idle", undefined, settled);
      if (live.nativeStage) {
        if (event.outcome === "completed") live.nativeStage = "completed";
        void this.stop(live.record.id);
        return;
      }
      void this.refreshStats(live);
      this.armIdle(live);
    } else if (event.kind === "step") {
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
    } else if (event.kind === "effort") {
      live.thinkingLevel = event.level;
      this.publishModel(live);
    } else if (
      event.kind === "stream" &&
      event.message.role === "user" &&
      live.awaitingStartMessage
    ) {
      const text = textOf(event.message.content);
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
    }
    if (event.kind === "toolStarted" || event.kind === "message")
      this.options.onChange(live.record.id, "activity");
  }

  private setRouterStatus(live: Live, text: string | undefined): void {
    if (live.routerStatus === text) return;
    if (text === undefined) delete live.routerStatus;
    else live.routerStatus = text;
    this.publishChat(live);
  }

  /** Takes the agent's latest helper list. Only a change a page shows is published (the widget repeats each second). */
  private setChildren(live: Live, children: ChildRun[]) {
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

  private onExit(live: Live, reason: string) {
    delete live.cancelling;
    live.permissions.clear();
    this.clearIdle(live);
    live.priorInterruption = live.record.interrupted;
    live.pendingPrompts.length = 0;
    live.awaitingStartMessage = false;
    live.followUpContinuations.length = 0;
    live.continued = false;
    delete live.session;
    // The helpers' status came from this process. Their runners may live on, but nothing reports them now.
    if (live.children.length > 0) {
      live.children = [];
      this.publish(live, { type: "children", children: [] });
      this.options.onChange(live.record.id, "children");
    }
    this.setRouterStatus(live, undefined);
    this.revoke(live);
    const interrupted =
      live.chat.busy || hasActivity(live) || live.chat.compactingSince !== undefined;
    live.chat = interruptedChat(live.chat);
    for (const dialogId of [...live.dialogs.keys()]) this.closeDialog(live, dialogId);
    if (live.stopping) this.setStatus(live, "stopped");
    else {
      this.options.log.error("Agent session exited", { agent: live.record.id });
      this.setStatus(live, "failed", reason);
    }
    if (interrupted) this.publish(live, this.snapshotEvent(live));
    live.stopping = false;
    // An exit during startup is released by ensureRunning's finally instead.
    if (!live.starting) this.releaseSlot();
  }

  private async refreshStats(live: Live): Promise<void> {
    const session = live.session;
    const stats = session && this.runtime(live.record).operations?.stats;
    if (!session?.alive || !stats) return;
    try {
      const usage = await stats(session);
      if (session !== live.session) return;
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
    if (hasWork(live) || live.preparingContext || live.chat.compactingSince !== undefined)
      return false;
    if (!live.session?.alive || live.dialogs.size > 0) return false;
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
      if (live.stopping && live.session?.alive) freeing++;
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
