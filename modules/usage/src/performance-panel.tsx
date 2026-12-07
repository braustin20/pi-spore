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
  if (filters.days !== "all") params.set("since", String(now - Number(filters.days) * DAY_MS));
  for (const name of ["place", "role", "stage"] as const) {
    if (filters[name] !== "all") params.set(name, filters[name]);
  }
  return params.toString();
}

/** Loads `path?query` into state; an answer to an older query is dropped. */
function useLoad<T>(path: string, query: string, read: (body: unknown) => T) {
  const api = useApi();
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  // biome-ignore lint/correctness/useExhaustiveDependencies: `read` is a plain parse and changes every render
  useEffect(() => {
    let live = true;
    api
      .get(query ? `${path}?${query}` : path)
      .then((body) => live && setState({ data: read(body) }))
      .catch((caught: unknown) => live && setState({ error: messageOf(caught) }));
    return () => {
      live = false;
    };
  }, [api, path, query]);
  return state;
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
    {model.local && model.cost === 0 ? "free" : formatDollars(model.cost)}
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
  /** The sample size of a percentile chart. */
  n?: (point: ModelTrendPoint) => number;
}

const CHARTS: Chart[] = [
  {
    label: "Decode p50 (tok/s)",
    value: (point) => point.decodeTps.p50,
    format: formatRate,
    n: (point) => point.decodeTps.n,
  },
  {
    label: "Prefill p50 (tok/s)",
    value: (point) => point.prefillTps.p50,
    format: formatRate,
    n: (point) => point.prefillTps.n,
  },
  {
    label: "First token p50 (s)",
    value: (point) => point.firstTokenMs.p50,
    format: formatSeconds,
    n: (point) => point.firstTokenMs.n,
  },
  { label: "Calls", value: (point) => point.calls, format: String },
  { label: "Cache share", value: (point) => point.cacheShare, format: formatPercent },
  { label: "Cost", value: (point) => point.cost, format: formatDollars },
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
  const last = shown.at(-1);
  return (
    <figure className="m-0 flex min-w-0 flex-col gap-1 rounded-lg border border-line p-2">
      <figcaption className="flex justify-between gap-2 text-xs">
        <span className="text-muted">{chart.label}</span>
        <span className="font-mono">{last ? chart.format(last.value) : "–"}</span>
      </figcaption>
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="h-auto w-full text-accent"
        role="img"
        aria-label={`${chart.label} of ${model}`}
      >
        {shown.length > 1 && (
          <polyline
            points={shown.map(({ point, value }) => `${x(point.start)},${y(value)}`).join(" ")}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
          />
        )}
        {shown.map(({ point, value }) => (
          <circle
            key={point.start}
            cx={x(point.start)}
            cy={y(value)}
            r={3}
            className={chart.n && chart.n(point) < minSample ? "text-muted" : undefined}
            stroke="currentColor"
            strokeWidth={1.5}
            fill={point.approximate ? "none" : "currentColor"}
          />
        ))}
      </svg>
      <p className="m-0 text-[11px] text-muted">
        {last ? `${chart.format(min)} – ${chart.format(max)}` : "no values"}
      </p>
    </figure>
  );
}

function TrendView({
  model,
  query,
  minSample,
}: {
  model: string;
  query: string;
  minSample: number;
}) {
  const [bucket, setBucket] = useState<UsageTrendBucket>("day");
  const params = new URLSearchParams(query);
  params.set("bucket", bucket);
  const { data, error } = useLoad(
    `usage/models/${encodeURIComponent(model)}/trend`,
    params.toString(),
    (body) => parse(ModelTrendResponse, body, "model trend"),
  );
  return (
    <div className="mt-4 flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionLabel>Trend of {model}</SectionLabel>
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
}: {
  models: readonly ModelPerformance[];
  minSample: number;
}) {
  const [picked, setPicked] = useState<[string, string]>(["", ""]);
  const [first, second] = models;
  if (!first || !second) {
    return <p className="m-0 text-sm text-muted">Needs two models with calls in this range</p>;
  }
  const find = (ref: string, fallback: ModelPerformance) =>
    models.find((model) => refOf(model) === ref) ?? fallback;
  const pair = [find(picked[0], first), find(picked[1], second)] as const;
  const pick = (index: 0 | 1) => (event: ChangeEvent<HTMLSelectElement>) => {
    const next: [string, string] = [refOf(pair[0]), refOf(pair[1])];
    next[index] = event.target.value;
    setPicked(next);
  };
  return (
    <>
      <div className="flex flex-wrap gap-2">
        {pair.map((model, index) => (
          <Select
            // biome-ignore lint/suspicious/noArrayIndexKey: the two pickers are fixed
            key={index}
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

const SPEED_HEADS = ["Decode tok/s", "Prefill tok/s", "First token s"];

/** Per-model speeds, use, and cost from the stored model calls, with a trend and a compare of two models. */
export function PerformancePanel({ loadedAt }: { loadedAt: number }) {
  const [filters, setFilters] = useState<Filters>({
    days: "30",
    place: "all",
    role: "all",
    stage: "all",
  });
  const [trendOf, setTrendOf] = useState<string>();
  const query = queryOf(filters, loadedAt);
  const { data, error } = useLoad("usage/models", query, (body) =>
    parse(ModelsPerformanceResponse, body, "model performance"),
  );
  const models = data?.models ?? [];
  const minSample = data?.minSample ?? 0;
  const paged = usePage(models);
  const choices = (key: keyof ModelMix, current: string) =>
    [
      ...new Set([
        ...models.flatMap((model) => Object.keys(model.mix[key])),
        ...(current === "all" ? [] : [current]),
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
    ["all", all] as const,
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
          ["all", "All"],
        ])}
        {filterSelect("place", "Place", [
          ["all", "All places"],
          ["local", "Local"],
          ["cloud", "Cloud"],
        ])}
        {filterSelect("role", "Role", named(choices("roles", filters.role), "All roles"))}
        {filterSelect("stage", "Stage", named(choices("stages", filters.stage), "All stages"))}
      </div>
      {error && <Notice tone="fail">{error}</Notice>}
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
            <TrendView key={trendOf} model={trendOf} query={query} minSample={minSample} />
          )}
          <div className="mt-4 flex flex-col gap-2">
            <SectionLabel>Compare</SectionLabel>
            <Compare models={models} minSample={minSample} />
          </div>
        </>
      )}
    </Panel>
  );
}
