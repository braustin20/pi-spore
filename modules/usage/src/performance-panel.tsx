import { useApi } from "@pi-spore/module-api";
import {
  type ModelMix,
  type ModelPerformance,
  ModelsPerformanceResponse,
  type ModelTrendPoint,
  ModelTrendResponse,
  parse,
  type SpeedSummary,
  type UsageTrendBucket,
} from "@pi-spore/shared";
import {
  Button,
  Chip,
  cn,
  Notice,
  Panel,
  PanelHeader,
  SectionLabel,
  Select,
  Table,
  TableCell,
  TableHead,
} from "@pi-spore/ui";
import { type ChangeEvent, Fragment, type ReactNode, useEffect, useState } from "react";
import {
  formatBytes,
  formatDollars,
  formatPercent,
  formatRate,
  formatSeconds,
  formatTokens,
} from "./format.js";
import { usePage } from "./paging.js";

const DAY_MS = 86_400_000;
const NONE = "(none)";
// A stage or role can be named "all"; an empty name never reaches the API.
const ANY = "";

interface Filters {
  days: string;
  place: string;
  role: string;
  stage: string;
}

const refOf = (model: ModelPerformance) => `${model.provider}/${model.model}`;
const messageOf = (caught: unknown) => (caught instanceof Error ? caught.message : String(caught));

function queryOf(filters: Filters, now: number): string {
  const params = new URLSearchParams();
  if (filters.days !== ANY) params.set("since", String(now - Number(filters.days) * DAY_MS));
  for (const name of ["place", "role", "stage"] as const) {
    if (filters[name] !== ANY) params.set(name, filters[name]);
  }
  return params.toString();
}

/**
 * Loads `path?query`, and again when the URL or `reload` changes. An answer to an older request is dropped, and an
 * answer is returned only while its URL and `reload` are the current ones, so a figure never shows under a filter
 * or a refresh it was not read with.
 */
function useLoad<T>(path: string, query: string, reload: number, read: (body: unknown) => T) {
  const api = useApi();
  const url = query ? `${path}?${query}` : path;
  const [state, setState] = useState<{ url: string; reload: number; data?: T; error?: string }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `read` is a plain parse
  useEffect(() => {
    let live = true;
    api
      .get(url)
      .then((body) => live && setState({ url, reload, data: read(body) }))
      .catch((caught: unknown) => live && setState({ url, reload, error: messageOf(caught) }));
    return () => {
      live = false;
    };
  }, [api, url, reload]);
  return state?.url === url && state.reload === reload
    ? state
    : { data: undefined, error: undefined };
}

const topCounts = (counts: Record<string, number>) =>
  Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");

const mixLine = (mix: ModelMix) =>
  `roles: ${topCounts(mix.roles)} · stages: ${topCounts(mix.stages)}`;

function SpeedCell({
  summary,
  format,
  pick,
  minSample,
}: {
  summary: SpeedSummary;
  format: (value: number | null) => string;
  pick?: "p50" | "p90";
  minSample: number;
}) {
  const few = summary.n < minSample;
  return (
    <TableCell
      className={cn("text-right font-mono whitespace-nowrap", few && "text-muted")}
      title={few ? `Fewer than ${minSample} samples` : undefined}
    >
      {pick ? format(summary[pick]) : `${format(summary.p50)} / ${format(summary.p90)}`}
      <span className="ml-1 text-[11px] text-muted">n {summary.n}</span>
    </TableCell>
  );
}

const NumberCell = ({ children }: { children: ReactNode }) => (
  <TableCell className="text-right font-mono whitespace-nowrap">{children}</TableCell>
);

const failuresOf = (model: ModelPerformance) => (
  <>
    {model.failures}{" "}
    <span className="text-[11px] text-muted">{formatPercent(model.failures / model.calls)}</span>
  </>
);

// A call without a price adds 0, so a partly priced cost says how many calls it covers.
const costOf = (model: ModelPerformance) => (
  <>
    {model.local && model.cost === 0 && model.pricedCalls === model.calls
      ? "free"
      : formatDollars(model.cost)}
    {model.pricedCalls < model.calls && (
      <div className="text-[11px] text-muted">
        {model.pricedCalls} of {model.calls} priced
      </div>
    )}
  </>
);

function ModelName({ model }: { model: ModelPerformance }) {
  return (
    <>
      <span className="font-mono text-xs">{refOf(model)}</span>
      {model.local && (
        <Chip tone="ok" className="ml-1.5">
          local
        </Chip>
      )}
      {model.backfilledCalls > 0 && (
        <div
          className="text-[11px] text-muted"
          title="Read back from session files: tokens and cost only, no speeds or first token"
        >
          backfilled {model.backfilledCalls}
        </div>
      )}
    </>
  );
}

interface Chart {
  label: string;
  value: (point: ModelTrendPoint) => number | null;
  format: (value: number) => string;
  /** A point drawn muted: too few samples, or only part of its calls priced. */
  thin?: (point: ModelTrendPoint, minSample: number) => boolean;
  /** A muted line under the chart. */
  note?: (points: readonly ModelTrendPoint[]) => string | undefined;
}

const speedChart = (
  label: string,
  summary: (point: ModelTrendPoint) => SpeedSummary,
  format: (value: number) => string,
): Chart => ({
  label,
  value: (point) => summary(point).p50,
  format,
  thin: (point, minSample) => summary(point).n < minSample,
});

const sum = (points: readonly ModelTrendPoint[], value: (point: ModelTrendPoint) => number) =>
  points.reduce((total, point) => total + value(point), 0);

const CHARTS: Chart[] = [
  speedChart("Decode p50 (tok/s)", (point) => point.decodeTps, formatRate),
  speedChart("Prefill p50 (tok/s)", (point) => point.prefillTps, formatRate),
  speedChart("First token p50 (s)", (point) => point.firstTokenMs, formatSeconds),
  { label: "Calls", value: (point) => point.calls, format: String },
  { label: "Cache share", value: (point) => point.cacheShare, format: formatPercent },
  {
    label: "Cost",
    // An unpriced call adds 0 dollars, so a bucket with no priced call has no known cost.
    value: (point) => (point.pricedCalls === 0 ? null : point.cost),
    format: formatDollars,
    thin: (point) => point.pricedCalls < point.calls,
    note: (points) => {
      const priced = sum(points, (point) => point.pricedCalls);
      const calls = sum(points, (point) => point.calls);
      return priced < calls ? `${priced} of ${calls} calls priced` : undefined;
    },
  },
];

const WIDTH = 200;
const HEIGHT = 60;
const PAD = 5;

function TrendChart({
  chart,
  points,
  model,
  minSample,
}: {
  chart: Chart;
  points: readonly ModelTrendPoint[];
  model: string;
  minSample: number;
}) {
  const shown = points.flatMap((point) => {
    const value = chart.value(point);
    return value === null ? [] : [{ point, value }];
  });
  const values = shown.map((each) => each.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const first = points[0]?.start ?? 0;
  const span = (points.at(-1)?.start ?? 0) - first;
  const x = (start: number) =>
    span === 0 ? WIDTH / 2 : PAD + ((start - first) / span) * (WIDTH - 2 * PAD);
  const y = (value: number) =>
    max === min ? HEIGHT / 2 : HEIGHT - PAD - ((value - min) / (max - min)) * (HEIGHT - 2 * PAD);
  const latest = points.at(-1);
  const latestValue = latest ? chart.value(latest) : null;
  // A bucket with calls but no value breaks the line, so the line never bridges an unknown.
  let path = "";
  let drawing = false;
  for (const point of points) {
    const value = chart.value(point);
    if (value !== null) path += `${drawing ? "L" : "M"}${x(point.start)},${y(value)} `;
    drawing = value !== null;
  }
  const note = chart.note?.(points);
  return (
    <figure className="m-0 flex min-w-0 flex-col gap-1 rounded-lg border border-line p-2">
      <figcaption className="flex justify-between gap-2 text-xs">
        <span className="text-muted">{chart.label}</span>
        <span className="font-mono">{latestValue === null ? "–" : chart.format(latestValue)}</span>
      </figcaption>
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="h-auto w-full text-accent"
        role="img"
        aria-label={`${chart.label} of ${model}`}
      >
        <path d={path} fill="none" stroke="currentColor" strokeWidth={1.5} />
        {shown.map(({ point, value }) => (
          <circle
            key={point.start}
            cx={x(point.start)}
            cy={y(value)}
            r={3}
            className={chart.thin?.(point, minSample) ? "text-muted" : undefined}
            stroke="currentColor"
            strokeWidth={1.5}
            fill={point.approximate ? "none" : "currentColor"}
          />
        ))}
      </svg>
      <p className="m-0 text-[11px] text-muted">
        {shown.length > 0 ? `${chart.format(min)} – ${chart.format(max)}` : "no values"}
        {note && `, ${note}`}
      </p>
    </figure>
  );
}

function TrendView({
  model,
  query,
  reload,
  bucket,
  setBucket,
  minSample,
}: {
  model: string;
  query: string;
  reload: number;
  bucket: UsageTrendBucket;
  setBucket: (bucket: UsageTrendBucket) => void;
  minSample: number;
}) {
  const params = new URLSearchParams(query);
  params.set("bucket", bucket);
  const { data, error } = useLoad(
    `usage/models/${encodeURIComponent(model)}/trend`,
    params.toString(),
    reload,
    (body) => parse(ModelTrendResponse, body, "model trend"),
  );
  return (
    <div className="mt-4 flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionLabel className="min-w-0 [overflow-wrap:anywhere]">Trend of {model}</SectionLabel>
        <div className="flex gap-1.5">
          {(["day", "week"] as const).map((each) => (
            <Button
              key={each}
              size="sm"
              variant={bucket === each ? "secondary" : "ghost"}
              aria-pressed={bucket === each}
              onClick={() => setBucket(each)}
            >
              {each === "day" ? "Day" : "Week"}
            </Button>
          ))}
        </div>
      </div>
      {error && <Notice tone="fail">{error}</Notice>}
      {!data && !error && <Loading />}
      {data &&
        (data.points.length === 0 ? (
          <p className="m-0 text-sm text-muted">No calls in this range</p>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {CHARTS.map((chart) => (
              <TrendChart
                key={chart.label}
                chart={chart}
                points={data.points}
                model={model}
                minSample={minSample}
              />
            ))}
          </div>
        ))}
    </div>
  );
}

type CompareRow = [label: string, cell: (model: ModelPerformance, minSample: number) => ReactNode];

const speedRow = (
  label: string,
  summary: (model: ModelPerformance) => SpeedSummary,
  pick: "p50" | "p90",
  format: (value: number | null) => string,
): CompareRow => [
  label,
  (model, minSample) => (
    <SpeedCell summary={summary(model)} pick={pick} format={format} minSample={minSample} />
  ),
];

const numberRow = (label: string, text: (model: ModelPerformance) => ReactNode): CompareRow => [
  label,
  (model) => <NumberCell>{text(model)}</NumberCell>,
];

const COMPARE_ROWS: CompareRow[] = [
  numberRow("Calls", (model) => model.calls),
  numberRow("Timed calls", (model) => model.timedCalls),
  speedRow("Decode p50 (tok/s)", (model) => model.decodeTps, "p50", formatRate),
  speedRow("Decode p90 (tok/s)", (model) => model.decodeTps, "p90", formatRate),
  speedRow("Prefill p50 (tok/s)", (model) => model.prefillTps, "p50", formatRate),
  speedRow("Prefill p90 (tok/s)", (model) => model.prefillTps, "p90", formatRate),
  speedRow("First token p50 (s)", (model) => model.firstTokenMs, "p50", formatSeconds),
  speedRow("First token p90 (s)", (model) => model.firstTokenMs, "p90", formatSeconds),
  numberRow("Cache share", (model) => formatPercent(model.cacheShare)),
  numberRow("Failures", failuresOf),
  numberRow("Output tokens", (model) => formatTokens(Math.round(model.tokens.output))),
  numberRow("Cost", costOf),
];

function Compare({
  models,
  minSample,
  picked,
  setPicked,
}: {
  models: readonly ModelPerformance[];
  minSample: number;
  picked: Pair;
  setPicked: (picked: Pair) => void;
}) {
  if (models.length < 2) {
    return <p className="m-0 text-sm text-muted">Needs two models with calls in this range</p>;
  }
  const byRef = (ref: string) => models.find((model) => refOf(model) === ref);
  // A pick with no calls in range falls back to the busiest model the other column does not show.
  const other = (taken: ModelPerformance | undefined) =>
    models.find((model) => model !== taken) as ModelPerformance;
  const chosen = [byRef(picked[0]), byRef(picked[1])] as const;
  const first = chosen[0] ?? other(chosen[1]);
  const pair = [first, chosen[1] ?? other(first)] as const;
  const pick = (index: 0 | 1) => (event: ChangeEvent<HTMLSelectElement>) => {
    const current: Pair = [refOf(pair[0]), refOf(pair[1])];
    const facing = index === 0 ? 1 : 0;
    // Picking the other column's model swaps the columns, so a model is never compared with itself.
    const next = [...current] as Pair;
    next[index] = event.target.value;
    if (event.target.value === current[facing]) next[facing] = current[index];
    setPicked(next);
  };
  return (
    <>
      <div className="flex flex-wrap gap-2">
        {pair.map((model, index) => (
          <Select
            // biome-ignore lint/suspicious/noArrayIndexKey: the two pickers are fixed
            key={index}
            className={FIT}
            aria-label={index === 0 ? "First model" : "Second model"}
            value={refOf(model)}
            onChange={pick(index as 0 | 1)}
          >
            {models.map((each) => (
              <option key={refOf(each)} value={refOf(each)}>
                {refOf(each)}
              </option>
            ))}
          </Select>
        ))}
      </div>
      <Table>
        <thead>
          <tr>
            <TableHead />
            {pair.map((model, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: both columns can show one model
              <TableHead key={index} className="text-right normal-case">
                {refOf(model)}
              </TableHead>
            ))}
          </tr>
        </thead>
        <tbody>
          {COMPARE_ROWS.map(([label, cell]) => (
            <tr key={label}>
              <TableCell className="whitespace-nowrap">{label}</TableCell>
              {pair.map((model, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: both columns can show one model
                <Fragment key={index}>{cell(model, minSample)}</Fragment>
              ))}
            </tr>
          ))}
          <tr>
            <TableCell>Mix</TableCell>
            {pair.map((model, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: both columns can show one model
              <TableCell key={index} className="text-right text-xs text-muted">
                {mixLine(model.mix)}
              </TableCell>
            ))}
          </tr>
        </tbody>
      </Table>
    </>
  );
}

type Pair = [string, string];

// A native select is as wide as its longest option; this keeps a long model name inside the page.
const FIT = "min-w-0 max-w-full";

const Loading = () => <p className="m-0 text-sm text-muted">Loading…</p>;

const SPEED_HEADS = ["Decode tok/s", "Prefill tok/s", "First token s"];

/** Per-model speeds, use, and cost from the stored model calls, with a trend and a compare of two models. */
export function PerformancePanel({ refreshedAt }: { refreshedAt: number }) {
  const [filters, setFilters] = useState<Filters>({
    days: "30",
    place: ANY,
    role: ANY,
    stage: ANY,
  });
  const [trendOf, setTrendOf] = useState<string>();
  const [bucket, setBucket] = useState<UsageTrendBucket>("day");
  const [picked, setPicked] = useState<Pair>(["", ""]);
  const query = queryOf(filters, refreshedAt);
  const { data, error } = useLoad("usage/models", query, refreshedAt, (body) =>
    parse(ModelsPerformanceResponse, body, "model performance"),
  );
  const models = data?.models ?? [];
  const minSample = data?.minSample ?? 0;
  const paged = usePage(models);
  const choices = (key: keyof ModelMix, current: string) =>
    [
      ...new Set([
        ...models.flatMap((model) => Object.keys(model.mix[key])),
        ...(current === ANY ? [] : [current]),
      ]),
    ]
      .filter((name) => name !== NONE)
      .sort();
  const filterSelect = (
    name: keyof Filters,
    label: string,
    options: readonly (readonly [string, string])[],
  ) => (
    <Select
      aria-label={label}
      className={FIT}
      value={filters[name]}
      onChange={(event) => {
        setFilters({ ...filters, [name]: event.target.value });
        paged.reset();
      }}
    >
      {options.map(([value, text]) => (
        <option key={value} value={value}>
          {text}
        </option>
      ))}
    </Select>
  );
  const named = (names: string[], all: string) => [
    [ANY, all] as const,
    ...names.map((name) => [name, name] as const),
  ];
  return (
    <Panel>
      <PanelHeader title="Model performance" />
      <div className="mb-3 flex flex-wrap gap-2">
        {filterSelect("days", "Since", [
          ["7", "7 days"],
          ["30", "30 days"],
          ["90", "90 days"],
          [ANY, "All"],
        ])}
        {filterSelect("place", "Place", [
          [ANY, "All places"],
          ["local", "Local"],
          ["cloud", "Cloud"],
        ])}
        {filterSelect("role", "Role", named(choices("roles", filters.role), "All roles"))}
        {filterSelect("stage", "Stage", named(choices("stages", filters.stage), "All stages"))}
      </div>
      {error && <Notice tone="fail">{error}</Notice>}
      {!data && !error && <Loading />}
      {data && (
        <>
          <p className="mt-0 mb-2 text-xs text-muted">
            {data.table.rows} calls stored, {formatBytes(data.table.bytes)}.
            {data.oldestRawAt !== null &&
              ` Raw rows since ${new Date(data.oldestRawAt).toLocaleDateString()}.`}
          </p>
          {models.length === 0 ? (
            <p className="m-0 text-sm text-muted">No model calls in this range</p>
          ) : (
            <>
              <Table>
                <thead>
                  <tr>
                    <TableHead>Model</TableHead>
                    <TableHead className="text-right">Calls</TableHead>
                    {SPEED_HEADS.map((head) => (
                      <TableHead key={head} className="text-right">
                        {head} p50 / p90
                      </TableHead>
                    ))}
                    <TableHead className="text-right">Cache share</TableHead>
                    <TableHead className="text-right">Failures</TableHead>
                    <TableHead className="text-right">Cost</TableHead>
                    <TableHead />
                  </tr>
                </thead>
                <tbody>
                  {paged.rows.map((model) => (
                    <tr key={refOf(model)}>
                      <TableCell>
                        <ModelName model={model} />
                        <div className="text-[11px] text-muted">{mixLine(model.mix)}</div>
                      </TableCell>
                      <NumberCell>{model.calls}</NumberCell>
                      <SpeedCell
                        summary={model.decodeTps}
                        format={formatRate}
                        minSample={minSample}
                      />
                      <SpeedCell
                        summary={model.prefillTps}
                        format={formatRate}
                        minSample={minSample}
                      />
                      <SpeedCell
                        summary={model.firstTokenMs}
                        format={formatSeconds}
                        minSample={minSample}
                      />
                      <NumberCell>{formatPercent(model.cacheShare)}</NumberCell>
                      <NumberCell>{failuresOf(model)}</NumberCell>
                      <NumberCell>{costOf(model)}</NumberCell>
                      <TableCell>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-pressed={trendOf === refOf(model)}
                          onClick={() =>
                            setTrendOf(trendOf === refOf(model) ? undefined : refOf(model))
                          }
                        >
                          Trend
                        </Button>
                      </TableCell>
                    </tr>
                  ))}
                </tbody>
              </Table>
              {paged.pager}
            </>
          )}
          {trendOf && (
            <TrendView
              model={trendOf}
              query={query}
              reload={refreshedAt}
              bucket={bucket}
              setBucket={setBucket}
              minSample={minSample}
            />
          )}
          <div className="mt-4 flex flex-col gap-2">
            <SectionLabel>Compare</SectionLabel>
            <Compare models={models} minSample={minSample} picked={picked} setPicked={setPicked} />
          </div>
        </>
      )}
    </Panel>
  );
}
