/**
 * Chat state rebuilt from Pi's RPC events. The server keeps one per agent for snapshots; the web
 * app keeps one per open chat. Both use `applyPiEvent`, so they agree.
 *
 * Messages are Pi `AgentMessage` values, kept loosely typed: Pi may add roles and fields, and the chat only reads a
 * few of them.
 */

/**
 * An image block as the server sends it to pages. Pi's base64 `data` is replaced by `ref`, the SHA-256 of
 * that data, which the page fetches from `GET /api/agents/:id/images/:ref`. Snapshots and live events stay small.
 */
export interface ImageRef {
  type: "image";
  mimeType: string;
  ref: string;
  /** Decoded size in bytes. */
  bytes: number;
}

export function isImageRef(block: unknown): block is ImageRef {
  if (typeof block !== "object" || block === null) return false;
  const image = block as Record<string, unknown>;
  return (
    image.type === "image" && typeof image.ref === "string" && typeof image.mimeType === "string"
  );
}

export interface ChatMessage {
  role: string;
  timestamp?: number;
  content?: unknown;
  [field: string]: unknown;
}

export interface RunningTool {
  toolCallId: string;
  toolName: string;
  args: unknown;
  /** The latest partial result a tool reported. */
  partial?: unknown;
}

export interface ChatState {
  messages: ChatMessage[];
  /** The assistant message being streamed, if any. */
  streaming?: ChatMessage;
  running: RunningTool[];
  /** Calls in the current batch still awaiting a toolResult, even after execution ends. */
  pending: {
    toolCallId: string;
    ended?: { isError: boolean; details: unknown; images: ImageRef[] };
  }[];
  queue: { steering: string[]; followUp: string[] };
  compactingSince?: number;
  /** True between `agent_start` and `agent_settled`. */
  busy: boolean;
}

export const emptyChat = (): ChatState => ({
  messages: [],
  running: [],
  pending: [],
  queue: { steering: [], followUp: [] },
  busy: false,
});

type Block = Record<string, unknown>;
type Event = Record<string, unknown> & { type?: unknown };

/** What one agent did last shows in one short row on Home and in the chat page. */
const ACTIVITY_LIMIT = 80;

/** Where one text value becomes more than one line: CRLF, a lone CR, and the Unicode line separators, not only LF. */
const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/;

/** Cut an activity line to at most 80 characters, the last one an ellipsis. */
function activityLine(text: string): string {
  return text.length <= ACTIVITY_LIMIT ? text : `${text.slice(0, ACTIVITY_LIMIT - 1)}…`;
}

/** The one argument of a tool call worth showing: its command, or its path. Never its result. */
function toolArgument(toolName: string, args: unknown): string | undefined {
  const key =
    toolName === "bash"
      ? "command"
      : toolName === "read" || toolName === "edit" || toolName === "write"
        ? "path"
        : undefined;
  if (key === undefined || typeof args !== "object" || args === null) return undefined;
  const value = (args as Record<string, unknown>)[key];
  if (typeof value !== "string") return undefined;
  const line = (value.split(LINE_BREAK)[0] ?? "").trim();
  return line === "" ? undefined : line;
}

/**
 * What an agent does with one tool, as one line: `"<verb> <tool>: <arg>"`, with the argument left out for a tool
 * whose argument the row would not show. The verb says whether it runs now or ran last (`Running`, `Ran`).
 */
export function toolActivity(verb: string, toolName: string, args: unknown): string {
  const argument = toolArgument(toolName, args);
  return activityLine(
    argument === undefined ? `${verb} ${toolName}` : `${verb} ${toolName}: ${argument}`,
  );
}

/**
 * What the agent did last, as one short line, or undefined when the chat has shown nothing yet. A tool that
 * runs now comes first, then the last step of the newest finished message: the tool it called, or what it said.
 * It reads only finished messages and running tools, never streamed text and never a tool's result.
 */
export function chatActivity(chat: ChatState): string | undefined {
  const running = chat.running.at(-1);
  if (running) return toolActivity("Running", running.toolName, running.args);
  for (const message of chat.messages.toReversed()) {
    if (message.role !== "assistant") continue;
    const content: Block[] = Array.isArray(message.content) ? (message.content as Block[]) : [];
    const call = content.findLast((block) => block.type === "toolCall");
    if (call) return toolActivity("Ran", String(call.name ?? "a tool"), call.arguments);
    // A message with only thinking or no content at all is not something the agent did visibly.
    const said = content
      .filter((block) => block.type === "text")
      .map((block) => String(block.text ?? ""))
      .join("\n")
      .split(LINE_BREAK)
      .find((line) => line.trim() !== "");
    if (said !== undefined) return activityLine(`Replied: ${said.trim()}`);
  }
  return undefined;
}

/**
 * The physical model the router picked for a virtual model such as `spore/auto`, or undefined before any answer.
 * Pi records the physical model on each assistant message, so this follows reloads and reconnects.
 */
export function routedModel(chat: ChatState): { provider: string; id: string } | undefined {
  const messages = chat.streaming ? [...chat.messages, chat.streaming] : chat.messages;
  for (const message of messages.toReversed()) {
    if (
      message.role === "assistant" &&
      typeof message.provider === "string" &&
      typeof message.model === "string"
    ) {
      return { provider: message.provider, id: message.model };
    }
  }
  return undefined;
}

function sameMessage(a: ChatMessage, b: ChatMessage): boolean {
  if (a.role !== b.role) return false;
  if (a.role === "toolResult") {
    return typeof a.toolCallId === "string" && a.toolCallId !== "" && a.toolCallId === b.toolCallId;
  }
  return a.timestamp !== undefined && a.timestamp === b.timestamp;
}

function withMessage(messages: ChatMessage[], message: ChatMessage): ChatMessage[] {
  const index = messages.findIndex((existing) => sameMessage(existing, message));
  if (index === -1) return [...messages, message];
  const next = [...messages];
  next[index] = message;
  return next;
}

/** Applies one `assistantMessageEvent` (text, thinking, and tool-call block deltas) to the streaming message. */
function applyDelta(message: ChatMessage, delta: Event): ChatMessage {
  const content: Block[] = Array.isArray(message.content) ? [...(message.content as Block[])] : [];
  const index = typeof delta.contentIndex === "number" ? delta.contentIndex : -1;
  const block = index >= 0 ? { ...(content[index] ?? {}) } : undefined;
  switch (delta.type) {
    case "text_start":
      if (block) content[index] = { type: "text", text: "" };
      break;
    case "thinking_start":
      if (block) content[index] = { type: "thinking", thinking: "" };
      break;
    case "toolcall_start":
      if (block)
        content[index] = {
          type: "toolCall",
          id: delta.id,
          name: delta.toolName,
          arguments: {},
          argsText: "",
        };
      break;
    case "text_delta":
      if (block)
        content[index] = {
          ...block,
          type: "text",
          text: `${block.text ?? ""}${String(delta.delta ?? "")}`,
        };
      break;
    case "thinking_delta":
      if (block) {
        content[index] = {
          ...block,
          type: "thinking",
          thinking: `${block.thinking ?? ""}${String(delta.delta ?? "")}`,
        };
      }
      break;
    case "toolcall_delta":
      if (block)
        content[index] = {
          ...block,
          argsText: `${block.argsText ?? ""}${String(delta.delta ?? "")}`,
        };
      break;
    case "text_end":
      if (block) content[index] = { type: "text", text: delta.content };
      break;
    case "thinking_end":
      if (block) content[index] = { type: "thinking", thinking: delta.content };
      break;
    case "toolcall_end":
      if (block && typeof delta.toolCall === "object" && delta.toolCall !== null) {
        content[index] = { type: "toolCall", ...(delta.toolCall as Block) };
      }
      break;
    default:
      return message;
  }
  return { ...message, content };
}

/** Applies one Pi RPC event. Unknown events leave the state as it is. */
export function applyPiEvent(state: ChatState, raw: unknown): ChatState {
  if (typeof raw !== "object" || raw === null) return state;
  const event = raw as Event;
  switch (event.type) {
    case "compaction_start":
      return typeof event.since === "number" ? { ...state, compactingSince: event.since } : state;
    case "compaction_end": {
      const { compactingSince: _since, ...rest } = state;
      return rest;
    }
    case "turn_start":
    case "turn_end":
    case "agent_start":
    case "agent_settled": {
      const { streaming: _lost, ...rest } = state;
      const busy = event.type === "agent_start" || (state.busy && event.type !== "agent_settled");
      return { ...rest, busy, running: [], pending: [] };
    }
    case "message_start": {
      const message = event.message as ChatMessage | undefined;
      if (!message) return state;
      return message.role === "assistant" ? { ...state, streaming: message, pending: [] } : state;
    }
    case "message_update": {
      if (!state.streaming || typeof event.assistantMessageEvent !== "object") return state;
      return {
        ...state,
        streaming: applyDelta(state.streaming, event.assistantMessageEvent as Event),
      };
    }
    case "message_end": {
      const message = event.message as ChatMessage | undefined;
      if (!message) return state;
      const messages = withMessage(state.messages, message);
      if (message.role === "toolResult") {
        const pending = state.pending.filter((call) => call.toolCallId !== message.toolCallId);
        return { ...state, messages, pending };
      }
      if (message.role !== "assistant") return { ...state, messages };
      const { streaming: _done, ...rest } = state;
      const pending =
        state.busy && message.stopReason === "toolUse" && Array.isArray(message.content)
          ? (message.content as Block[]).flatMap((block) =>
              block.type === "toolCall" && typeof block.id === "string" && block.id
                ? [{ toolCallId: block.id }]
                : [],
            )
          : [];
      return { ...rest, messages, pending };
    }
    case "tool_execution_start":
      return {
        ...state,
        running: [
          ...state.running.filter((tool) => tool.toolCallId !== event.toolCallId),
          {
            toolCallId: String(event.toolCallId),
            toolName: String(event.toolName),
            args: event.args,
          },
        ],
      };
    case "tool_execution_update":
      return {
        ...state,
        running: state.running.map((tool) =>
          tool.toolCallId === event.toolCallId ? { ...tool, partial: event.partialResult } : tool,
        ),
      };
    case "tool_execution_end": {
      const result = event.result as Block | undefined;
      const partial = state.running.find((tool) => tool.toolCallId === event.toolCallId)?.partial as
        | Block
        | undefined;
      const preview = partial?.content ?? partial;
      const images = Array.isArray(result?.content) ? result.content.filter(isImageRef) : [];
      const ended = {
        isError: event.isError === true,
        details: result?.details ?? partial?.details,
        images: !images.length && Array.isArray(preview) ? preview.filter(isImageRef) : images,
      };
      return {
        ...state,
        running: state.running.filter((tool) => tool.toolCallId !== event.toolCallId),
        pending: state.pending.map((call) =>
          call.toolCallId === event.toolCallId ? { ...call, ended } : call,
        ),
      };
    }
    case "queue_update":
      return {
        ...state,
        queue: {
          steering: Array.isArray(event.steering) ? (event.steering as string[]) : [],
          followUp: Array.isArray(event.followUp) ? (event.followUp as string[]) : [],
        },
      };
    default:
      return state;
  }
}
