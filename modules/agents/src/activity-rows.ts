import {
  type ChatMessage,
  type ChatState,
  type ImageRef,
  isImageRef,
  ReadTaskPr,
  type RunningTool,
  TaskPrPage,
} from "@pi-spore/shared";
import { Check } from "typebox/value";

type Block = Record<string, unknown>;

const categories = new Map([
  ["read", "read"],
  ["artifacts_read", "read"],
  ["fetch_content", "read"],
  ["get_search_content", "read"],
  ["kanban_read_card", "card"],
  ["kanban_list_cards", "listing"],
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

const decisionTools = new Set([
  "request_human_input",
  "ask_user",
  "ask_orchestrator",
  "ask_project_agent",
  "ask_workspace_orchestrator",
  "answer_project_question",
  "reply_to_planner",
  "ask_coordinator",
  "answer_stage",
  "answer_lane",
  "kanban_start_card",
  "open_pr",
  "open_run_pr",
  "decide_task_pr",
]);

function isDecision(name: string, args: Block | undefined, details: Block | undefined) {
  if (decisionTools.has(name) || details?.questionId || details?.approvalId) return true;
  if (name === "start_lane" || name === "revise_lane") return Boolean(args?.model);
  return name === "report" && Boolean(args?.verdict || args?.findings);
}

function attentionMarker(name: string, details: Block | undefined) {
  if (details?.blocked) return "blocked";
  if (name !== "run_status" || !Array.isArray(details?.lanes)) return;
  for (const lane of details.lanes) {
    if (lane.blocked) return "lane blocked";
    if (lane.state === "approval") return "awaiting approval";
    if (lane.state === "failed") return "lane failed";
    if (lane.state === "changes_requested") return "changes requested";
  }
}

function resultState(name: string, result: Block, finishing: boolean) {
  if (result.isError) return "error";
  const details = result.details as Block | undefined;
  const action = name === "check" || name === "run_action" || name === "stop_action";
  const status = details?.status;
  if (action && (status === "failed" || status === "cancelled" || status === "interrupted"))
    return status;
  if (finishing) return "finishing";
  if (details?.reused === true) return "done";
  if (name === "start_helper" || name === "start_pipeline" || name === "review_task_pr")
    return details?.runId ? "launched" : "unknown";
  if (!action) return "done";
  switch (status) {
    case "succeeded":
      return "done";
    case "queued":
    case "running":
      // A background result records the launch, not the run's current state.
      return name === "run_action" ? "launched" : "unknown";
    default:
      return "unknown";
  }
}

export interface Call {
  type: "call";
  key: string;
  started: number | undefined;
  ended: number | undefined;
  name: string;
  args: unknown;
  output: unknown;
  images: ImageRef[];
  attention: string | undefined;
  routine: boolean;
  inspection: (ReadTaskPr & { page?: TaskPrPage; withheld?: true }) | undefined;
  state: ReturnType<typeof resultState> | "running" | "queued" | "waiting";
}

export type ActivityItem = Call | { type: "thinking"; key: string; text: string };

interface ActivityPart {
  type: "activity";
  items: ActivityItem[];
  live?: boolean;
}

type Part = { type: "text"; text: string } | { type: "image"; image: ImageRef } | ActivityPart;

export interface ActivityRow {
  message: ChatMessage;
  parts: Part[];
  key: string;
  position: number;
}

function inspectionRead(
  args: unknown,
  details: Block | undefined,
  result: ChatMessage | undefined,
): Call["inspection"] {
  if (!Check(ReadTaskPr, args) || !args.approvalId.trim() || !Number.isSafeInteger(args.offset))
    return;
  if (result?.toolName !== undefined && result.toolName !== "read_task_pr") return;
  for (const key of ["approvalId", "version", "offset"] as const) {
    if (details?.[key] !== undefined && details[key] !== args[key]) return;
  }
  if (result?.isError && details?.code === "task_pr_privacy") return { ...args, withheld: true };
  if (!result || result.isError) return args;
  if (result.isError !== false || !Check(TaskPrPage, details)) return;
  const { offset, nextOffset, total } = details;
  if (!Number.isSafeInteger(total) || total <= offset) return;
  if (
    nextOffset !== undefined &&
    (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset >= total)
  )
    return;
  return { ...args, page: details };
}

function describeCall(
  key: string,
  block: Block,
  started: number | undefined,
  result: ChatMessage | undefined,
  tool: RunningTool | undefined,
  pending: ChatState["pending"][number] | undefined,
  interrupted: boolean,
): Call {
  const name = String(block.name ?? "tool");
  const partial = tool?.partial;
  const output = result
    ? result.content
    : partial && typeof partial === "object" && "content" in partial
      ? partial.content
      : partial;
  const ended = pending?.ended;
  const images = Array.isArray(output) ? output.filter(isImageRef) : (ended?.images ?? []);
  const outcome = result ?? ended;
  const live = tool ? "running" : pending && !interrupted ? "queued" : "waiting";
  const state = outcome ? resultState(name, outcome, !result) : live;
  const payload = outcome ?? (partial as Block | undefined);
  const details = payload?.details as Block | undefined;
  const attention = attentionMarker(name, details);
  const read = name === "read_task_pr";
  const inspection =
    read && typeof block.id === "string" && block.id.trim() && !attention && !images.length
      ? inspectionRead(block.arguments, details, result)
      : undefined;
  return {
    type: "call",
    key,
    started,
    ended: result?.timestamp,
    name,
    args:
      block.arguments && Object.keys(block.arguments).length
        ? block.arguments
        : block.argsText || block.arguments,
    output,
    images,
    state: read && !inspection && state === "done" ? "unknown" : state,
    attention,
    inspection,
    routine:
      !read &&
      !interrupted &&
      !attention &&
      !images.length &&
      (state === "done" ||
        state === "launched" ||
        state === "running" ||
        state === "queued" ||
        state === "finishing") &&
      !isDecision(name, block.arguments as Block, details),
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
  pendingCalls: ChatState["pending"],
  start: number,
  checklist: boolean,
): ActivityRow[] {
  const transcript = streaming ? [...messages, streaming] : messages;
  const results = new Map<string, ChatMessage>();
  const callIds = new Set<string>();
  const batch = new Map(pendingCalls.map((call) => [call.toolCallId, call]));
  for (const message of transcript) {
    const id = message.toolCallId;
    if (message.role === "toolResult" && typeof id === "string" && id) results.set(id, message);
    if (message.role !== "assistant") continue;
    for (const block of blocksOf(message)) {
      if (block.type !== "toolCall" || typeof block.id !== "string" || !block.id) continue;
      callIds.add(block.id);
      if (busy && message === streaming) batch.set(block.id, { toolCallId: block.id });
    }
  }
  const live = new Map(
    running.filter((tool) => tool.toolCallId).map((tool) => [tool.toolCallId, tool]),
  );

  const seen = new Set<string>();
  const rows: ActivityRow[] = [];
  let group: { kind: string; part: ActivityPart } | undefined;
  // Thinking belongs to its original row unless the next call joins this group.
  const pending: { parts: Part[]; item: ActivityItem }[] = [];
  function endGroup() {
    for (const { parts, item } of pending) parts.push({ type: "activity", items: [item] });
    pending.length = 0;
    group = undefined;
  }
  function endInspection() {
    if (group && group.kind !== "routine") endGroup();
  }
  const stopped = (message: ChatMessage) =>
    message.stopReason === "error" || message.stopReason === "aborted";
  const endsReply = (message: ChatMessage) =>
    stopped(message) ||
    (message !== streaming && message.stopReason !== undefined && message.stopReason !== "toolUse");

  for (const [index, message] of transcript.entries()) {
    const key = `${message.role}-${start + index}`;
    const parts: Part[] = [];
    if (message.role !== "assistant") {
      if (message.role === "toolResult") {
        if (typeof message.toolCallId === "string" && callIds.has(message.toolCallId)) continue;
        if (checklist && message.toolName === "update_tasks" && !message.isError) {
          endInspection();
          continue;
        }
      }
      endGroup();
      rows.push({ message, parts, key, position: start + index });
      continue;
    }

    const interrupted = stopped(message);
    if (interrupted) endInspection();
    for (const [position, block] of blocksOf(message).entries()) {
      if (block.type === "toolCall") {
        if (message === streaming && (typeof block.name !== "string" || !block.name.trim()))
          continue;
        const id = typeof block.id === "string" ? block.id : "";
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        const call = describeCall(
          id ? `call:${id}` : `${key}:${position}`,
          block,
          message.timestamp,
          results.get(id),
          live.get(id),
          batch.get(id),
          interrupted,
        );
        if (checklist && call.name === "update_tasks" && call.routine) {
          endInspection();
          continue;
        }
        const kind = call.inspection
          ? `inspection:${call.inspection.approvalId}:${call.inspection.version}`
          : call.routine && "routine";
        if (group && group.kind === kind) {
          for (const { item } of pending) group.part.items.push(item);
          pending.length = 0;
          group.part.items.push(call);
        } else {
          endGroup();
          const part: ActivityPart = { type: "activity", items: [call] };
          parts.push(part);
          if (kind) group = { kind, part };
        }
        continue;
      }
      if (block.type === "text" || block.type === "thinking") {
        const text = block[block.type];
        if (typeof text !== "string" || !text.trim()) continue;
        if (block.type === "thinking") {
          pending.push({
            parts,
            item: { type: "thinking", key: `thinking:${start + index}:${position}`, text },
          });
          continue;
        }
        endGroup();
        parts.push({ type: "text", text });
      } else {
        endGroup();
        if (isImageRef(block)) parts.push({ type: "image", image: block });
      }
    }
    if (endsReply(message)) endGroup();
    else if (message !== streaming && message.stopReason !== "toolUse") endInspection();
    rows.push({ message, parts, key, position: start + index });
  }
  if (busy && group) group.part.live = true;
  endGroup();
  return rows.filter(
    ({ message, parts }) => message.role !== "assistant" || parts.length || endsReply(message),
  );
}

export function inspectionProgress(calls: Call[], active: boolean, live: boolean) {
  const pages = new Map<number, TaskPrPage>();
  let failures = 0;
  let consistent = true;
  let total: number | undefined;
  for (const call of calls) {
    if (call.state === "error") failures++;
    const page = call.inspection?.page;
    if (!page) continue;
    total ??= page.total;
    const previous = pages.get(page.offset);
    if (total !== page.total || (previous && previous.nextOffset !== page.nextOffset))
      consistent = false;
    pages.set(page.offset, page);
  }

  // A history window can begin at the final page. Follow only verified forward links.
  let page = pages.get(0);
  while (page?.nextOffset !== undefined) page = pages.get(page.nextOffset);
  function label() {
    if (active) return "Inspecting task PR";
    if (calls.some((call) => call.inspection?.withheld))
      return "Task PR privacy check: review the existing approval on Home";
    if (calls.at(-1)?.state === "error") return "Task PR inspection failed";
    if (calls.some((call) => call.state === "waiting")) return "Task PR inspection interrupted";
    if (consistent && page) return "Task PR inspection complete";
    return live ? "Inspecting task PR" : "Task PR inspection partial";
  }
  return {
    title: `${label()} · ${pages.size} ${pages.size === 1 ? "page" : "pages"} read`,
    failure: failures ? `${failures} failed attempt${failures === 1 ? "" : "s"}` : "",
  };
}

export function workDuration(calls: Call[]) {
  let start = Infinity;
  let end = -Infinity;
  for (const { started, ended } of calls) {
    if (started === undefined || ended === undefined || ended < started) return;
    start = Math.min(start, started);
    end = Math.max(end, ended);
  }
  if (end - start >= 1000) return end - start;
}

export function breakdown(calls: Call[]): string[] {
  const counts = new Map<string, number>();
  for (const call of calls) {
    const category = categories.get(call.name) ?? "other";
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return [...counts].map(
    ([category, count]) =>
      `${count} ${category}${count === 1 ? "" : category === "search" ? "es" : "s"}`,
  );
}
