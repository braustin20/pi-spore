import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { measureLocal, type RouterStats, readRouterStats, routerStatsFile } from "./stats.js";

const MODEL = "unraid-strata/qwen3.8-flash-next-unsloth-ud-q4_k_xl";
const NOW = 1_794_000_000_000;
const stats = (
  calls: number,
  ms = 828_107,
  writtenAt = NOW - 60_000,
  tokens = 1_135_830,
): RouterStats => ({
  writtenAt,
  models: { [MODEL]: { coldPrefill: { calls, tokens, ms } } },
});

describe("measureLocal", () => {
  it("gives the speed and the first-token time in whole numbers", () => {
    expect(measureLocal(stats(42), MODEL, 168_364, NOW)).toEqual({
      model: MODEL,
      statsAt: NOW - 60_000,
      calls: 42,
      prefillTps: 1372,
      firstTokenSeconds: 123,
    });
  });

  it.each([
    ["stale", stats(42, 828_107, NOW - 75 * 60_000), MODEL, "written 75 min ago"],
    ["too few calls", stats(8), MODEL, "8 cold calls, fewer than 10"],
    ["an absent model", stats(42), "other/model", "no cold calls"],
    ["no time", stats(42, 0), MODEL, "no cold calls"],
    [
      "a time far ahead",
      stats(42, 828_107, NOW + 3 * 60 * 60_000),
      MODEL,
      "written 180 min in the future",
    ],
    [
      "a speed too small to use",
      stats(42, 828_107, NOW - 60_000, 1e-308),
      MODEL,
      "speed not usable",
    ],
  ])("ignores %s", (_name, snapshot, model, ignored) => {
    expect(measureLocal(snapshot, model, 100_000, NOW)).toEqual({
      model,
      statsAt: snapshot.writtenAt,
      ignored,
    });
  });
});

describe("readRouterStats", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pi-spore-router-stats-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("returns the file's stats, or undefined when there is no file", async () => {
    expect(await readRouterStats(home)).toBeUndefined();
    writeFileSync(routerStatsFile(home), JSON.stringify(stats(42)));
    expect(await readRouterStats(home)).toEqual(stats(42));
  });

  it("throws an error naming the path when the file does not match the schema", async () => {
    writeFileSync(routerStatsFile(home), JSON.stringify({ writtenAt: "now", models: {} }));
    await expect(readRouterStats(home)).rejects.toThrow(routerStatsFile(home));
  });

  it("throws instead of waiting when the path is a FIFO", async () => {
    execFileSync("mkfifo", [routerStatsFile(home)]);
    await expect(readRouterStats(home)).rejects.toThrow(
      `${routerStatsFile(home)} is not a regular file`,
    );
  });

  it("throws instead of reading a file over the size limit", async () => {
    writeFileSync(routerStatsFile(home), "");
    truncateSync(routerStatsFile(home), 2 * 1024 * 1024);
    await expect(readRouterStats(home)).rejects.toThrow(`${routerStatsFile(home)} is larger than`);
  });
});
