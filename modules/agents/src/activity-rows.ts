import { type ChatMessage, type ImageRef, isImageRef, type RunningTool } from "@pi-spore/shared";

type Block = Record<string, unknown>;

const categories = new Map([
  ["read", "read"],
  ["artifacts_read", "read"],
  ["fetch_content", "read"],
  ["get_search_content", "read"],
  ["ls", "listing"],
  ["grep", "search"],
  ["find", "search"],
  ["web_search", "search"],
  ["bash", "command"],
  ["edit", "edit"],
  ["write", "write"],
  ["check", "check"],
  ["run_action", "run"],
]);

function resultState(name: string, result: ChatMessage) {
  if (result.isError) return "error";
  if (name !== "check" && name !== "run_action") return "done";
  const details = result.details;
  const status = details && typeof details === "object" && "status" in details && details.status;
  switch (status) {
    case "succeeded":
      return "done";
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "queued":
    case "running":
      // A background result records the launch, not the run's current state.
      return "launched";
    default:
      return "unknown";
  }
}

export interface Call {
  key: string;
  name: string;
  args: unknown;
  output: unknown;
  images: ImageRef[];
  state: ReturnType<typeof resultState> | "running" | "queued" | "waiting";
}

type Part =
  | { type: "text" | "thinking"; text: string }
  | { type: "image"; image: ImageRef }
  | { type: "calls"; calls: Call[] };

export interface ActivityRow {
  message: ChatMessage;
  parts: Part[];
  key: string;
}

function describeCall(
  key: string,
  block: Block,
  result: ChatMessage | undefined,
  tool: RunningTool | undefined,
  queued: boolean,
): Call {
  const name = String(block.name ?? tool?.toolName ?? "tool");
  const partial = tool?.partial;
  const output = result
    ? result.content
    : partial && typeof partial === "object" && "content" in partial
      ? partial.content
      : partial;
  return {
    key,
    name,
    args:
      block.arguments && Object.keys(block.arguments).length
        ? block.arguments
        : block.argsText || tool?.args || block.arguments,
    output,
    images: Array.isArray(output) ? output.filter(isImageRef) : [],
    state: result ? resultState(name, result) : tool ? "running" : queued ? "queued" : "waiting",
  };
}

function blocksOf(message: ChatMessage): Block[] {
  return Array.isArray(message.content) ? (message.content as Block[]) : [];
}

export function activityRows(
  messages: readonly ChatMessage[],
  streaming: ChatMessage | undefined,
  running: readonly RunningTool[],
  busy: boolean,
): ActivityRow[] {
  const transcript = streaming ? [...messages, streaming] : [...messages];
  const results = new Map<string, ChatMessage>();
  const callIds = new Set<string>();
  const queued = new Set<string>();
  // Only the current batch can have calls waiting to start. Older gaps aren't a queue.
  const current = streaming ?? messages.findLast((message) => message.role !== "toolResult");
  for (const message of transcript) {
    const id = message.toolCallId;
    if (message.role === "toolResult" && typeof id === "string" && id) results.set(id, message);
    if (message.role !== "assistant") continue;
    for (const block of blocksOf(message)) {
      if (block.type !== "toolCall" || typeof block.id !== "string" || !block.id) continue;
      callIds.add(block.id);
      if (busy && message === current && (streaming || message.stopReason === "toolUse"))
        queued.add(block.id);
    }
  }
  const live = new Map(
    running.filter((tool) => tool.toolCallId).map((tool) => [tool.toolCallId, tool]),
  );
  const extra = [...live.keys()].filter((id) => !callIds.has(id) && !results.has(id));
  if (extra.length)
    transcript.push({
      role: "assistant",
      stopReason: "toolUse",
      content: extra.map((id) => ({ type: "toolCall", id })),
    });

  const seen = new Set<string>();
  const rows: ActivityRow[] = [];
  let group: Call[] | undefined;
  for (const [index, message] of transcript.entries()) {
    const key = `${message.role}-${message.timestamp ?? index}-${index}`;
    const parts: Part[] = [];
    if (message.role !== "assistant") {
      if (
        message.role === "toolResult" &&
        typeof message.toolCallId === "string" &&
        callIds.has(message.toolCallId)
      )
        continue;
      group = undefined;
      rows.push({ message, parts, key });
      continue;
    }

    const stopped = message.stopReason === "error" || message.stopReason === "aborted";
    const endsReply =
      message !== streaming && message.stopReason !== undefined && message.stopReason !== "toolUse";
    for (const [position, block] of blocksOf(message).entries()) {
      if (block.type === "toolCall") {
        const id = typeof block.id === "string" ? block.id : "";
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        const call = describeCall(
          id ? `call:${id}` : `${key}:${position}`,
          block,
          results.get(id),
          live.get(id),
          !stopped && queued.has(id),
        );
        const routine =
          !stopped &&
          categories.has(call.name) &&
          !call.images.length &&
          (call.state === "done" || call.state === "running" || call.state === "queued");
        if (routine && group) group.push(call);
        else {
          const calls = [call];
          parts.push({ type: "calls", calls });
          group = routine ? calls : undefined;
        }
        continue;
      }
      if (block.type === "text" || block.type === "thinking") {
        const text = block[block.type];
        if (typeof text !== "string" || !text.trim()) continue;
        parts.push({ type: block.type, text });
      } else if (isImageRef(block)) parts.push({ type: "image", image: block });
      group = undefined;
    }
    if (endsReply || stopped) group = undefined;
    if (parts.length || endsReply || stopped) rows.push({ message, parts, key });
  }
  return rows;
}

export function breakdown(calls: Call[]): string[] {
  const counts = new Map<string, number>();
  for (const call of calls) {
    const category = categories.get(call.name);
    if (category) counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return [...counts].map(
    ([category, count]) =>
      `${count} ${category}${count === 1 ? "" : category === "search" ? "es" : "s"}`,
  );
}
