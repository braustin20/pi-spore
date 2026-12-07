import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import Type, { type Static } from "typebox";
import type { Measured } from "./records.js";
import { parse } from "./settings.js";

/** Fewest cold calls for the router to trust a model's speed. */
export const MIN_COLD_CALLS = 10;
/** A snapshot older than this was written while the server was not running. */
export const MAX_STATS_AGE_MS = 60 * 60_000;
/** Clock skew allowed between the writer and the router. */
export const MAX_STATS_SKEW_MS = 5 * 60_000;
/** A real snapshot is a few hundred bytes. */
export const MAX_STATS_BYTES = 1024 * 1024;
/** A call counts as cold when it added at least this many uncached tokens. */
export const COLD_PREFILL_MIN_TOKENS = 5000;
/** The writer sums the calls of this long a window. */
export const STATS_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** `<home>/router-stats.json`. Not under `usage/`: the router reads every file there as a plan. */
export const RouterStats = Type.Object({
  writtenAt: Type.Number(),
  models: Type.Record(
    Type.String(),
    Type.Object({
      coldPrefill: Type.Object({
        calls: Type.Integer({ minimum: 0 }),
        tokens: Type.Number({ minimum: 0 }),
        ms: Type.Number({ minimum: 0 }),
      }),
    }),
  ),
});
export type RouterStats = Static<typeof RouterStats>;

export const routerStatsFile = (home: string): string => join(home, "router-stats.json");

/** The stored stats, or undefined when none were written yet. */
export async function readRouterStats(home: string): Promise<RouterStats | undefined> {
  const path = routerStatsFile(home);
  let text: string;
  try {
    // Nonblocking, so a FIFO put in place at any moment cannot hold the router; the checks use the opened file.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error(`${path} is not a regular file`);
      const buffer = Buffer.alloc(MAX_STATS_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_STATS_BYTES)
        throw new Error(`${path} is larger than ${MAX_STATS_BYTES} bytes`);
      text = buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  return parse(RouterStats, value, path);
}

/** The model's cold prefill speed and the first-token time of a task of `estimate` tokens, or why neither is trusted. */
export function measureLocal(
  stats: RouterStats,
  model: string,
  estimate: number,
  now: number,
): Measured {
  const base = { model, statsAt: stats.writtenAt };
  const age = now - stats.writtenAt;
  if (age > MAX_STATS_AGE_MS) {
    return { ...base, ignored: `written ${Math.round(age / 60_000)} min ago` };
  }
  if (age < -MAX_STATS_SKEW_MS) {
    return { ...base, ignored: `written ${Math.round(-age / 60_000)} min in the future` };
  }
  const cold = stats.models[model]?.coldPrefill;
  if (!cold || cold.calls === 0 || cold.ms === 0 || cold.tokens === 0) {
    return { ...base, ignored: "no cold calls" };
  }
  if (cold.calls < MIN_COLD_CALLS) {
    return { ...base, ignored: `${cold.calls} cold calls, fewer than ${MIN_COLD_CALLS}` };
  }
  const tps = cold.tokens / (cold.ms / 1000);
  const prefillTps = Math.round(tps);
  const firstTokenSeconds = Math.round(estimate / tps);
  if (prefillTps < 1 || !Number.isFinite(prefillTps) || !Number.isFinite(firstTokenSeconds)) {
    return { ...base, ignored: "speed not usable" };
  }
  return { ...base, calls: cold.calls, prefillTps, firstTokenSeconds };
}
