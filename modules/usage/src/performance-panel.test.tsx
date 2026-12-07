// @vitest-environment happy-dom
import { type ApiClient, ApiContext } from "@pi-spore/module-api";
import type {
  ModelPerformance,
  ModelsPerformanceResponse,
  ModelTrendPoint,
  SpeedSummary,
} from "@pi-spore/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { PerformancePanel } from "./performance-panel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const speed = (p50: number, n: number): SpeedSummary => ({ p50, p90: p50 * 2, n });

const model = (over: Partial<ModelPerformance>): ModelPerformance => ({
  provider: "anthropic",
  model: "claude",
  local: false,
  calls: 40,
  backfilledCalls: 0,
  timedCalls: 40,
  decodeTps: speed(50, 40),
  prefillTps: speed(900, 40),
  firstTokenMs: speed(1200, 40),
  tokens: { input: 100, cacheRead: 300, cacheWrite: 0, output: 2000, reasoning: 0 },
  cacheShare: 0.75,
  stopReasons: { stop: 40 },
  failures: 2,
  cost: 1.5,
  pricedCalls: 40,
  mix: { roles: { worker: 30, reviewer: 10 }, stages: { implement: 30, review: 8, all: 2 } },
  ...over,
});

const models: ModelsPerformanceResponse = {
  models: [
    model({}),
    model({
      provider: "lmstudio",
      model: "qwen/coder",
      local: true,
      calls: 12,
      backfilledCalls: 8,
      timedCalls: 4,
      decodeTps: speed(30, 4),
      cost: 0,
      pricedCalls: 12,
      mix: { roles: { scout: 12 }, stages: { "(none)": 12 } },
    }),
  ],
  minSample: 10,
  oldestRawAt: Date.UTC(2026, 10, 1),
  table: { rows: 52, bytes: 20_480 },
};

const point = (start: number, approximate: boolean, pricedCalls: number): ModelTrendPoint => ({
  start,
  calls: 6,
  failures: 0,
  output: 500,
  cost: pricedCalls * 0.5,
  pricedCalls,
  cacheShare: 0.5,
  decodeTps: speed(30, 6),
  prefillTps: speed(800, 6),
  firstTokenMs: speed(1500, 6),
  approximate,
});

let container: HTMLElement | undefined;
afterEach(() => {
  container?.remove();
  document.body.innerHTML = "";
});

const LOADED_AT = Date.UTC(2026, 11, 6);

async function renderPanel() {
  const gets: string[] = [];
  let held: (() => void)[] | undefined;
  const api = {
    get: async (path: string) => {
      gets.push(path);
      if (held) await new Promise<void>((resolve) => held?.push(resolve));
      if (/^usage\/models(\?|$)/.test(path)) return models;
      const trend = /^usage\/models\/([^/]+)\/trend\?(.*)$/.exec(path);
      if (trend) {
        const bucket = new URLSearchParams(trend[2]).get("bucket") as "day" | "week";
        const [provider, name] = decodeURIComponent(trend[1] as string).split(/\/(.*)/);
        return {
          provider,
          model: name,
          bucket,
          points: [point(Date.UTC(2026, 10, 2), true, 6), point(Date.UTC(2026, 10, 3), false, 0)],
        };
      }
      throw new Error(`unexpected GET ${path}`);
    },
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  const reactRoot = createRoot(container);
  const render = (loadedAt: number) =>
    act(async () => {
      reactRoot.render(
        <ApiContext value={api}>
          <PerformancePanel refreshedAt={loadedAt} />
        </ApiContext>,
      );
    });
  await render(LOADED_AT);
  const hold = () => {
    held = [];
  };
  const release = () =>
    act(async () => {
      for (const resolve of held ?? []) resolve();
      held = undefined;
    });
  return { gets, root: container, render, hold, release };
}

const rowOf = (root: Element, text: string) => {
  const found = [...root.querySelectorAll("tbody tr")].find((row) =>
    row.textContent?.includes(text),
  );
  if (!found) throw new Error(`no row ${text}`);
  return found;
};

async function choose(select: HTMLSelectElement | null, value: string) {
  if (!select) throw new Error("no select");
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("greys thin speeds, notes backfilled calls, shows the mix, and refetches on filters and refresh", async () => {
  const { gets, root, render, hold, release } = await renderPanel();
  expect(root.textContent).toContain("52 calls stored, 20.0 KB.");
  const local = rowOf(root, "lmstudio/qwen/coder");
  const decode = local.querySelectorAll("td")[2] as HTMLElement;
  expect(decode.className).toContain("text-muted");
  expect(decode.title).toBe("Fewer than 10 samples");
  expect(decode.textContent).toContain("n 4");
  const note = [...local.querySelectorAll("div")].find((each) =>
    each.textContent?.startsWith("backfilled"),
  );
  expect(note?.textContent).toBe("backfilled 8");
  expect(note?.title).toContain("tokens and cost only");
  const cloud = rowOf(root, "anthropic/claude");
  expect((cloud.querySelectorAll("td")[2] as HTMLElement).className).not.toContain("text-muted");
  expect(cloud.textContent).toContain(
    "roles: worker 30, reviewer 10 · stages: implement 30, review 8, all 2",
  );
  const stages = [...root.querySelectorAll<HTMLOptionElement>("select[aria-label=Stage] option")];
  expect(stages.map((each) => each.value)).toEqual(["", "all", "implement", "review"]);

  // Figures read under the old filter must not show under the new one.
  hold();
  await choose(root.querySelector("select[aria-label=Place]"), "local");
  expect(root.querySelector("tbody")).toBeNull();
  expect(root.textContent).toContain("Loading…");
  await release();
  expect(rowOf(root, "anthropic/claude")).toBeDefined();
  const last = new URLSearchParams(gets.at(-1)?.split("?")[1]);
  expect(last.get("place")).toBe("local");
  expect(last.get("since")).toBe(String(LOADED_AT - 30 * 86_400_000));

  await choose(root.querySelector("select[aria-label=Stage]"), "all");
  expect(new URLSearchParams(gets.at(-1)?.split("?")[1]).get("stage")).toBe("all");

  await choose(root.querySelector("select[aria-label=Since]"), "");
  const allTime = gets.at(-1);
  expect(allTime).toBe("usage/models?place=local&stage=all");
  hold();
  await render(LOADED_AT + 60_000);
  expect(root.querySelector("tbody")).toBeNull();
  await release();
  expect(gets.at(-1)).toBe(allTime);
  expect(gets.filter((each) => each === allTime)).toHaveLength(2);
});

it("loads a model's trend into six charts and refetches by week", async () => {
  const { gets, root } = await renderPanel();
  const button = [...rowOf(root, "lmstudio/qwen/coder").querySelectorAll("button")].find(
    (each) => each.textContent === "Trend",
  );
  await act(async () => button?.click());
  const trendGet = gets.at(-1) ?? "";
  expect(trendGet.startsWith("usage/models/lmstudio%2Fqwen%2Fcoder/trend?")).toBe(true);
  expect(new URLSearchParams(trendGet.split("?")[1]).get("bucket")).toBe("day");
  const charts = [...root.querySelectorAll("svg[role=img]")];
  expect(charts).toHaveLength(6);
  expect(charts[0]?.getAttribute("aria-label")).toBe("Decode p50 (tok/s) of lmstudio/qwen/coder");
  expect(charts[0]?.querySelectorAll("circle[fill=none]")).toHaveLength(1);
  // Six decode samples are under the minimum of ten, so the points are muted.
  expect(charts[0]?.querySelector("circle")?.getAttribute("class")).toBe("text-muted");
  expect(charts[3]?.querySelector("circle")?.getAttribute("class")).toBeNull();
  // The latest bucket has calls but no price: its cost is unknown, not the older bucket's.
  const cost = charts[5]?.closest("figure");
  expect(cost?.querySelector("figcaption")?.textContent).toBe("Cost–");
  expect(cost?.textContent).toContain("6 of 12 calls priced");

  const week = [...root.querySelectorAll("button")].find((each) => each.textContent === "Week");
  await act(async () => week?.click());
  expect(new URLSearchParams(gets.at(-1)?.split("?")[1]).get("bucket")).toBe("week");
});

it("compares the two picked models side by side with their sample sizes", async () => {
  const { root } = await renderPanel();
  const second = root.querySelector<HTMLSelectElement>("select[aria-label='Second model']");
  expect(second?.value).toBe("lmstudio/qwen/coder");
  await choose(root.querySelector("select[aria-label='First model']"), "lmstudio/qwen/coder");
  expect(second?.value).toBe("anthropic/claude");
  const compare = [...root.querySelectorAll("table")].at(-1) as HTMLTableElement;
  expect([...compare.querySelectorAll("thead th")].map((each) => each.textContent)).toEqual([
    "",
    "lmstudio/qwen/coder",
    "anthropic/claude",
  ]);
  const decode = rowOf(compare, "Decode p50");
  const cells = [...decode.querySelectorAll("td")].slice(1) as HTMLElement[];
  expect(cells.map((each) => each.textContent)).toEqual(["30n 4", "50n 40"]);
  expect(cells[0]?.title).toBe("Fewer than 10 samples");
  expect(cells[1]?.title).toBe("");
});
