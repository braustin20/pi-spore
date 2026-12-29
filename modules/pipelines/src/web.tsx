import { AgentsWebKey } from "@pi-spore/mod-agents/web";
import {
  type WorkspaceTarget,
  WorkspaceViewKey,
  workspaceDestinationHref,
} from "@pi-spore/mod-workspaces/web";
import { useApi, type WebModule } from "@pi-spore/module-api";
import {
  Agent,
  PipelineEvent,
  type PipelineHistory,
  PipelineList,
  type PipelineRun,
  type PipelineRunState,
  type PipelineView,
  parse,
  pipelineElapsed,
  pipelineHistories,
  stageGroups,
  type Workspace,
} from "@pi-spore/shared";
import {
  Button,
  Chip,
  CollapsibleSection,
  EmptyState,
  Field,
  Input,
  Notice,
  SectionLabel,
  Select,
  Spinner,
  Textarea,
  type Tone,
} from "@pi-spore/ui";
import { ChevronRight, Workflow } from "lucide-react";
import { type SubmitEvent, useEffect, useState } from "react";
import { Type } from "typebox";
import { runMessage } from "./gate-log.js";
import { formatDuration, isActive, StepBar, Timeline } from "./timeline.js";
import { openFindings, SEVERITIES } from "./turns.js";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const STATES: Record<PipelineRunState, { text: string; tone: Tone }> = {
  running: { text: "Running", tone: "run" },
  waiting_user: { text: "Waiting for you", tone: "warn" },
  passed: { text: "Passed", tone: "ok" },
  failed: { text: "Failed", tone: "fail" },
  changes_requested: { text: "Changes requested", tone: "warn" },
  stopped: { text: "Stopped", tone: "neutral" },
};

/** The run's chip. A paused run is still `running`; only its flag says so. */
const shownState = (run: PipelineRun) =>
  run.recheck
    ? { text: "Waiting for recheck", tone: "fail" as const }
    : run.paused
      ? { text: "Paused", tone: "warn" as const }
      : run.state === "changes_requested" && run.decision
        ? { text: "Disagreement recorded", tone: "warn" as const }
        : run.previousRunId && run.state === "running"
          ? { text: "Revising", tone: "run" as const }
          : STATES[run.state];

/** The workspace's runs, newest first: the topic sends the snapshot, then every change. */
function useRuns(workspaceId: string): PipelineRun[] | undefined {
  const api = useApi();
  const [runs, setRuns] = useState<PipelineRun[] | undefined>();
  useEffect(
    () =>
      api.subscribe(`pipelines:${workspaceId}`, (raw) =>
        setRuns(parse(PipelineEvent, raw, "pipeline event").runs),
      ),
    [api, workspaceId],
  );
  return runs;
}

function StartForm({
  workspace,
  mode,
}: {
  workspace: Workspace;
  mode: "empty" | "active" | "another";
}) {
  const api = useApi();
  const [expanded, setExpanded] = useState(false);
  const active = mode === "active";
  const [pipelines, setPipelines] = useState<PipelineView[] | undefined>();
  const [selection, setSelection] = useState<string>();
  const [brief, setBrief] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (active) {
      setPipelines(undefined);
      setError(undefined);
      return;
    }
    let live = true;
    api
      .get(`pipelines/workspaces/${workspace.id}`)
      .then((raw) => {
        if (!live) return;
        const found = parse(PipelineList, raw, "pipeline list").pipelines;
        setPipelines(found);
        setSelection((id) => id ?? found.find((entry) => !entry.error)?.id ?? "");
      })
      .catch((caught) => live && setError(message(caught)));
    return () => {
      live = false;
    };
  }, [api, workspace.id, active]);

  const pipeline = pipelines?.find((entry) => entry.id === selection && !entry.error)?.id ?? "";
  const start = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.send("POST", `pipelines/workspaces/${workspace.id}/runs`, {
        pipeline,
        brief,
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      setExpanded(false);
      setName("");
      setBrief("");
    } catch (caught) {
      setError(message(caught));
    }
    setBusy(false);
  };

  if (active) return null;
  const broken = pipelines?.filter((entry) => entry.error) ?? [];
  const fields = (
    <form onSubmit={(event) => void start(event)} className="flex flex-col gap-3">
      {pipelines?.length === 0 && <Notice>No pipelines found for this project.</Notice>}
      <Field label="Pipeline">
        <Select
          required
          disabled={busy}
          value={pipeline}
          onChange={(event) => setSelection(event.target.value)}
        >
          {!pipeline && (
            <option value="" disabled>
              Choose a pipeline
            </option>
          )}
          {pipelines?.map((entry) => (
            <option key={entry.id} value={entry.id} disabled={Boolean(entry.error)}>
              {entry.id} ({entry.source}){entry.error ? ", has an error" : ""}
            </option>
          ))}
        </Select>
      </Field>
      {broken.map((entry) => (
        <Notice key={entry.id} tone="warn">
          <code>{entry.id}</code> cannot start: {entry.error}
        </Notice>
      ))}
      <Field label="Name">
        <Input
          disabled={busy}
          maxLength={80}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Short name of this slice"
        />
      </Field>
      <Field label="Brief">
        <Textarea
          disabled={busy}
          rows={8}
          value={brief}
          onChange={(event) => setBrief(event.target.value)}
          placeholder="What the worker should build. Say how to tell it is done."
        />
      </Field>
      <div>
        <Button
          type="submit"
          variant="primary"
          disabled={busy || pipeline === "" || brief.trim() === ""}
        >
          {busy && <Spinner />}
          Start
        </Button>
      </div>
    </form>
  );
  return (
    <div className={mode === "empty" ? "space-y-3" : "mt-1 rounded-xl border border-line"}>
      {mode === "empty" ? (
        <SectionLabel>Start a pipeline</SectionLabel>
      ) : (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="flex w-full cursor-pointer items-center gap-2 rounded-xl p-4 text-left text-sm font-medium hover:bg-raised"
        >
          <ChevronRight
            aria-hidden="true"
            className={`size-4 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`}
          />
          Start another pipeline
          {busy && <Spinner />}
        </button>
      )}
      {error && <Notice tone="fail">{error}</Notice>}
      {mode === "empty" ? fields : expanded && <div className="px-4 pb-4">{fields}</div>}
    </div>
  );
}

/** From the first turn to the end of the run, or to now while it is active. */
function elapsed(run: PipelineRun, now: number): string {
  const start =
    run.turns.length > 0 ? Math.min(...run.turns.map((turn) => turn.createdAt)) : run.createdAt;
  const reported = run.turns.flatMap((turn) =>
    turn.reportedAt === undefined ? [] : [turn.reportedAt],
  );
  const end = isActive(run)
    ? now
    : (run.endedAt ?? (reported.length > 0 ? Math.max(...reported) : start));
  return formatDuration(end - start);
}

function RunCard({
  run,
  revision,
  workspaceId,
  now,
  defaultOpen,
  target,
  chatId,
}: {
  run: PipelineRun;
  revision: number;
  workspaceId: string;
  now: number;
  defaultOpen: boolean;
  target?: WorkspaceTarget | undefined;
  chatId?: string | undefined;
}) {
  const api = useApi();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [chosen, setOpen] = useState<boolean>();
  const open = chosen ?? defaultOpen;
  // A step click on a closed card opens it; the row exists only after that render.
  const [pendingStep, setPendingStep] = useState<number | undefined>();
  const shown =
    run.blocked && !run.paused && !run.recheck
      ? { text: "Stuck", tone: "warn" as const }
      : shownState(run);

  useEffect(() => {
    if (pendingStep === undefined) return;
    document
      .getElementById(`step-${run.id}-${pendingStep}`)
      ?.scrollIntoView?.({ block: "nearest" });
    setPendingStep(undefined);
  }, [pendingStep, run.id]);

  const act = async (action: "retry" | "fresh" | "cancel" | "pause" | "resume" | "recheck") => {
    setBusy(true);
    setError(undefined);
    try {
      await api.send(
        "POST",
        `pipelines/runs/${run.id}/${action}`,
        action === "recheck" ? { failureId: run.recheck?.failureId } : undefined,
      );
    } catch (caught) {
      setError(message(caught));
    }
    setBusy(false);
  };

  const { notice } = runMessage(run);

  return (
    <section
      aria-label={`Run of ${run.pipelineId}`}
      className="flex flex-col gap-3 rounded-xl border border-line bg-raised/40 p-4 [overflow-wrap:anywhere]"
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-sm font-medium max-md:-my-2 max-md:min-h-11"
          >
            <ChevronRight
              aria-hidden="true"
              className={`size-4 shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
            />
            {revision > 0 && `Correction ${revision} · `}
            {run.name ?? run.pipelineId}
          </button>
          {busy && <Spinner />}
          <Chip tone={shown.tone} className="bg-panel">
            {shown.text}
          </Chip>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {run.name && <Chip>{run.pipelineId}</Chip>}
          <Chip>{run.source}</Chip>
          <span className="text-xs text-muted">{elapsed(run, now)}</span>
          {run.headId && (
            <code className="text-xs text-muted" title={run.headId}>
              {run.headId.slice(0, 8)}
            </code>
          )}
          {isActive(run) && (
            <div className="ml-auto flex flex-wrap gap-2">
              {run.state === "running" && !run.recheck && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void act(run.paused ? "resume" : "pause")}
                >
                  {run.paused ? "Resume" : "Pause"}
                </Button>
              )}
              <Button size="sm" disabled={busy} onClick={() => void act("cancel")}>
                Cancel
              </Button>
            </div>
          )}
        </div>
      </div>
      <StepBar
        run={run}
        onStep={(index) => {
          setOpen(true);
          setPendingStep(index);
        }}
      />
      {run.state === "waiting_user" && (
        <Notice tone="warn" className="bg-panel">
          The decision is on Home. {notice}
        </Notice>
      )}
      {(open || run.state === "failed") && run.state !== "waiting_user" && notice && (
        <Notice tone={run.state === "failed" ? "fail" : "info"} className="bg-panel">
          <span className="whitespace-pre-wrap">{notice}</span>
        </Notice>
      )}
      {run.decision && (
        <section
          aria-label="Responsible agent decision"
          className="flex flex-col gap-1.5 rounded-lg border border-line bg-panel p-3 text-sm [overflow-wrap:anywhere]"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <SectionLabel>
              {run.decision.authorRole === "coordinator"
                ? "Coordinator explanation"
                : "Orchestrator explanation"}
            </SectionLabel>
            <code className="text-xs text-muted">{run.decision.authorAgentId}</code>
          </div>
          {run.decision.explanation && (
            <p className="m-0 whitespace-pre-wrap text-xs">{run.decision.explanation}</p>
          )}
          {run.decision.diagnosticNotes && run.decision.diagnosticNotes.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
              {run.decision.diagnosticNotes.map((item) => (
                <li key={item.action}>
                  <code className="font-medium">{item.action}</code>{" "}
                  <Chip tone="warn">{item.category}</Chip>
                  <p className="m-0 mt-0.5 whitespace-pre-wrap text-muted">{item.evidence}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {run.recheck && (
        <Notice tone="fail" className="bg-panel">
          <p className="m-0 font-medium">
            {run.recheck.stage}, round {run.recheck.round}: {run.recheck.action} failed twice.
          </p>
          <p className="mt-1 text-fg">
            Check the logs first. You and the owning chat share one recheck on this approved
            revision. A third test failure ends the run.
          </p>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void act("recheck")}>
            Recheck test
          </Button>
        </Notice>
      )}
      {run.blocked && !run.recheck && (
        <Notice tone="warn" className="bg-panel">
          <p className="m-0 font-medium">The run is stuck</p>
          <p className="mt-1 text-fg">{run.blocked}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void act("retry")}>
              Retry
            </Button>
            {/* A block with no open turn (a gate action, uncommitted files) has no agent to replace. */}
            {run.turns.some((turn) => turn.reportedAt === undefined && !turn.error) && (
              <Button size="sm" disabled={busy} onClick={() => void act("fresh")}>
                Fresh agent
              </Button>
            )}
          </div>
        </Notice>
      )}
      {error && <Notice tone="fail">{error}</Notice>}
      <Timeline
        run={run}
        workspaceId={workspaceId}
        now={now}
        visible={open}
        revision={revision}
        target={target}
        chatId={chatId}
      />
    </section>
  );
}

function PipelineTab({
  workspace,
  target,
  chatId,
}: {
  workspace: Workspace;
  target?: WorkspaceTarget | undefined;
  chatId?: string | undefined;
}) {
  const runs = useRuns(workspace.id);
  const [now, setNow] = useState(() => Date.now());
  const active = runs?.find(isActive);
  const groups = pipelineHistories(runs ?? []);
  const anyActive = Boolean(active || groups.some((group) => group.awaiting));
  useEffect(() => {
    if (!anyActive) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [anyActive]);
  if (!runs) {
    return (
      <div className="p-4">
        <Spinner />
      </div>
    );
  }
  const lead = active ?? runs[0];
  const latest = groups.find((group) => group.current === lead);
  const earlier = groups.filter((group) => group !== latest);
  const targetRun = target?.runId ? runs.find((run) => run.id === target.runId) : undefined;
  const card = (run: PipelineRun, revision: number) => {
    const targeted = targetRun?.id === run.id;
    return (
      <RunCard
        key={targeted ? `target:${JSON.stringify(target)}` : run.id}
        run={run}
        revision={revision}
        workspaceId={workspace.id}
        now={now}
        defaultOpen={target ? targeted : run === lead}
        target={targeted ? target : undefined}
        chatId={chatId}
      />
    );
  };
  const sequence = (group: PipelineHistory) => {
    if (!group.revisions) return card(group.current, 0);
    return (
      <section
        key={group.root.id}
        aria-label={group.title}
        className="space-y-3 rounded-xl border border-line p-3 [overflow-wrap:anywhere]"
      >
        <strong className="text-sm">{group.title}</strong>
        <div className="text-xs text-muted">
          {group.revisions} {group.revisions === 1 ? "revision" : "revisions"} ·{" "}
          {pipelineElapsed(group, now)} elapsed · {group.outstanding.length} outstanding{" "}
          {group.outstanding.length === 1 ? "finding" : "findings"}
        </div>
        {group.passes.map(card).reverse()}
      </section>
    );
  };
  // Keep the cards and draft keyed together as runs move into history.
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="flex flex-col gap-3 p-4">
        {target && !targetRun && (
          <Notice tone="warn" className="bg-panel">
            <p className="m-0">
              The requested pipeline destination is not available in this workspace.
            </p>
            <a
              href={workspaceDestinationHref({
                workspaceId: workspace.id,
                tab: "pipeline",
                chatId,
              })}
              className="text-accent-strong"
            >
              Open the Pipeline tab
            </a>
          </Notice>
        )}
        {lead && (
          <SectionLabel>
            {active ? "Active run" : latest?.awaiting ? "Awaiting owner decision" : "Latest result"}
          </SectionLabel>
        )}
        {[
          latest && sequence(latest),
          <StartForm
            key={workspace.id}
            workspace={workspace}
            mode={active ? "active" : lead ? "another" : "empty"}
          />,
          earlier.length > 0 && (
            <SectionLabel key="earlier" className="mt-3">
              Earlier runs
            </SectionLabel>
          ),
          ...earlier.map(sequence),
        ]}
        {!lead && (
          <EmptyState icon={Workflow} title="No runs yet">
            Start a pipeline above.
          </EmptyState>
        )}
      </div>
    </div>
  );
}

/** A short line in the Details tab: the latest run's state and stage, and what its latest review found. */
function PipelinePanel({ workspace, onLoaded }: { workspace: Workspace; onLoaded: () => void }) {
  const runs = useRuns(workspace.id);
  useEffect(() => {
    if (runs !== undefined) onLoaded();
  }, [runs, onLoaded]);
  const run = runs?.[0];
  if (!run) return null;
  const shown = shownState(run);
  const group = pipelineHistories(runs ?? [run])[0];
  const counts = group?.revisions ? { blocking: 0, important: 0, minor: 0 } : openFindings(run);
  if (group?.revisions && counts)
    for (const { finding } of group.outstanding) counts[finding.severity]++;
  return (
    <CollapsibleSection title="Pipeline">
      <div className="flex flex-wrap items-center gap-1.5 text-sm">
        <span>
          {group?.revisions ? `${group.title} · Correction ${group.revisions}` : run.pipelineId}
        </span>
        <Chip tone={shown.tone}>{shown.text}</Chip>
        <Chip mono>
          stage{" "}
          {stageGroups(run.stages)
            .find((group) => group.includes(run.stageIndex))
            ?.map((index) => run.stages[index]?.name)
            .join(", ")}
        </Chip>
        {run.blocked && !run.recheck && <Chip tone="warn">Stuck</Chip>}
      </div>
      {counts && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {SEVERITIES.map(({ severity, title, tone }) => (
            <Chip key={severity} tone={counts[severity] > 0 ? tone : "neutral"}>
              {title} · {counts[severity]}
            </Chip>
          ))}
        </div>
      )}
    </CollapsibleSection>
  );
}

const AgentResponse = Type.Object({ agent: Agent });

/** At the end of a stage chat while its turn is open: a message there cannot stop the run. */
function StageChatNote({ chatId }: { chatId: string }) {
  const api = useApi();
  const [workspaceId, setWorkspaceId] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    let live = true;
    api
      .get(`agents/${chatId}`)
      .then((body) => {
        const { agent } = parse(AgentResponse, body, "agent");
        // Only a stage agent has pipeline turns; other chats need no runs feed.
        if (live && agent.kind === "stage") setWorkspaceId(agent.workspaceId);
      })
      .catch((caught: unknown) => live && setError(message(caught)));
    return () => {
      live = false;
    };
  }, [api, chatId]);
  if (error) return <Notice tone="fail">{error}</Notice>;
  return workspaceId ? <OpenTurnNote workspaceId={workspaceId} chatId={chatId} /> : null;
}

function OpenTurnNote({ workspaceId, chatId }: { workspaceId: string; chatId: string }) {
  const open = useRuns(workspaceId)?.some(
    (run) =>
      run.state === "running" &&
      !run.paused &&
      run.turns.some(
        (turn) => turn.agentId === chatId && turn.reportedAt === undefined && !turn.error,
      ),
  );
  if (!open) return null;
  return (
    <Notice tone="info">
      The pipeline goes on after this turn. To stop it, use Pause on the Pipeline tab.
    </Notice>
  );
}

export const pipelinesWeb: WebModule = {
  id: "pipelines",
  requires: ["workspaces", "agents"],
  core: false,
  setup(host) {
    host.use(AgentsWebKey).addChatPanel("pipelines-note", StageChatNote);
    const view = host.use(WorkspaceViewKey);
    view.addTab({ id: "pipeline", title: "Pipeline", order: 6, component: PipelineTab });
    view.addPanel({ id: "pipeline", order: 6, component: PipelinePanel });
  },
};
