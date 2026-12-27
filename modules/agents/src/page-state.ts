import {
  type Agent,
  type AgentDialog,
  type AgentModel,
  applyPiEvent,
  type ChatAppend,
  type ChatHistoryPage,
  type ChatMessage,
  type ChatState,
  type ChatWindow,
  type ChildRun,
  type ContextUsage,
  emptyChat,
  toolActivity,
} from "@pi-spore/shared";

export interface Notice {
  /** Stable across the list dropping older notices, for React keys. */
  id: number;
  level: string;
  message: string;
}

export interface ReadingWindow {
  history: ChatWindow;
  messages: ChatMessage[];
}

export interface PageState {
  agent?: Agent;
  model?: AgentModel;
  thinkingLevel?: string;
  contextUsage?: ContextUsage;
  dialogs: AgentDialog[];
  chat: ChatState;
  history?: ChatWindow;
  reset?: number;
  /** Background pi-subagents helpers of the worker. */
  children: ChildRun[];
  /** The latest extension notices, newest last. */
  notices: Notice[];
}

export const emptyPage = (): PageState => ({
  dialogs: [],
  chat: emptyChat(),
  children: [],
  notices: [],
});

const MAX_NOTICES = 5;

type Event = { type?: unknown } & Record<string, unknown>;

function prepend(state: PageState, page: ChatHistoryPage): PageState {
  const history = state.history;
  if (history?.revision !== page.revision || page.start + page.messages.length !== history.start)
    return state;
  const { before: _old, ...counts } = history;
  return {
    ...state,
    history: { ...counts, start: page.start, ...(page.before && { before: page.before }) },
    chat: { ...state.chat, messages: [...page.messages, ...state.chat.messages] },
  };
}

export function reducePage(state: PageState, raw: unknown): PageState {
  if (typeof raw !== "object" || raw === null) return state;
  const event = raw as Event;
  switch (event.type) {
    case "earlier":
      return prepend(state, event.page as ChatHistoryPage);
    case "snapshot": {
      const history = event.history as ChatWindow | undefined;
      const next: PageState = {
        ...(history && { history }),
        ...(state.reset && { reset: state.reset }),
        agent: event.agent as Agent,
        dialogs: (event.dialogs as AgentDialog[] | undefined) ?? [],
        chat: (event.chat as ChatState | undefined) ?? emptyChat(),
        children: (event.children as ChildRun[] | undefined) ?? [],
        notices: state.notices,
      };
      if (event.model) next.model = event.model as AgentModel;
      if (typeof event.thinkingLevel === "string") next.thinkingLevel = event.thinkingLevel;
      if (event.contextUsage) next.contextUsage = event.contextUsage as ContextUsage;
      const previous = state.history
        ? { history: state.history, messages: state.chat.messages }
        : (event.resume as ReadingWindow | undefined);
      if (previous && history) {
        const old = previous.history;
        if (old.revision !== history.revision || old.total < history.start) {
          next.reset = (state.reset ?? 0) + 1;
          next.notices = [];
        } else if (old.start < history.start) {
          return prepend(next, {
            ...old,
            messages: previous.messages.slice(0, history.start - old.start),
          });
        }
      }
      return next;
    }
    case "pi": {
      const history = state.history;
      const write = event.history as ChatAppend | undefined;
      if (write && write.revision !== history?.revision) return state;
      const chat = applyPiEvent(state.chat, event.event);
      if (!history) return { ...state, chat };
      // The file can lead RPC. Only a positioned write at the live edge adds a message.
      const messages = state.chat.messages;
      if (!write || write.position !== history.total)
        return { ...state, chat: chat.messages === messages ? chat : { ...chat, messages } };
      const { position: _position, compaction, ...counts } = write;
      const message = compaction ?? (event.event as { message: ChatMessage }).message;
      return {
        ...state,
        history: { ...history, ...counts },
        chat: { ...chat, messages: [...messages, message] },
      };
    }
    case "children":
      return { ...state, children: event.children as ChildRun[] };
    case "agent":
      return { ...state, agent: event.agent as Agent };
    case "status": {
      if (!state.agent) return state;
      const { error: _old, ...agent } = state.agent;
      return {
        ...state,
        agent: {
          ...agent,
          status: event.status as Agent["status"],
          statusSince: event.since as number,
          ...(typeof event.error === "string" ? { error: event.error } : {}),
        },
      };
    }
    case "model": {
      const { model: _model, thinkingLevel: _thinking, ...rest } = state;
      return {
        ...rest,
        ...(event.model ? { model: event.model as AgentModel } : {}),
        ...(typeof event.thinkingLevel === "string" ? { thinkingLevel: event.thinkingLevel } : {}),
      };
    }
    case "stats": {
      const { contextUsage: _usage, ...rest } = state;
      return {
        ...rest,
        ...(event.contextUsage ? { contextUsage: event.contextUsage as ContextUsage } : {}),
      };
    }
    case "dialog": {
      const dialog = event.dialog as AgentDialog;
      return {
        ...state,
        dialogs: [...state.dialogs.filter((open) => open.id !== dialog.id), dialog],
      };
    }
    case "dialog_closed":
      return { ...state, dialogs: state.dialogs.filter((open) => open.id !== event.dialogId) };
    case "notice": {
      const level = String(event.level);
      const message = String(event.message);
      // The id comes from the last notice before any are dropped, so it never repeats.
      const id = (state.notices.at(-1)?.id ?? 0) + 1;
      // Info notices (the per-reply TPS line) are stale at once: a new one replaces the old ones.
      // Any other notice replaces an exact repeat, so a warning sent per request shows once.
      const kept = state.notices.filter((n) =>
        level === "info" ? n.level !== "info" : n.level !== level || n.message !== message,
      );
      return {
        ...state,
        notices: [...kept, { id, level, message }].slice(-MAX_NOTICES),
      };
    }
    default:
      return state;
  }
}

/**
 * What the agent is doing right now, for the working indicator, or undefined when it is not working. Derived from
 * the state, so it follows reconnects and snapshots without extra events.
 */
export function activity(state: PageState): string | undefined {
  if (state.chat.compactingSince !== undefined) return "Compacting conversation…";
  const status = state.agent?.status;
  if (status === "waiting") return "Waiting for a free agent slot";
  if (status === "starting") return "Starting the agent";
  if (status !== "busy" && !state.chat.busy) return undefined;
  const tool = state.chat.running.at(-1);
  if (tool) return toolActivity("Running", tool.toolName, tool.args);
  const content = state.chat.streaming?.content;
  const last = Array.isArray(content)
    ? (content.at(-1) as { type?: unknown; name?: unknown } | undefined)
    : undefined;
  if (last?.type === "text") return "Writing";
  if (last?.type === "toolCall") return `Preparing ${String(last.name ?? "a tool")}`;
  // No output yet, or thinking: models think before their first visible token.
  return "Thinking";
}

/** The physical model of the newest answer. */
export function routedModel({ chat }: PageState) {
  const reply = chat.streaming ?? chat.messages.findLast((message) => message.role === "assistant");
  if (typeof reply?.provider !== "string" || typeof reply.model !== "string") return;
  return {
    provider: reply.provider,
    id: reply.model,
    ...(typeof reply.thinkingLevel === "string" ? { thinkingLevel: reply.thinkingLevel } : {}),
  };
}
