import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ApiError } from "@pi-spore/module-api";
import {
  applyPiEvent,
  type ChatAppend,
  type ChatCounts,
  type ChatHistoryPage,
  type ChatMarker,
  type ChatMessage,
  type ChatState,
  type ChatTurns,
  type ChatTurnsQuery,
  emptyChat,
} from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";
import type { SessionEvent } from "./runtime.js";
import { compactionMessage } from "./transcript.js";

/** Keep the existing web reducer and subscription format independent of the session protocol. */
export function projectEvent(
  chat: ChatState,
  event: SessionEvent,
  strip: (raw: Record<string, unknown>) => Record<string, unknown>,
  display = presentation(event),
) {
  if (!display) return;
  const clean = strip(display);
  return { chat: applyPiEvent(chat, clean), update: { type: "pi" as const, event: clean } };
}

function presentation(event: SessionEvent): Record<string, unknown> | undefined {
  switch (event.kind) {
    case "started":
      return { type: "agent_start" };
    case "finished":
      return { type: "agent_settled", aborted: event.outcome === "cancelled" };
    case "step":
      return { type: "turn_end" };
    case "stream":
      return { type: "message_start", message: event.message };
    case "text":
      return {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: event.chunk },
      };
    case "message":
      return { type: "message_end", message: event.message };
    case "toolStarted":
      return {
        type: "tool_execution_start",
        toolCallId: event.id,
        toolName: event.name,
        args: event.args,
      };
    case "toolProgress":
      return { type: "tool_execution_update", toolCallId: event.id, partialResult: event.partial };
    case "toolEnded":
      return {
        type: "tool_execution_end",
        toolCallId: event.id,
        isError: event.failed,
        result: event.result,
      };
    case "queue":
      return { type: "queue_update", steering: event.steering, followUp: event.followUp };
    case "compacting":
      return { type: "compaction_start", since: event.since };
    case "compacted":
      return { type: "compaction_end" };
    default:
      return undefined;
  }
}

export function restoredMessages(messages: ChatMessage[]) {
  return messages.reduce(
    (chat, message) => applyPiEvent(chat, { type: "message_end", message }),
    emptyChat(),
  ).messages;
}

export function interruptedChat(state: ChatState) {
  return { ...emptyChat(), messages: state.messages };
}

const PAGE_SIZE = 100;
const Message = Type.Object({ role: Type.String() });
const Text = Type.Object({ type: Type.Literal("text"), text: Type.String() });
const CompactionEntry = Type.Object({ type: Type.Literal("compaction") });

function excerpt(content: unknown): string {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.flatMap((block) => (Check(Text, block) ? [block.text] : [])).join("\n")
        : "";
  // Prompt hooks can append private context to the user's text.
  const [plain] = text.split(
    /(?:^|\n\n)(?:Private project context|Private card context update|First-task orientation|Memory request: |No memory request issued: |Review comments on your changes\. Address each one\.)/,
    1,
  );
  return (plain ?? "").trim().replace(/\s+/g, " ").slice(0, 120).toWellFormed();
}

function stale(): never {
  throw new ApiError(409, "history_changed", "Chat history changed. Reload the recent messages.");
}

function matches(a: ChatMessage, b: ChatMessage): boolean {
  // Pi gives a compaction its session timestamp only on disk.
  if (a.role === "compaction" && b.role === "compaction")
    return a.content === b.content && a.tokensBefore === b.tokensBefore;
  return isDeepStrictEqual(a, b);
}

/** A revision belongs to one registered chat and survives only extensions of its active parent chain. */
export class ChatHistory {
  private revision = randomUUID();
  private readonly cursors = new Map<string, number>();
  private branch: string[] = [];
  private recorded = 0;
  private messages: ChatMessage[] = [];
  private markers: ChatMarker[] = [];
  private turnCount = 0;
  private nextLive = 0;

  private counts(): ChatCounts {
    return {
      revision: this.revision,
      total: this.messages.length,
      turnCount: this.turnCount,
      markerCount: this.markers.length,
    };
  }

  private add(message: ChatMessage): void {
    const position = this.messages.push(message) - 1;
    const time =
      typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
        ? { timestamp: message.timestamp }
        : {};
    if (message.role === "user" && message.hidden !== true && message.display !== false) {
      this.markers.push({
        type: "user",
        position,
        ...time,
        ordinal: ++this.turnCount,
        excerpt: excerpt(message.content),
      });
    } else if (message.role === "compaction") {
      const { tokensBefore } = message;
      this.markers.push({
        type: "compaction",
        position,
        ...time,
        ...(typeof tokensBefore === "number" &&
        Number.isSafeInteger(tokensBefore) &&
        tokensBefore >= 0
          ? { tokensBefore }
          : {}),
      });
    }
  }

  /** RPC can lead or lag the file. Compare overlapping entries in order, not by timestamp. */
  reconcile(branch: string[], disk: ChatMessage[], running: boolean): boolean {
    const previous = this.messages.length;
    const changed =
      this.branch.some((hash, index) => branch[index] !== hash) ||
      (!running && disk.length < previous) ||
      disk.slice(this.recorded, previous).some((message, index) => {
        const live = this.messages[this.recorded + index];
        return live && !matches(live, message);
      });
    if (changed) {
      this.revision = randomUUID();
      this.cursors.clear();
    }
    this.branch = branch;
    if (changed || !running) this.nextLive = disk.length;
    if (!changed && disk.length === this.recorded) return false;
    // Keep sharing the loaded prefix with the full chat rather than retaining a second transcript.
    const old = this.messages;
    this.messages = [];
    this.markers = [];
    this.turnCount = 0;
    for (const [index, message] of disk.entries()) {
      this.add(!changed && index < this.recorded ? (old[index] ?? message) : message);
    }
    if (!changed) for (const message of old.slice(disk.length)) this.add(message);
    this.recorded = disk.length;
    return changed || previous !== this.messages.length;
  }

  recent(raw: Record<string, unknown>) {
    // A run ending can echo every message. An entry notification can contain a raw session record.
    const { messages: _messages, entry: _entry, ...event } = raw;
    if (event.type === "compaction_end") delete event.result;
    const history = this.append(raw);
    return { event, ...(history && { history }) };
  }

  private append(event: Record<string, unknown>): ChatAppend | undefined {
    let message: ChatMessage | undefined;
    if (event.type === "message_end" && Check(Message, event.message)) {
      if (event.message.role !== "system") message = event.message;
    } else if (event.type === "compaction_end" && !event.aborted) {
      message = compactionMessage(event.result);
    } else if (event.type === "entry_appended" && Check(CompactionEntry, event.entry)) {
      message = compactionMessage(event.entry);
    }
    if (!message) return;
    const ahead = this.messages[this.nextLive];
    if (!ahead || !matches(ahead, message)) {
      this.nextLive = this.messages.length;
      this.add(message);
    }
    return {
      ...this.counts(),
      position: this.nextLive++,
      ...(message.role === "compaction" ? { compaction: message } : {}),
    };
  }

  page(before?: string): ChatHistoryPage {
    const end = before === undefined ? this.messages.length : this.cursors.get(before);
    if (end === undefined) return stale();
    let start = Math.max(0, end - PAGE_SIZE);
    // Leave an entire call batch for the next page when possible. Never expand a page for a huge batch.
    if (start > 0 && this.messages[start]?.role === "toolResult") {
      let after = start;
      while (after < end && this.messages[after]?.role === "toolResult") after++;
      if (after < end) start = after;
    }
    const page: ChatHistoryPage = {
      ...this.counts(),
      start,
      messages: this.messages.slice(start, end),
    };
    if (start > 0) {
      page.before = createHash("sha256").update(`${this.revision}:${start}`).digest("hex");
      this.cursors.set(page.before, start);
    }
    return page;
  }

  turns(query: ChatTurnsQuery): ChatTurns {
    if (query.revision !== this.revision) return stale();
    const start = Number(query.start);
    return {
      ...this.counts(),
      start,
      markers: this.markers.slice(start, start + Number(query.limit)),
    };
  }
}
