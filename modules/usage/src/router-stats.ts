import { mkdir, rename, writeFile } from "node:fs/promises";
import type { Store } from "@pi-spore/module-api";
import {
  COLD_PREFILL_MIN_TOKENS,
  type RouterStats,
  routerStatsFile,
  STATS_WINDOW_MS,
} from "@pi-spore/router";

interface ColdRow {
  provider: string;
  model: string;
  calls: number;
  tokens: number;
  ms: number;
}

/**
 * Sums each local model's cold prefill calls of the last window into `<home>/router-stats.json`, which the router
 * reads to tell how long the local target takes on a big prompt. Sums rather than a speed, so the router can apply
 * its own sample rule; a model with no cold call in the window is left out.
 */
export async function writeRouterStats(store: Store, home: string, now: number): Promise<void> {
  const rows = store.all<ColdRow>(
    `SELECT provider, model,
            COUNT(*) AS calls,
            SUM(input + cache_write) AS tokens,
            SUM(first_token_at - started_at) AS ms
       FROM usage_model_calls
      WHERE local = 1
        AND backfilled = 0
        AND first_token_at IS NOT NULL
        AND first_token_at > started_at
        AND started_at >= ?
        AND input + cache_write >= ?
      GROUP BY provider, model`,
    now - STATS_WINDOW_MS,
    COLD_PREFILL_MIN_TOKENS,
  );
  const models: RouterStats["models"] = {};
  for (const row of rows) {
    models[`${row.provider}/${row.model}`] = {
      coldPrefill: { calls: row.calls, tokens: row.tokens, ms: row.ms },
    };
  }
  const stats: RouterStats = { writtenAt: now, models };
  const path = routerStatsFile(home);
  await mkdir(home, { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(stats, null, 2)}\n`);
  await rename(temp, path);
}
