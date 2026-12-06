import { useApi } from "@pi-spore/module-api";
import { type CallStats, CallStatsEvent, type ChatMessage, parse } from "@pi-spore/shared";
import { type ReactNode, useEffect, useState } from "react";
import { formatTokens } from "./format.js";

const MODEL_MAX = 32;

function shortModel(model: string): string {
  if (model.length <= MODEL_MAX) return model;
  const head = Math.ceil((MODEL_MAX - 1) / 2);
  return `${model.slice(0, head)}…${model.slice(model.length - (MODEL_MAX - 1 - head))}`;
}

const tokens = (count: number) => formatTokens(Math.round(count));
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const dollars = (cost: number) => `$${cost.toFixed(cost < 0.01 ? 4 : 2)}`;

function costOf(message: ChatMessage): number | undefined {
  const usage = message.usage as { cost?: { total?: unknown } } | undefined;
  const total = usage?.cost?.total;
  return typeof total === "number" && Number.isFinite(total) && total > 0 ? total : undefined;
}

export function ReplyStats({ call, cost }: { call: CallStats; cost?: number | undefined }) {
  const input = call.input + call.cacheRead + call.cacheWrite;
  const parts: ReactNode[] = [
    <span key="model" title={`${call.provider}/${call.model}`}>
      {shortModel(call.model)}
    </span>,
  ];
  const decode = Math.round(call.decodeTps ?? 0);
  const prefill = Math.round(call.prefillTps ?? 0);
  if (decode > 0 && call.output > 0) parts.push(`${decode} tok/s`);
  if (prefill > 0) parts.push(`prefill ${prefill} tok/s`);
  // Each number is finite, but a sum or difference of two can still overflow to Infinity.
  const firstToken = call.firstTokenAt === null ? Number.NaN : call.firstTokenAt - call.startedAt;
  if (Number.isFinite(firstToken)) parts.push(`first token ${seconds(firstToken)}`);
  if (Number.isFinite(input))
    parts.push(
      `${tokens(input)} in${call.cacheRead > 0 ? ` (${tokens(call.cacheRead)} cached)` : ""}`,
    );
  parts.push(
    `${tokens(call.output)} out${call.reasoning > 0 ? ` (${tokens(call.reasoning)} reasoning)` : ""}`,
    seconds(call.durationMs),
  );
  if (cost !== undefined) parts.push(dollars(cost));
  if (["error", "aborted", "length"].includes(call.stopReason))
    parts.push(
      <span key="stop" className={call.stopReason === "error" ? "text-fail" : undefined}>
        {call.stopReason}
      </span>,
    );
  return (
    <p className="m-0 text-xs text-muted [overflow-wrap:anywhere]">
      {parts.map((part, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the parts are rebuilt as a whole
        <span key={index}>
          {index > 0 && " · "}
          {part}
        </span>
      ))}
    </p>
  );
}

/** The stats line of each reply in one chat, from the `usage:calls:<agentId>` topic. */
export function useReplyStats(agentId: string): ((message: ChatMessage) => ReactNode) | undefined {
  const api = useApi();
  const [state, setState] = useState<{ show: boolean; calls: Map<number, CallStats> }>();
  useEffect(() => {
    setState(undefined);
    return api.subscribe(`usage:calls:${agentId}`, (raw) => {
      const event = parse(CallStatsEvent, raw, "call stats event");
      if (event.type === "snapshot") {
        setState({
          show: event.show,
          calls: new Map(event.calls.map((call) => [call.startedAt, call])),
        });
      } else {
        setState((current) =>
          current
            ? {
                ...current,
                calls: new Map(current.calls).set(event.call.startedAt, event.call),
              }
            : current,
        );
      }
    });
  }, [api, agentId]);
  if (!state?.show) return undefined;
  return (message) => {
    const call =
      typeof message.timestamp === "number" ? state.calls.get(message.timestamp) : undefined;
    return call ? <ReplyStats call={call} cost={costOf(message)} /> : null;
  };
}
