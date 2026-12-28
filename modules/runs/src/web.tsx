import {
  type ApprovalViewProps,
  type AttentionWeb,
  AttentionWebKey,
} from "@pi-spore/mod-attention/web";
import { type NavigationRuns, WorkspaceViewKey } from "@pi-spore/mod-workspaces/web";
import { useApi, type WebModule } from "@pi-spore/module-api";
import {
  type Lane,
  type LaneState,
  type Project,
  ProjectList,
  parse,
  Run,
  RunPrSubject,
  type RunState,
  type Workspace,
} from "@pi-spore/shared";
import {
  Button,
  Chip,
  CollapsibleSection,
  EmptyState,
  Field,
  Input,
  MarkdownEditor,
  Notice,
  Page,
  PageHeader,
  Panel,
  PanelHeader,
  SectionLabel,
  Select,
  Spinner,
  Textarea,
  type Tone,
} from "@pi-spore/ui";
import { Network } from "lucide-react";
import { type SubmitEvent, useEffect, useMemo, useState } from "react";
import Type from "typebox";
import { subscribeRuns } from "./run-data.js";
import { RunPane } from "./run-pane.js";
import { type RunGraphView, RunViewKey } from "./web-contract.js";

export { type RunGraphInput, type RunGraphView, RunViewKey } from "./web-contract.js";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const STATES: NavigationRuns["states"] = {
  approval: { text: "Needs your approval", tone: "warn", wait: "user" },
  waiting: { text: "Waiting for its wave", tone: "neutral" },
  starting: { text: "Starting", tone: "run" },
  running: { text: "Running", tone: "run" },
  passed: { text: "Passed", tone: "ok" },
  failed: { text: "Failed", tone: "fail" },
  changes_requested: { text: "Changes requested", tone: "warn" },
  declined: { text: "Declined", tone: "neutral" },
  merging: { text: "Merging", tone: "run" },
  merged: { text: "Merged", tone: "ok" },
  cancelled: { text: "Cancelled", tone: "neutral" },
};

const RUN_STATES: Record<RunState, { text: string; tone: Tone }> = {
  running: { text: "Running", tone: "run" },
  cancelled: { text: "Cancelled", tone: "neutral" },
  finished: { text: "PR opened", tone: "ok" },
};

const RunBody = Type.Object({ run: Run });

/** Every run, newest first: the topic sends the snapshot, then every change. */
function useRuns(): Run[] | undefined {
  const api = useApi();
  const [runs, setRuns] = useState<Run[] | undefined>();
  useEffect(() => subscribeRuns(api, setRuns), [api]);
  return runs;
}

/** The lanes of a run, one group per wave, lowest wave first. */
function byWave(lanes: readonly Lane[]): [number, Lane[]][] {
  const waves = new Map<number, Lane[]>();
  for (const lane of lanes) waves.set(lane.wave, [...(waves.get(lane.wave) ?? []), lane]);
  return [...waves].sort(([a], [b]) => a - b);
}

/** A lane the user can drop: one that is waiting, passed, or failed, in a run not cancelled. */
const canDecline = (runState: RunState, laneState: LaneState) =>
  runState !== "cancelled" &&
  (laneState === "waiting" ||
    laneState === "passed" ||
    laneState === "failed" ||
    laneState === "changes_requested");

function LaneRow({ runId, runState, lane }: { runId: string; runState: RunState; lane: Lane }) {
  const api = useApi();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const shown = STATES[lane.state];
  const chipText = lane.mergeStep ? `${shown.text}: ${lane.mergeStep}` : shown.text;
  const declineable = canDecline(runState, lane.state);
  const retry = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const target = lane.launchJobId
        ? `jobs/${lane.launchJobId}`
        : `pipelines/runs/${lane.pipelineRunId}`;
      await api.send("POST", `${target}/retry`);
    } catch (caught) {
      setError(message(caught));
    }
    setBusy(false);
  };
  const decline = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.send("POST", `runs/${runId}/lanes/${lane.id}/decline`, { reason: reason.trim() });
      setDeclining(false);
      setReason("");
    } catch (caught) {
      setError(message(caught));
    }
    setBusy(false);
  };
  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {lane.workspaceId ? (
          <a href={`#/workspaces/${lane.workspaceId}`} className="font-medium">
            {lane.name}
          </a>
        ) : (
          <span className="font-medium">{lane.name}</span>
        )}
        {!lane.launchJobId && <Chip tone={shown.tone}>{chipText}</Chip>}
        {lane.blocked && <Chip tone="warn">{lane.launchJobId ? "Launch blocked" : "Blocked"}</Chip>}
        {lane.model && <Chip mono>{lane.model}</Chip>}
        {declineable && !declining && (
          <Button variant="danger" size="sm" disabled={busy} onClick={() => setDeclining(true)}>
            Decline
          </Button>
        )}
      </div>
      {lane.message && (
        <p className="m-0 text-xs text-muted [overflow-wrap:anywhere]">{lane.message}</p>
      )}
      {lane.blocked && (
        <Notice tone="warn">
          <p className="m-0 [overflow-wrap:anywhere]">{lane.blocked}</p>
          <Button size="sm" className="mt-2" disabled={busy} onClick={() => void retry()}>
            Retry
          </Button>
        </Notice>
      )}
      {/* A snapshot can make the lane or the run ineligible while the confirm is open, so it goes away with them. */}
      {declineable && declining && (
        <Notice tone="warn">
          <p className="m-0 [overflow-wrap:anywhere]">
            Decline lane "{lane.name}"? It will not be merged. Nothing is deleted: its workspace and
            branch stay. The coordinator is told.
          </p>
          <div className="mt-2">
            <Field label="Reason">
              <Textarea
                rows={3}
                maxLength={2000}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </Field>
          </div>
          <div className="mt-2 flex gap-2">
            <Button
              variant="danger"
              size="sm"
              disabled={busy || reason.trim() === ""}
              onClick={() => void decline()}
            >
              {busy && <Spinner />}
              Decline lane
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDeclining(false)}>
              Keep lane
            </Button>
          </div>
        </Notice>
      )}
      {error && <Notice tone="fail">{error}</Notice>}
    </li>
  );
}

function CancelRun({ run }: { run: Run }) {
  const api = useApi();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const cancel = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.send("POST", `runs/${run.id}/cancel`, {});
      setConfirming(false);
    } catch (caught) {
      setError(message(caught));
    }
    setBusy(false);
  };

  return (
    <>
      {error && <Notice tone="fail">{error}</Notice>}
      {confirming ? (
        <Notice tone="warn">
          <p>
            Cancel run {run.line}? The coordinator chat, every lane's pipeline and agents, and a
            merge in progress stop. Unmerged lanes become cancelled. Nothing is deleted: workspaces,
            branches, and artifacts stay.
          </p>
          <div className="mt-2 flex gap-2">
            <Button variant="danger" size="sm" disabled={busy} onClick={() => void cancel()}>
              {busy && <Spinner />}
              Cancel run
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
              Keep running
            </Button>
          </div>
        </Notice>
      ) : (
        <div>
          <Button variant="danger" size="sm" onClick={() => setConfirming(true)}>
            Cancel
          </Button>
        </div>
      )}
    </>
  );
}

function RunCard({ run }: { run: Run }) {
  const shown = RUN_STATES[run.state];
  return (
    <section
      aria-label={`Run ${run.line}`}
      className="flex flex-col gap-2 rounded-xl border border-line bg-raised/40 p-3"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <a href={`#/workspaces/${run.workspaceId}`} className="font-medium">
          {run.line}
        </a>
        <Chip tone={shown.tone}>{shown.text}</Chip>
        <Chip mono>from {run.base}</Chip>
        <Chip mono>gates {run.gates.join(", ")}</Chip>
      </div>
      {run.lanes.length === 0 && <p className="m-0 text-xs text-muted">No lanes yet.</p>}
      {byWave(run.lanes).map(([wave, lanes]) => (
        <div key={wave}>
          <SectionLabel>Wave {wave}</SectionLabel>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {lanes.map((lane) => (
              <LaneRow key={lane.id} runId={run.id} runState={run.state} lane={lane} />
            ))}
          </ul>
        </div>
      ))}
      {run.questions.map((question) => (
        <Notice key={question.id} tone="warn">
          Lane {run.lanes.find((lane) => lane.id === question.laneId)?.name ?? question.laneId}{" "}
          asks: <span className="whitespace-pre-wrap">{question.question}</span>
        </Notice>
      ))}
      {run.state === "running" && <CancelRun run={run} />}
    </section>
  );
}

function StartForm({ projects }: { projects: readonly Project[] }) {
  const api = useApi();
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [gates, setGates] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const start = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const gateList = gates
        .split(",")
        .map((gate) => gate.trim())
        .filter(Boolean);
      const body = await api.send("POST", "runs", {
        projectId,
        name,
        ...(base.trim() ? { base: base.trim() } : {}),
        ...(gateList.length > 0 ? { gates: gateList } : {}),
      });
      window.location.hash = `#/workspaces/${parse(RunBody, body, "run").run.workspaceId}`;
    } catch (caught) {
      setError(message(caught));
    }
    setBusy(false);
  };

  return (
    <Panel>
      <PanelHeader title="Start a run" />
      <form onSubmit={(event) => void start(event)} className="flex flex-col gap-3">
        {error && <Notice tone="fail">{error}</Notice>}
        <Field label="Project">
          <Select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Name">
          <Input value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label="Base (optional)">
          <Input
            value={base}
            onChange={(event) => setBase(event.target.value)}
            placeholder="The current line"
          />
        </Field>
        <Field label="Gates (optional, comma list)">
          <Input
            value={gates}
            onChange={(event) => setGates(event.target.value)}
            placeholder="check, test"
          />
        </Field>
        <div>
          <Button
            type="submit"
            variant="primary"
            disabled={busy || projectId === "" || name.trim() === ""}
          >
            {busy && <Spinner />}
            Start
          </Button>
        </div>
      </form>
    </Panel>
  );
}

function RunsPage() {
  const api = useApi();
  const runs = useRuns();
  const [projects, setProjects] = useState<Project[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    api
      .get("projects")
      .then((raw) => setProjects(parse(ProjectList, raw, "project list").projects))
      .catch((caught) => setError(message(caught)));
  }, [api]);

  return (
    <Page>
      <PageHeader title="Runs" />
      {error && <Notice tone="fail">{error}</Notice>}
      {!runs || !projects ? (
        <Spinner />
      ) : (
        <>
          <StartForm projects={projects} />
          {runs.length === 0 && (
            <EmptyState icon={Network} title="No runs yet">
              Start a run above.
            </EmptyState>
          )}
          {projects
            .filter((project) => runs.some((run) => run.projectId === project.id))
            .map((project) => (
              <div key={project.id} className="flex flex-col gap-2">
                <SectionLabel>{project.name}</SectionLabel>
                {runs
                  .filter((run) => run.projectId === project.id)
                  .map((run) => (
                    <RunCard key={run.id} run={run} />
                  ))}
              </div>
            ))}
        </>
      )}
    </Page>
  );
}

/** In a run workspace: the run. In a lane workspace: a link back to its run. Elsewhere: nothing. */
function RunPanel({ workspace, onLoaded }: { workspace: Workspace; onLoaded: () => void }) {
  const runs = useRuns();
  useEffect(() => {
    if (runs !== undefined) onLoaded();
  }, [runs, onLoaded]);
  const run = runs?.find((candidate) => candidate.workspaceId === workspace.id);
  if (run) {
    return (
      <CollapsibleSection title="Run">
        <RunCard run={run} />
      </CollapsibleSection>
    );
  }
  const parent = runs?.find((candidate) =>
    candidate.lanes.some((lane) => lane.workspaceId === workspace.id),
  );
  const lane = parent?.lanes.find((candidate) => candidate.workspaceId === workspace.id);
  if (!parent || !lane) return null;
  return (
    <CollapsibleSection title="Run">
      <p className="m-0 text-sm">
        Lane {lane.name} of run <a href={`#/workspaces/${parent.workspaceId}`}>{parent.line}</a>
      </p>
    </CollapsibleSection>
  );
}

let DeclineNote: AttentionWeb["DeclineNote"] | undefined;
let ReviewEvidence: AttentionWeb["ReviewEvidence"] | undefined;

/** A `run-pr` approval on Home: the PR the run wants to open. Approve may change only the title and the body. */
function RunPrView({ approval, busy, approve, decline }: ApprovalViewProps) {
  const subject = parse(RunPrSubject, approval.subject, "run-pr approval");
  const [title, setTitle] = useState(subject.title);
  const [body, setBody] = useState(subject.body);
  const [note, setNote] = useState("");
  const Note = DeclineNote as AttentionWeb["DeclineNote"];
  const Evidence = ReviewEvidence as AttentionWeb["ReviewEvidence"];
  return (
    <div className="flex flex-col gap-2.5 text-sm">
      <p className="m-0">
        From <code>{subject.head}</code> into <code>{subject.base}</code>
      </p>
      {subject.evidence && <Evidence evidence={subject.evidence} />}
      {subject.declinedLanes && subject.declinedLanes.length > 0 && (
        <section
          aria-label="Declined lanes"
          className="flex flex-col gap-1.5 rounded-lg border border-line bg-panel p-3 [overflow-wrap:anywhere]"
        >
          <SectionLabel>Declined lanes</SectionLabel>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
            {subject.declinedLanes.map((lane) => (
              <li key={lane.name}>
                <span className="font-medium">{lane.name}</span>:{" "}
                <span className="whitespace-pre-wrap text-muted">{lane.reason}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <Field label="Title">
        <Input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={256} />
      </Field>
      <MarkdownEditor label="Description" value={body} onChange={setBody} />
      <Notice>{approval.reason}</Notice>
      <Note note={note} onChange={setNote} />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={busy || title.trim() === ""}
          onClick={() => approve({ ...subject, title: title.trim(), body })}
        >
          Open PR
        </Button>
        <Button disabled={busy} onClick={() => decline(note.trim() || undefined)}>
          Decline
        </Button>
      </div>
    </div>
  );
}

export const runsWeb: WebModule = {
  id: "runs",
  requires: ["workspaces", "attention"],
  core: false,
  setup(host) {
    const attention = host.use(AttentionWebKey);
    DeclineNote = attention.DeclineNote;
    ReviewEvidence = attention.ReviewEvidence;
    attention.addApprovalView("run-pr", RunPrView);
    const view = host.use(WorkspaceViewKey);
    view.setRuns(() => {
      const runs = useRuns();
      return useMemo(() => ({ runs, states: STATES }), [runs]);
    });
    view.addPanel({ id: "run", order: 7, component: RunPanel });
    let graph: RunGraphView | undefined;
    host.provide(RunViewKey, {
      setGraph(renderer) {
        if (graph) throw new Error("The Run graph is set twice");
        graph = renderer;
      },
    });
    view.addTab({
      id: "work",
      title: "Work",
      order: -1,
      component: (props) => <RunPane {...props} work renderGraph={graph} />,
    });
    view.addTab({
      id: "run",
      title: "Run",
      order: 7,
      component: (props) => <RunPane {...props} renderGraph={graph} />,
    });
    host.addPage({
      path: "/runs",
      title: "Runs",
      rail: { order: 6, icon: Network },
      component: RunsPage,
    });
  },
};
