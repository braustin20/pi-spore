import { type WorkspaceTarget, workspaceDestinationHref } from "@pi-spore/mod-workspaces/web";
import {
  GATE_LOG_HEADING,
  type Lane,
  type PipelineRun,
  type PipelineTurn,
  pipelineHistories,
  type Run,
  stageGroups,
} from "@pi-spore/shared";
import { active, lanePipeline, type Pipelines, type RelatedRun } from "./run-data.js";

export type Context = RelatedRun | PipelineRun;

export function destinations(workspaceId: string, chatId?: string) {
  const pane = (id: string, tab: string, target?: WorkspaceTarget) =>
    workspaceDestinationHref({
      workspaceId: id,
      tab,
      chatId: id === workspaceId ? chatId : undefined,
      ...target,
    });
  return {
    pipeline: (run: PipelineRun, target?: WorkspaceTarget) =>
      pane(run.workspaceId, "pipeline", { runId: run.id, ...target }),
    changes: (id: string) => pane(id, "changes"),
  };
}
export type Destinations = ReturnType<typeof destinations>;
export const transcript = (id: string, agent: string) =>
  `#/workspaces/${encodeURIComponent(id)}/chats/${encodeURIComponent(agent)}`;

export const roleName = {
  worker: "Worker",
  reviewer: "Reviewer",
  "adversarial-reviewer": "Adversarial reviewer",
};

export function pipelineStatus(run: PipelineRun, turns = run.turns) {
  if (run.state === "passed") return "Complete";
  if (run.state === "failed") return "Failed";
  if (run.state === "changes_requested")
    return run.decision ? "Disagreement recorded" : "Changes requested";
  if (run.state === "stopped") return "Cancelled";
  if (run.state === "waiting_user") return "Waiting for you";
  if (run.recheck) return "Waiting for recheck";
  if (run.blocked) return "Blocked";
  if (run.paused) return "Paused";
  const open = turns.filter((turn) => !turn.report && !turn.error);
  if (open.some((turn) => turn.question)) return "Waiting for answer";
  if (open.length && open.every((turn) => turn.routing?.route === "wait")) return "Queued";
  return "Running";
}

export function turnStatus(run: PipelineRun, turn: PipelineTurn) {
  if (turn.error) return "Failed";
  if (turn.report?.verdict === "approve") return "Approved";
  if (turn.report?.verdict === "revise") return "Changes requested";
  return turn.report ? "Complete" : pipelineStatus(run, [turn]);
}

export function laneStatus(lane: Lane, run?: PipelineRun) {
  if (lane.state === "running")
    return run ? pipelineStatus(run) : lane.blocked ? "Blocked" : "Running";
  return {
    approval: "Waiting for you",
    waiting: "Queued",
    starting: lane.launchJobId ? "Launch blocked" : "Starting",
    passed: "Passed",
    failed: "Failed",
    changes_requested: "Changes requested",
    declined: "Declined",
    merging: "Merging",
    merged: "Merged",
    cancelled: "Cancelled",
  }[lane.state];
}

export function coordinatorStatus(run: Run) {
  if (run.state === "finished") return "PR opened";
  return run.state === "cancelled" ? "Cancelled" : "Running";
}

export function currentLane(run: Run, lane: Lane, pipelines: Pipelines) {
  const pipeline = lane.state === "starting" ? undefined : lanePipeline(lane, pipelines);
  const status = laneStatus(lane, pipeline);
  const asking =
    status === "Running" && run.questions.some((question) => question.laneId === lane.id);
  return { pipeline, asking, status: asking ? "Waiting for answer" : status };
}

export function graphInput(
  context: Context,
  pipelines: Pipelines,
  links: Destinations,
  showLane: (id: string) => void,
) {
  if ("run" in context) {
    const { run } = context;
    return {
      run,
      coordinator: {
        status: coordinatorStatus(run),
        destination: transcript(run.workspaceId, run.coordinatorAgentId),
      },
      lane(lane: Lane) {
        const { status, pipeline } = currentLane(run, lane, pipelines);
        return {
          status,
          destination: pipeline ? links.pipeline(pipeline) : () => showLane(lane.id),
        };
      },
    };
  }
  return {
    pipeline: context,
    href: (target?: WorkspaceTarget) => links.pipeline(context, target),
    turn: (turn: PipelineTurn) => ({
      status: turnStatus(context, turn),
      destination:
        turn.kind === "task" && !turn.error && !context.blocked
          ? transcript(context.workspaceId, turn.agentId)
          : links.pipeline(context, { turnId: turn.id }),
    }),
  };
}

export function latestGates(run: PipelineRun) {
  return [...new Map(run.gateRuns.map((gate) => [gate.stage, gate])).values()];
}

// The failed run holds one log: the first red member in stage order, not every gate's output.
export function outputGate(run: PipelineRun) {
  if (run.state !== "failed") return;
  const stage = run.stages[run.stageIndex];
  const log = run.message?.split(`\n${GATE_LOG_HEADING}\n`)[1];
  if (!run.gateRuns.length && stage?.gates && (log ?? run.message)?.trim())
    return { gate: stage.name };
  if (!log?.trim()) return;
  const group = stageGroups(run.stages).find((indices) => indices.includes(run.stageIndex));
  const gates = latestGates(run);
  for (const index of group ?? []) {
    const gate = gates.find(
      (item) => item.stage === run.stages[index]?.name && item.state === "failed",
    );
    if (gate) return { gate: gate.stage, round: gate.round };
  }
}

export function overview(context: Context, pipelines: Pipelines) {
  if (!("run" in context)) {
    const status = pipelineStatus(context);
    const reason =
      context.blocked ??
      context.message ??
      context.turns.find((turn) => turn.question)?.question?.question;
    return { status, notes: reason ? [reason.split("\n")[0]] : [] };
  }
  const { run } = context;
  const notes: string[] = [];
  const states = run.lanes.map((lane) => {
    const { pipeline, status, asking } = currentLane(run, lane, pipelines);
    if (asking) {
      notes.push(`${lane.name}: waiting for coordinator`);
    } else if (status === "Launch blocked") {
      notes.push(`${lane.name}: ${lane.blocked}`);
    } else if (status === "Blocked") {
      const open = pipeline?.turns.filter((turn) => !turn.report && !turn.error);
      notes.push(`${lane.name}: ${open?.length === 1 ? `${open[0]?.stage} ` : ""}blocked`);
    } else if (
      status === "Failed" &&
      pipeline &&
      latestGates(pipeline).some((gate) => gate.state === "failed")
    ) {
      notes.push(`${lane.name}: gate failed`);
    } else if (
      ["Waiting for you", "Waiting for answer", "Paused", "Failed", "Changes requested"].includes(
        status,
      )
    ) {
      notes.push(`${lane.name}: ${status.toLowerCase()}`);
    }
    return status;
  });
  const priority = [
    "Waiting for you",
    "Launch blocked",
    "Blocked",
    "Failed",
    "Changes requested",
    "Paused",
    "Waiting for answer",
  ];
  const status =
    run.state === "cancelled"
      ? "Cancelled"
      : (priority.find((value) => states.includes(value)) ??
        (run.state === "finished" ? "PR opened" : "Running"));
  return { status, notes };
}

export interface ActivityEntry {
  key: string;
  time: number;
  title: string;
  detail: string;
  link?: { label: string; href: string; agentId?: string };
}

function reportTitle(turn: PipelineTurn) {
  if (turn.report?.verdict === "approve") return "Review approved";
  if (turn.report?.verdict === "revise") return "Review requested changes";
  if (turn.kind === "fix") return "Worker reported a fix";
  if (turn.kind === "polish") return "Worker reported polish";
  return `${roleName[turn.role]} reported`;
}

export function groupFor(pass: PipelineRun, pipelines: Pipelines) {
  return pipelineHistories(pipelines.get(pass.workspaceId)?.current ?? [pass]).find((group) =>
    group.passes.some((item) => item.id === pass.id),
  );
}

export function activity(context: Context, pipelines: Pipelines, links: Destinations) {
  const events: ActivityEntry[] = [];
  function execution(run: PipelineRun, lane?: Lane) {
    const name = lane?.name ?? run.name ?? run.pipelineId;
    events.push({
      key: `2-start:${run.id}`,
      time: run.createdAt,
      title: "Pipeline started",
      detail: name === run.pipelineId ? name : `${run.pipelineId} · ${name}`,
    });
    for (const turn of run.turns) {
      if (!turn.report || turn.reportedAt === undefined) continue;
      const findings = turn.report.findings ?? [];
      const index = Math.max(
        0,
        findings.findIndex((finding) => finding.severity === "blocking"),
      );
      const finding = findings[index];
      events.push({
        key: `4-report:${turn.id}:${run.id}`,
        time: turn.reportedAt,
        title: reportTitle(turn),
        detail: `${lane ? `${lane.name} · ` : ""}${finding?.title ?? turn.report.summary}`,
        link: finding
          ? { label: "Finding", href: links.pipeline(run, { turnId: turn.id, finding: index + 1 }) }
          : {
              label: "Transcript",
              href: transcript(run.workspaceId, turn.agentId),
              agentId: turn.agentId,
            },
      });
    }
    if (run.endedAt !== undefined && !active(run))
      events.push({
        key: `5-end:${run.id}`,
        time: run.endedAt,
        title: `Pipeline ${run.state === "stopped" ? "cancelled" : run.state.replaceAll("_", " ")}`,
        detail: name,
        link: { label: "Pipeline", href: links.pipeline(run) },
      });
  }
  if ("run" in context) {
    const { run, questions, attempts } = context;
    events.push({
      key: `0-run:${run.id}`,
      time: run.createdAt,
      title: "Run created",
      detail: run.line,
    });
    for (const lane of run.lanes) {
      events.push({
        key: `1-lane:${lane.id}`,
        time: lane.createdAt,
        title: "Lane created",
        detail: `${lane.name} · Wave ${lane.wave}`,
      });
      if (!lane.workspaceId) continue;
      for (const group of pipelineHistories(pipelines.get(lane.workspaceId)?.current ?? [])) {
        if (group.passes.some((pass) => attempts.get(lane.id)?.has(pass.id))) {
          for (const pass of group.passes) execution(pass, lane);
        }
      }
    }
    for (const question of questions.values()) {
      const lane = run.lanes.find((item) => item.id === question.laneId);
      events.push({
        key: `3-question:${question.id}`,
        time: question.createdAt,
        title: "Lane asked coordinator",
        detail: `${lane?.name ?? question.laneId} · ${question.question}`,
        ...(lane?.workspaceId && {
          link: { label: "Transcript", href: transcript(lane.workspaceId, question.agentId) },
        }),
      });
    }
  } else {
    const group = groupFor(context, pipelines);
    for (const pass of group?.passes ?? [context]) execution(pass);
  }
  return events.sort((a, b) => a.time - b.time || a.key.localeCompare(b.key));
}
