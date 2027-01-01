import { AgentsWebKey } from "@pi-spore/mod-agents/web";
import { useApi, type WebModule } from "@pi-spore/module-api";
import {
  type CalibrationBar,
  type CalibrationModel,
  CalibrationResponse,
  type CalibrationRung,
  parse,
  type RoutingDecision,
  RoutingDecisionsResponse,
  TokenUseResponse,
  type UsagePlan,
  UsagePlansResponse,
} from "@pi-spore/shared";
import {
  Button,
  Chip,
  EmptyState,
  Notice,
  Page,
  PageHeader,
  Panel,
  PanelHeader,
  Select,
  Table,
  TableCell,
  TableHead,
  useConfirm,
} from "@pi-spore/ui";
import { Gauge, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  formatAge,
  formatShare,
  formatTokens,
  formatUntil,
  type RoleSum,
  roleLabel,
  sumByRole,
  windowTitle,
} from "./format.js";
import { usePage } from "./paging.js";
import { PerformancePanel } from "./performance-panel.js";
import { useReplyStats } from "./reply-stats.js";

const PLAN_TITLES: Readonly<Record<string, string>> = { claude: "Claude", codex: "OpenAI Codex" };

interface Data {
  plans: UsagePlansResponse;
  tokens: TokenUseResponse;
  routing: RoutingDecisionsResponse;
  calibration: CalibrationResponse;
  loadedAt: number;
}

function Bar({ value, tone }: { value: number; tone: "accent" | "warn" | "fail" }) {
  const width = `${Math.min(100, Math.max(0, value * 100)).toFixed(1)}%`;
  const fill = { accent: "bg-accent", warn: "bg-warn", fail: "bg-fail" }[tone];
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-raised">
      <div className={`h-full ${fill}`} style={{ width }} />
    </div>
  );
}

// New lines name the plan; old lines and `wait` show the route.
const placeOf = (decision: RoutingDecision) =>
  decision.route === "local" ? "local" : (decision.plan ?? decision.route);

const TooLittleData = () => <span className="text-muted"> too little data</span>;

function BarRow({ bar, calibration }: { bar: CalibrationBar; calibration: CalibrationResponse }) {
  return (
    <tr>
      <TableCell className="font-mono">
        {bar.bar}
        {bar.bar === calibration.threshold && (
          <Chip className="ml-1.5" title="router.threshold now">
            now
          </Chip>
        )}
        {bar.bar === calibration.suggestedBar && (
          <Chip tone="ok" className="ml-1.5">
            suggested
          </Chip>
        )}
      </TableCell>
      <TableCell>{formatShare(bar.wouldGoLocal, bar.decisions)}</TableCell>
      <TableCell>
        {bar.localOutcomes === 0 ? "no outcomes" : formatShare(bar.passed, bar.localOutcomes)}
        {!bar.enough && <TooLittleData />}
      </TableCell>
    </tr>
  );
}

function RungRow({ row, minSample }: { row: CalibrationRung; minSample: number }) {
  return (
    <tr>
      <TableCell className="font-mono">rung {row.rung}</TableCell>
      <TableCell>{row.place}</TableCell>
      <TableCell>{row.decisions}</TableCell>
      <TableCell>{row.outcomes}</TableCell>
      <TableCell>
        {row.outcomes === 0 ? "no outcomes" : formatShare(row.passed, row.outcomes)}
        {row.outcomes < minSample && <TooLittleData />}
      </TableCell>
    </tr>
  );
}

function ModelRow({ row }: { row: CalibrationModel }) {
  return (
    <tr>
      <TableCell className="font-mono text-xs">{row.model}</TableCell>
      <TableCell>{row.outcomes}</TableCell>
      <TableCell>{row.passed}</TableCell>
      <TableCell>{row.reviewRounds.toFixed(1)}</TableCell>
      <TableCell>{row.fixPasses.toFixed(1)}</TableCell>
    </tr>
  );
}

function CalibrationPanel({
  calibration,
  reload,
  onError,
}: {
  calibration: CalibrationResponse;
  reload: () => void;
  onError: (message: string) => void;
}) {
  const api = useApi();
  const questions = Object.entries(calibration.buckets);
  const { confirm, dialog } = useConfirm();
  const { suggestedBar, threshold, explore } = calibration;
  const canApply = suggestedBar !== undefined && suggestedBar !== threshold;
  // The request goes out only after the user says yes.
  const change = async (
    title: string,
    message: string,
    confirmLabel: string,
    body: { threshold: number } | { explore: 0 },
  ) => {
    if (!(await confirm({ title, message, confirmLabel }))) return;
    try {
      await api.send("PATCH", "usage/router", body);
      reload();
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught));
    }
  };
  return (
    <Panel>
      <PanelHeader title="Routing calibration" />
      {calibration.decisions === 0 ? (
        <p className="m-0 text-sm text-muted">
          No decisions with Jev answers yet. The report fills in as spore/auto routes tasks. Explore
          now: {explore}.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="m-0 text-sm">
            {calibration.decisions} decisions with Jev answers, {calibration.outcomes} local
            outcomes. {calibration.model ? `Pass shares count ${calibration.model}. ` : ""}Bar now:{" "}
            {threshold}, heavy bar now: {calibration.heavyThreshold}. Explore now: {explore}.{" "}
            {suggestedBar === undefined
              ? `No suggested bar: no bar has ${calibration.minSample} local outcomes with 90% passed.`
              : `Suggested bar: ${suggestedBar}. pi-spore never changes the bar by itself.`}
          </p>
          <Table>
            <thead>
              <tr>
                <TableHead>Bar</TableHead>
                <TableHead>Would go local</TableHead>
                <TableHead>Passed</TableHead>
              </tr>
            </thead>
            <tbody>
              {calibration.bars.map((bar) => (
                <BarRow key={bar.bar} bar={bar} calibration={calibration} />
              ))}
            </tbody>
          </Table>
          <Table>
            <thead>
              <tr>
                <TableHead>Rung</TableHead>
                <TableHead>Place</TableHead>
                <TableHead>Decisions</TableHead>
                <TableHead>Outcomes</TableHead>
                <TableHead>Passed</TableHead>
              </tr>
            </thead>
            <tbody>
              {calibration.rungs.map((row) => (
                <RungRow
                  key={`${row.rung}/${row.place}`}
                  row={row}
                  minSample={calibration.minSample}
                />
              ))}
            </tbody>
          </Table>
          {calibration.localModels.length > 0 && (
            <Table>
              <thead>
                <tr>
                  <TableHead>Local model</TableHead>
                  <TableHead>Outcomes</TableHead>
                  <TableHead>Passed</TableHead>
                  <TableHead>Mean rounds</TableHead>
                  <TableHead>Mean fix passes</TableHead>
                </tr>
              </thead>
              <tbody>
                {calibration.localModels.map((row) => (
                  <ModelRow key={row.model} row={row} />
                ))}
              </tbody>
            </Table>
          )}
          <Table>
            <thead>
              <tr>
                <TableHead>Answer</TableHead>
                {questions.map(([question]) => (
                  <TableHead key={question}>{question}</TableHead>
                ))}
              </tr>
            </thead>
            <tbody>
              {calibration.buckets.bounded.map((range, index) => (
                <tr key={range.from}>
                  <TableCell className="font-mono text-xs">
                    {range.from.toFixed(1)}–{range.to.toFixed(1)}
                  </TableCell>
                  {questions.map(([question, buckets]) => {
                    const bucket = buckets[index];
                    return (
                      <TableCell key={question} className="text-xs">
                        {bucket?.answers} answers
                        {bucket && bucket.localOutcomes > 0 && (
                          <>
                            , {bucket.passed}/{bucket.localOutcomes} passed
                            {!bucket.enough && <TooLittleData />}
                          </>
                        )}
                      </TableCell>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      {(canApply || explore > 0) && (
        <div className="mt-3 flex gap-2">
          {canApply && (
            <Button
              onClick={() =>
                void change(
                  "Apply suggested bar?",
                  `Set router.threshold from ${threshold} to ${suggestedBar}?`,
                  "Apply",
                  { threshold: suggestedBar },
                )
              }
            >
              Apply suggested bar
            </Button>
          )}
          {explore > 0 && (
            <Button
              onClick={() =>
                void change(
                  "Turn off explore?",
                  `Set router.explore from ${explore} to 0?`,
                  "Turn off",
                  { explore: 0 },
                )
              }
            >
              Turn off explore
            </Button>
          )}
        </div>
      )}
      {calibration.skipped > 0 && (
        <p className="mt-2 mb-0 text-xs text-muted">
          {calibration.skipped} lines of the decision file did not parse.
        </p>
      )}
      {dialog}
    </Panel>
  );
}

const observationTime = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function UltraPanel({ plan }: { plan: UsagePlan | undefined }) {
  const latest = plan?.ultra;
  const exhaustion = latest?.exhaustion;
  const reset = exhaustion?.estimatedResetAt;
  const result =
    latest &&
    {
      success: "Request succeeded",
      exhausted: "Monthly allowance exhausted",
      "sign-in": "Sign-in required · run /login google-ai-ultra in Pi",
      transient: "Temporary rate limit",
      unknown: "Allowance status unknown",
    }[latest.result];
  return (
    <Panel className="md:col-span-2">
      <PanelHeader title="Google AI Ultra" className="flex-wrap">
        {plan && <span className="text-xs text-muted">seen {formatAge(plan.ageMs)}</span>}
      </PanelHeader>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>Monthly coding-agent allowance · Remaining unknown</span>
        {exhaustion && (
          <Chip tone={exhaustion.stale ? "warn" : "fail"}>
            {exhaustion.stale ? "Exhausted (stale)" : "Exhausted"}
          </Chip>
        )}
        {reset !== undefined && <span>Estimated reset: {observationTime(reset)}</span>}
      </div>
      <p className="mt-2 mb-0 text-xs text-muted">
        {latest ? (
          <>
            Last Pi request: {result}
            {latest.stale && " (stale)"}.
            {exhaustion && latest.result !== "exhausted" && (
              <> Exhaustion reported {observationTime(exhaustion.seenAt)}.</>
            )}
          </>
        ) : (
          "No Ultra request seen by the Pi router yet."
        )}{" "}
        Pi does not report a balance.
      </p>
    </Panel>
  );
}

function PlanPanel({
  plan,
  now,
  thresholds,
}: {
  plan: UsagePlan;
  now: number;
  thresholds: { weekly: number; fiveHour: number };
}) {
  return (
    <Panel>
      <PanelHeader title={PLAN_TITLES[plan.plan] ?? plan.plan}>
        {plan.status && <Chip mono>{plan.status}</Chip>}
        <span className="text-xs text-muted">seen {formatAge(plan.ageMs)}</span>
      </PanelHeader>
      <div className="flex flex-col gap-3">
        {plan.windows.map((window) => {
          const limit = window.name === "7d" ? thresholds.weekly : thresholds.fiveHour;
          const tone =
            window.utilization >= 1 ? "fail" : window.utilization > limit ? "warn" : "accent";
          return (
            <div key={window.name} className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span>
                  {windowTitle(window.name)}{" "}
                  <span className="font-mono">{Math.round(window.utilization * 100)}%</span>
                </span>
                <span className="flex items-center gap-2 text-xs text-muted">
                  {window.resetsAt !== undefined && (
                    <span title={new Date(window.resetsAt).toLocaleString()}>
                      resets {formatUntil(window.resetsAt, now)}
                    </span>
                  )}
                  <span>seen {formatAge(window.ageMs)}</span>
                  {window.stale && (
                    <Chip tone="warn" title={`Not used for routing: ${window.stale}`}>
                      stale
                    </Chip>
                  )}
                </span>
              </div>
              <Bar value={window.utilization} tone={window.stale ? "accent" : tone} />
            </div>
          );
        })}
        <p className="m-0 text-xs text-muted">From {plan.source}.</p>
      </div>
    </Panel>
  );
}

const modelCells = (row: Omit<RoleSum, "label">) => (
  <TableCell className="font-mono text-xs">
    {row.provider}/{row.model}
    {row.local && (
      <Chip tone="ok" className="ml-1.5">
        local
      </Chip>
    )}
  </TableCell>
);

function NumberCells({ row }: { row: Omit<RoleSum, "label"> }) {
  return (
    <>
      <TableCell className="text-right font-mono">{row.requests}</TableCell>
      <TableCell className="text-right font-mono">{formatTokens(row.input)}</TableCell>
      <TableCell className="text-right font-mono">{formatTokens(row.output)}</TableCell>
      <TableCell className="text-right font-mono">{formatTokens(row.cacheRead)}</TableCell>
      <TableCell className="text-right font-mono">
        {row.local ? "free" : `$${row.cost.toFixed(2)}`}
      </TableCell>
    </>
  );
}

const NUMBER_HEADS = ["Requests", "Input", "Output", "Cache read", "Cost"];

/** Token use per workspace, role, and model, or per role and model; filtered by role. */
function TokenPanel({ tokens }: { tokens: TokenUseResponse }) {
  const [groupBy, setGroupBy] = useState<"workspace" | "role">("workspace");
  const [role, setRole] = useState("all");
  const roles = [...new Set(tokens.rows.map(roleLabel))].sort();
  const rows = tokens.rows.filter((row) => role === "all" || roleLabel(row) === role);
  // The rows of the current view are built first, so one hook pages either view.
  const trs =
    groupBy === "role"
      ? sumByRole(rows).map((sum) => (
          <tr key={`${sum.label}/${sum.provider}/${sum.model}`}>
            <TableCell>{sum.label}</TableCell>
            {modelCells(sum)}
            <NumberCells row={sum} />
          </tr>
        ))
      : rows.map((row, index) => (
          <tr
            // Plain sessions of two folders can share a project name, so the position is part of the key.
            // biome-ignore lint/suspicious/noArrayIndexKey: the rows are rebuilt as a whole
            key={`${index}/${row.workspaceId ?? row.projectId ?? row.projectName}/${row.role}/${row.provider}/${row.model}`}
          >
            <TableCell>{row.projectName}</TableCell>
            <TableCell>
              {row.workspaceId ? (
                <a href={`#/workspaces/${row.workspaceId}`}>{row.workspaceName}</a>
              ) : (
                <span className="text-muted">{row.workspaceName}</span>
              )}
            </TableCell>
            <TableCell>{roleLabel(row)}</TableCell>
            {modelCells(row)}
            <NumberCells row={row} />
          </tr>
        ));
  const paged = usePage(trs);
  return (
    <Panel>
      <PanelHeader title="Token use by workspace, role, and model">
        <Select
          value={groupBy}
          onChange={(e) => {
            setGroupBy(e.target.value as typeof groupBy);
            paged.reset();
          }}
        >
          <option value="workspace">By workspace</option>
          <option value="role">By role</option>
        </Select>
        <Select
          value={role}
          onChange={(e) => {
            setRole(e.target.value);
            paged.reset();
          }}
        >
          <option value="all">All roles</option>
          {roles.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </Select>
      </PanelHeader>
      {tokens.rows.length === 0 ? (
        <EmptyState icon={Gauge} title="No agent sessions yet">
          Token use appears after an agent in a workspace answers, or after a plain pi session.
        </EmptyState>
      ) : (
        <>
          <Table>
            <thead>
              <tr>
                {groupBy === "workspace" ? (
                  <>
                    <TableHead>Project</TableHead>
                    <TableHead>Workspace</TableHead>
                  </>
                ) : null}
                <TableHead>Role</TableHead>
                <TableHead>Model</TableHead>
                {NUMBER_HEADS.map((name) => (
                  <TableHead key={name} className="text-right">
                    {name}
                  </TableHead>
                ))}
              </tr>
            </thead>
            <tbody>{paged.rows}</tbody>
          </Table>
          {paged.pager}
        </>
      )}
      <p className="mt-2 mb-0 text-xs text-muted">
        From {tokens.sessions} session files: pi-spore's own, and plain pi sessions outside pi-spore
        (they have no workspace or role). Subscription models show their catalog price, which is $0
        through claude-bridge.
      </p>
    </Panel>
  );
}

function RoutingPanel({
  routing,
  loadedAt,
}: {
  routing: RoutingDecisionsResponse;
  loadedAt: number;
}) {
  const paged = usePage(routing.decisions);
  return (
    <Panel>
      <PanelHeader title="Routing decisions (spore/auto)" />
      <p className="m-0 text-sm text-muted">
        Stage choices are pinned before launch. Native Codex shares the Codex window. Antigravity
        usage is unknown, separate from Pi and Google AI Ultra.{" "}
        <a href="#/settings" className="text-accent-strong">
          Configure ladders
        </a>
      </p>
      {routing.decisions.length === 0 ? (
        <p className="m-0 text-sm text-muted">
          No decisions yet. Pick the model spore/auto for an agent to use the router.
        </p>
      ) : (
        <>
          <Table>
            <thead className="max-md:sr-only">
              <tr>
                <TableHead>When</TableHead>
                <TableHead>Rung</TableHead>
                <TableHead>Route</TableHead>
                <TableHead>Model</TableHead>
                <TableHead>Why</TableHead>
              </tr>
            </thead>
            <tbody>
              {paged.rows.map((decision) => (
                <tr
                  className="max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-1 max-md:border-b max-md:border-line max-md:py-2"
                  key={`${decision.at}-${decision.sessionId ?? decision.agentId ?? decision.stage ?? ""}-${decision.kind}`}
                >
                  <TableCell className="whitespace-nowrap text-xs text-muted">
                    {formatAge(loadedAt - decision.at)}
                  </TableCell>
                  <TableCell className="font-mono text-xs whitespace-nowrap">
                    {decision.rung === undefined ? "–" : `rung ${decision.rung}`}
                  </TableCell>
                  <TableCell>
                    <Chip
                      tone={
                        decision.route === "local"
                          ? "ok"
                          : decision.route === "wait" || decision.kind === "error"
                            ? "fail"
                            : "neutral"
                      }
                    >
                      {decision.kind === "initial"
                        ? placeOf(decision)
                        : `${placeOf(decision)} (${decision.kind})`}
                    </Chip>
                  </TableCell>
                  <TableCell className="font-mono text-xs [overflow-wrap:anywhere] max-md:w-full md:w-48">
                    {decision.stage && (
                      <div className="font-sans font-medium">
                        {decision.stage} · {decision.runtime ?? "unavailable"}
                      </div>
                    )}
                    {decision.model ?? "none"}
                    {decision.thinking && ` (${decision.thinking})`}
                  </TableCell>
                  <TableCell className="text-xs [overflow-wrap:anywhere] max-md:w-full">
                    {decision.reasons.join("; ")}
                    {decision.estimate !== undefined && (
                      <span className="text-muted">
                        {" "}
                        (estimate {formatTokens(decision.estimate)}
                        {decision.budget !== undefined && ` of ${formatTokens(decision.budget)}`})
                      </span>
                    )}
                  </TableCell>
                </tr>
              ))}
            </tbody>
          </Table>
          {paged.pager}
        </>
      )}
      {routing.skipped > 0 && (
        <p className="mt-2 mb-0 text-xs text-muted">
          {routing.skipped} lines of the decision file did not parse.
        </p>
      )}
    </Panel>
  );
}

function UsagePage() {
  const api = useApi();
  const [data, setData] = useState<Data | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  // Apart from `load`, so the performance panel refreshes even when another panel's request fails.
  const [refreshedAt, setRefreshedAt] = useState(() => Date.now());

  const load = useCallback(() => {
    setBusy(true);
    Promise.all([
      api.get("usage/plans"),
      api.get("usage/tokens"),
      api.get("usage/routing"),
      api.get("usage/calibration"),
    ])
      .then(([plans, tokens, routing, calibration]) => {
        setData({
          plans: parse(UsagePlansResponse, plans, "usage plans"),
          tokens: parse(TokenUseResponse, tokens, "token use"),
          routing: parse(RoutingDecisionsResponse, routing, "routing decisions"),
          calibration: parse(CalibrationResponse, calibration, "routing calibration"),
          loadedAt: Date.now(),
        });
        setError(undefined);
      })
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : String(caught)),
      )
      .finally(() => setBusy(false));
  }, [api]);
  useEffect(load, [load]);

  const knownPlans = new Set(data?.plans.plans.map((plan) => plan.plan));
  return (
    <Page>
      <PageHeader title="Usage">
        <Button
          onClick={() => {
            setRefreshedAt(Date.now());
            load();
          }}
          disabled={busy}
        >
          <RefreshCw className="size-4" aria-hidden="true" />
          Refresh
        </Button>
      </PageHeader>
      {error && <Notice tone="fail">{error}</Notice>}
      {data?.plans.warnings.map((warning) => (
        <Notice
          key={`${warning.plan}-${warning.window}`}
          tone={warning.utilization >= 1 ? "fail" : "warn"}
        >
          {warning.message}
        </Notice>
      ))}
      {data?.plans.errors.map((message) => (
        <Notice key={message} tone="fail">
          {message}
        </Notice>
      ))}
      {data && (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            {data.plans.plans
              .filter((plan) => !plan.ultra)
              .map((plan) => (
                <PlanPanel
                  key={plan.plan}
                  plan={plan}
                  now={data.loadedAt}
                  thresholds={data.plans.thresholds}
                />
              ))}
            {["claude", "codex"]
              .filter((plan) => !knownPlans.has(plan))
              .map((plan) => (
                <Panel key={plan}>
                  <PanelHeader title={PLAN_TITLES[plan] ?? plan} />
                  <p className="m-0 text-sm text-muted">
                    No numbers seen yet. They appear after a request to this plan from any Pi
                    process that loads the pi-spore router.
                  </p>
                </Panel>
              ))}
            <UltraPanel plan={data.plans.plans.find((plan) => plan.ultra)} />
          </div>
          <p className="m-0 text-xs text-muted">
            Readings older than {data.plans.maxAgeMinutes} min or past their reset are stale and not
            used for routing.
          </p>

          <TokenPanel tokens={data.tokens} />
        </>
      )}
      <PerformancePanel refreshedAt={refreshedAt} />
      {data && (
        <>
          <RoutingPanel routing={data.routing} loadedAt={data.loadedAt} />

          <CalibrationPanel calibration={data.calibration} reload={load} onError={setError} />
        </>
      )}
    </Page>
  );
}

export const usageWeb: WebModule = {
  id: "usage",
  requires: ["agents"],
  core: false,
  setup(host) {
    host.use(AgentsWebKey).setReplyFooter(useReplyStats);
    host.addPage({
      path: "/usage",
      title: "Usage",
      rail: { order: 40, icon: Gauge },
      component: UsagePage,
    });
  },
};
