import { defineInterface } from "@pi-spore/module-api";
import type {
  Agent,
  AgentDialog,
  AgentModel,
  AgentRole,
  ChatKind,
  ChildRun,
  MemoryScope,
  ModelServerView,
  NativeEffort,
  NativeRuntime,
  StageRole,
  ThinkingLevel,
  Workspace,
  workspaceTool,
} from "@pi-spore/shared";
import type { ChatEvidence } from "./chat-evidence.js";
import type { RoleDefaults } from "./launch.js";
import type { TaskLists } from "./tasks.js";

/**
 * What changed about an agent. `chat`: its title or active flag. `helpers`: the number of running helpers.
 * `user-stop`: an explicit stop, distinct from a process stopping during shutdown.
 * `delivery-ended`: a continuation was marked delivered after its turn had already ended.
 * `children`: its child run list, a step, a state, or a current tool, so a reader of `liveState` can follow it
 * while `helpers` stays rare for Home. `working`: its `workingFor` label. `activity`: its `activity` text.
 * `delivery`: the error of its pending delivery was set or cleared.
 * `queue`: the follow-up queue changed; the listener's fourth argument carries consumption and continuation.
 * `turn`: one model response ended; the listener's third argument carries its outcome.
 */
export type AgentChange =
  | "status"
  | "user-stop"
  | "delivery-ended"
  | "dialog"
  | "waiting"
  | "chat"
  | "model"
  | "helpers"
  | "children"
  | "working"
  | "activity"
  | "delivery"
  | "queue"
  | "turn";

/** Whether a follow-up was consumed and whether it continues an exchange. */
export interface AgentQueueUpdate {
  consumed: boolean;
  continued: boolean;
}

/** Only a terminal, non-cancelled session event gives the idle transition an outcome. */
export type AgentChangeListener = (
  agentId: string,
  change: AgentChange,
  settled?: "reported" | "continued" | "failed",
  queue?: AgentQueueUpdate,
) => void;

/** What an agent's live process shows now, for the agent graph. Models are `provider/id`. */
export interface AgentLiveState {
  /** The model in memory, else the one stored on the agent's row. */
  model?: string;
  /** The physical model of its newest answer, when it is not `model` (a virtual model routed it). */
  routedModel?: string;
  children: ChildRun[];
}

/** One agent with what Home shows about it. */
export interface AgentAttention {
  agent: Agent;
  /** When the agent entered its current status. */
  since: number;
  dialogs: { dialog: AgentDialog; openedAt: number }[];
  /**
   * When its last run ended without an abort, so it waits for the user. Cleared when the user sends it a message,
   * opens its chat, or dismisses it.
   */
  waitingSince?: number;
  /**
   * What it did last, as one short line, from its live chat: a tool that runs now, the tool it called last, or its
   * reply. `"Asked a question"` while a dialog waits for the user. Absent before the chat shows anything.
   */
  activity?: string;
}

/** What a launch hook adds to one agent's Pi process. */
export interface LaunchContext {
  env?: Record<string, string>;
  /**
   * Replaces the agent's tool allowlist for this launch: `--tools <these> --exclude-tools mcp__*`. At most one hook
   * may give it for one agent.
   */
  tools?: readonly string[];
  /**
   * The role whose model and thinking defaults this agent uses in place of its own, such as `coordinator` for a run's
   * coordinator chat. At most one hook may give it for one agent.
   */
  role?: string;
}

export type LaunchHook = (agent: Agent, workspace: Workspace) => LaunchContext | undefined;

/** What a fresh agent needs to pick up this agent's work, read from its session file. */
export interface AgentHandoff {
  sessionFile?: string;
  /** The text blocks of the last assistant message that has text, cut to 1,500 characters. */
  lastText?: string;
  /** The last 15 tool calls, oldest first. `head` is the first line of JSON.stringify(arguments), cut to 120 characters. */
  toolCalls: { name: string; head: string }[];
}

/** One model call: one assistant message of an agent. No prompt, reply, thinking, or tool text. */
export interface ModelCall {
  agentId: string;
  workspaceId: string;
  role: AgentRole;
  kind: ChatKind;
  sessionFile?: string;
  /** The chat's model as `provider/id`, such as `spore/auto`; undefined when unknown. */
  requestedModel?: string;
  /** The physical model that answered (the message's `provider` and `model`). */
  provider: string;
  model: string;
  thinkingLevel?: string;
  /** Pi's message `timestamp`: set in the provider call just before the request is sent, after the router's work. */
  startedAt: number;
  /** Server time of the first streamed text, thinking, or tool-call delta of this message. Undefined when none came. */
  firstTokenAt?: number;
  /** `startedAt + durationMs` when Pi gives `durationMs`, else the server time of `message_end`. */
  endedAt: number;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    /** Pi's `usage.cost.total`: dollars for this call. Undefined when Pi reported none. */
    cost?: number;
  };
  stopReason: string;
  errorMessage?: string;
}

/**
 * Receives the original user submission, including slash commands, never a delivery.
 * For non-commands the returned function runs inside the prompt transaction.
 */
export type UserPromptHook = (
  agent: Agent,
  message: string,
) => Promise<(() => string | undefined) | undefined>;

export interface DeliveryQuery {
  query: string;
  queryTruncated: boolean;
}

export interface DeliveryNotice {
  scope: MemoryScope;
  id: string;
}

export interface DeliveryContext {
  /** Undefined finishes an obsolete delivery without prompting Pi. */
  text: string | undefined;
  /** Runs in the transaction that marks the delivery done. */
  commit?(): void;
}

export type DeliveryContextHook = (
  workspace: Workspace,
  query: DeliveryQuery | DeliveryNotice,
) => Promise<DeliveryContext>;

export class QuestionInterrupted extends Error {}

/** Called when the isolated process is ready. Recheck access and claim before sending. */
export type DispatchQuestion = (send: (evidence: string) => Promise<string>) => Promise<string>;

export interface PeerDeliveryHooks {
  check(id: string, agentId: string, notice: boolean): void;
  settled(id: string, delivered: boolean): void;
}

/** A local MCP connection: one JSON-RPC message in, one response (none for a notification). */
export interface Workbench {
  (message: string): Promise<string | undefined>;
  /** Native stages hold one submission until the session finishes normally. */
  submission?: {
    turn: string;
    workerFile?: string;
    isolated?: {
      binding: string;
      access: "isolated" | "workspace";
      cli?: "installed";
      worker: boolean;
      schema: ReturnType<typeof workspaceTool>;
      open(deadline: number): Promise<void>;
      check(): Promise<void>;
      operate(value: unknown): Promise<string>;
    };
    requireCurrent(): void;
    prepare(deadline: number): Promise<() => void>;
  };
}

export type OpenWorkbench = (
  agent: Agent,
  workspace: Workspace,
  context: LaunchContext,
  signal: AbortSignal,
  current: () => boolean,
) => Workbench;

export interface Agents {
  setWorkbench(open: OpenWorkbench): void;
  answerProjectQuestion(
    checkAccess: () => Promise<void>,
    dispatch: DispatchQuestion,
  ): Promise<string>;
  /**
   * Queues a message for the agent as a durable delivery: a prompt when it is idle, a follow-up when
   * it is busy, a start first when it is stopped. A parked workspace keeps it until it is resumed. The row and its
   * job on the runner are written at once, so a caller inside `store.transaction` commits them together with its own
   * changes. A continuation resumes an existing exchange rather than producing a new report. A chat-bound
   * continuation stays with that chat across moveDeliveries and dropDeliveries; its owner handles cancellation.
   */
  deliver(
    agentId: string,
    message: string,
    context?:
      | DeliveryQuery
      | DeliveryNotice
      | "continuation"
      | "chat-bound"
      | "peer"
      | "peer-notice",
  ): string;
  setPeerDeliveryHooks(hooks: PeerDeliveryHooks): void;
  deliveryPending(deliveryId: string): boolean;
  deliveryState(deliveryId: string): "pending" | "failed" | "done" | "missing";
  /** Cancels just this delivery. Returns false if it is no longer pending. */
  cancelDelivery(deliveryId: string): boolean;
  /** Cancel only pending private context notices, leaving all other messages in place. */
  dropNotices(agentId: string): void;
  /** Only the query or note identity is queued. Prepare after startup on every send attempt. */
  setDeliveryContext(prepare: DeliveryContextHook): void;
  /**
   * The workspace's active worker chat, created first if the workspace has none yet, as `POST /api/agents` does.
   * Throws a 404 ApiError for an unknown workspace. `model` (`provider/id`) is the model of a chat created by this
   * call; an existing chat keeps its own.
   */
  activeWorker(
    workspaceId: string,
    options?: { model?: string; requireCurrent?: () => void },
  ): Promise<Agent>;
  /**
   * Creates a pipeline stage agent: kind `stage`, active, with the given role, title, and model (`provider/id`).
   * It starts no process. A caller runs it in `store.transaction` together with `deliver`, so the agent starts only
   * through its delivery after the commit. Throws a 404 ApiError for an unknown workspace.
   */
  createStage(
    workspaceId: string,
    stage: {
      role: StageRole;
      title: string;
      model?: string;
      runtime?: NativeRuntime;
      effort?: NativeEffort;
      thinking?: ThinkingLevel;
    },
  ): Agent;
  checkNative(runtime: NativeRuntime, cli?: "installed"): Promise<void>;
  /** The model and thinking level a role gets from the user's pi-subagents settings. */
  roleDefaults(role: string): Promise<RoleDefaults>;
  /**
   * Cached unmanaged models from Pi plus the desktop's current selectable server models. Throws the
   * 502 `models_unavailable` ApiError when Pi's list cannot be read. An agent that blocks on this call (a bridge
   * request) passes its id as `callerAgentId`; its own process answers when it runs, so no second process starts.
   */
  availableModels(callerAgentId?: string): Promise<AgentModel[]>;
  /** Rejects a new choice of an unavailable managed model. Manual overrides need not be listed. */
  checkModelSelection(ref: string): void;
  /** Forces discovery for an already trusted name. A failed discovery returns display-only history. */
  refreshModelServer(name: string): Promise<ModelServerView>;
  /**
   * The distinct physical models (`provider/id`) Pi recorded on the agent's assistant messages, in the order they
   * first appear. Empty when the agent has no session yet.
   */
  modelsUsed(agentId: string): Promise<string[]>;
  /**
   * Why the agent's last run failed. For a `failed` agent it is the status error. While the run is not over (`busy`,
   * `starting`, `waiting`), while a prompt Pi took has not started, and while a delivery waits with no error, it is
   * undefined: a new run is on its way. Otherwise it is the `errorMessage` of the last assistant message in the
   * session file when Pi ended that turn with `stopReason: "error"` (a provider that refused), or a fixed text when
   * the message has none; `provider` is that message's provider, the model server that failed. Before the session
   * file, it returns the error of a pending delivery Pi refused; that error counts even while another prompt waits to
   * start. Only the assistant error has a `provider`. Undefined without a session. Throws a 404 ApiError for an unknown
   * id.
   */
  turnError(agentId: string): Promise<{ error: string; provider?: string } | undefined>;
  /**
   * True when the agent's last run ended on its own and nothing new waits for it: the agent is `idle`, it had no
   * pending delivery when asked and has none when the answer comes, and the last assistant message in its session ended with a `stopReason` other than "error"
   * or "aborted". A prompt Pi took but has not started counts as not ended. False without a session or an
   * assistant message. Throws a 404 ApiError for an unknown id.
   */
  endedRun(agentId: string): Promise<boolean>;
  /**
   * What a fresh agent needs to pick up this agent's work. Tool calls give their name and the start of their
   * arguments, never tool results, since a result may hold secrets. Without a session it has no `lastText` and an empty
   * `toolCalls`. Throws a 404 ApiError for an unknown id.
   */
  handoff(agentId: string): Promise<AgentHandoff>;
  /** Sets the agent's title. It joins the caller's `store.transaction`. Throws a 404 ApiError for an unknown id. */
  rename(agentId: string, title: string): void;
  /** One agent (chat). Throws a 404 ApiError for an unknown id. */
  get(agentId: string): Agent;
  /** The agent's live model, routed model, and child runs. Throws a 404 ApiError for an unknown id. */
  liveState(agentId: string): AgentLiveState;
  /**
   * Marks the agent as working for something while it is idle or stopped, such as a pipeline run, so Home and the
   * workspace list show it as working, not done. Each `source` (the caller's module id) has its own label, so two
   * modules do not overwrite each other; the view joins the labels in source name order. `undefined` clears that
   * source's label. The label is in memory only. It does not touch the wait for the user. Does nothing when that
   * source's label is unchanged. Throws a 404 ApiError for an unknown id.
   */
  setWorkingFor(agentId: string, source: string, label: string | undefined): void;
  /**
   * Marks the workspace as working for something, such as a running pipeline run, so its list row shows it as working
   * even when it has no worker chat, or one that is idle or stopped. `undefined` clears it. The label is in
   * memory only, like an agent's, and does not touch the wait for the user. Does nothing when unchanged. It does not
   * check the workspace id.
   */
  setWorkspaceWorkingFor(workspaceId: string, label: string | undefined): void;
  /** The workspace working labels by workspace id, as `setWorkspaceWorkingFor` set them. */
  workspacesWorkingFor(): ReadonlyMap<string, string>;
  /** Called after a workspace's working label changes, with that workspace id. */
  onWorkspaceWorkingFor(listener: (workspaceId: string) => void): void;
  chatEvidence: ChatEvidence;
  tasks: TaskLists;
  /** True for a chat the user closed. Throws a 404 ApiError for an unknown id. */
  isClosed(agentId: string): boolean;
  /**
   * The file, role, agent id, and kind of each Pi session in the workspace, oldest first, so a
   * reader of session files can tell which role and agent used the tokens in each.
   */
  sessionRoles(
    workspaceId: string,
  ): { sessionFile: string; role: AgentRole; agentId: string; kind: ChatKind }[];
  checkProjectWiki(runtime: NativeRuntime): void;
  nativeSession(
    agentId: string,
    turn: string,
  ): { session: string; model: string; effort: NativeEffort } | undefined;
  /** Every agent (chat) of the workspace, closed ones too, oldest first. */
  inWorkspace(workspaceId: string): Agent[];
  /**
   * Stops the agent's process, as `POST /api/agents/:id/stop` does. Its session file keeps the conversation. Throws a
   * 404 ApiError for an unknown id.
   */
  stop(agentId: string): Promise<void>;
  /**
   * Deletes the agent's `pending` deliveries and cancels their jobs. It joins the caller's `store.transaction`, so
   * the caller commits it together with its own changes.
   */
  dropDeliveries(agentId: string): void;
  /**
   * Gives the pending deliveries of `fromAgentId` to `toAgentId`, oldest first, after the rows `toAgentId` already
   * has. It joins the caller's `store.transaction`.
   */
  moveDeliveries(fromAgentId: string, toAgentId: string): void;
  /** All open chats by default. Home needs live chats plus outstanding requests, failures and dialogs. */
  attention(home?: { asking: ReadonlySet<string> }): AgentAttention[];
  /**
   * Called after an agent's status, dialogs, or waiting mark change, and with `chat` after its title or active flag
   * changed (an older worker chat is not active).
   */
  onChange(listener: AgentChangeListener): void;
  /**
   * Runs after a worker chat becomes its workspace's active worker chat: a new one from `POST /api/agents/chats` or
   * from `activeWorker`, or an older one made active by `POST /api/agents/:id/activate`. It gets the new active
   * agent. The row is written and the old chat retired by then. It must be synchronous. A throw is logged and does
   * not undo the chat change.
   */
  afterWorkerChange(listener: (agent: Agent) => void): void;
  /**
   * Runs on each assistant message an agent's process ends (Pi's `message_end`), with its times and token counts. It
   * must be synchronous. A throw is logged and does not touch the chat.
   */
  onModelCall(listener: (call: ModelCall) => void): void;
  /**
   * Runs before retention deletes a closed chat's row, so a module drops what it holds for that agent. It
   * must be safe to run again: a throw is logged and the chat stays for the next sweep.
   */
  beforeDeleteChat(listener: (agentId: string) => void): void;
  /**
   * Runs at each launch of an agent's process, so a module can add environment variables, replace the tools, and name
   * the role whose defaults it uses. It also runs when a chat's history first loads, to show that role's model. It
   * must be synchronous and cheap. The bridge token's read-only flag does not change. Throws when two hooks give
   * `tools`, or two give `role`, for one agent.
   */
  addLaunchContext(hook: LaunchHook): void;
  /**
   * Runs for each prompt of a chat, inside a `store.transaction`. It returns text to add to the message, or undefined,
   * and marks what it took as taken in the same transaction. When a hook adds text, the message goes out as a durable
   * delivery of the whole text, with the prompt's images and steer choice, so the mark and the message commit
   * together. It must be synchronous.
   */
  addPromptHook(hook: (agent: Agent) => string | undefined): void;
  addUserPromptHook(hook: UserPromptHook): void;
}

export const AgentsKey = defineInterface<Agents>("agents", "agents");
