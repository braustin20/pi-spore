import type { RunGraphInput, RunGraphView } from "@pi-spore/mod-runs/web";
import type { GraphStep, PipelineRun, Run } from "@pi-spore/shared";
import { SectionLabel } from "@pi-spore/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Pod, threadPath } from "./canvas.js";
import { stepsOf } from "./graph.js";
import type { LaneNode } from "./lanes.js";
import { toRounds } from "./layout.js";

interface Node {
  id: string;
  label: string;
  status: string;
  destination: string | (() => void);
  parents: string[];
  owned?: boolean;
}

function laneGraph(input: RunGraphInput & { run: Run }, lanes: LaneNode[][]) {
  const root = { id: input.run.id, label: "Coordinator", parents: [], ...input.coordinator };
  const rows: Node[][] = [[root]];
  for (const row of lanes) {
    rows.push(
      row.map(({ lane, parents }) => {
        const { status, destination } = input.lane(lane);
        const waiting = parents.filter((parent) => parent.state !== "merged");
        return {
          id: lane.id,
          label: lane.name,
          destination,
          status:
            lane.state === "waiting" && waiting.length
              ? `Waiting for ${waiting.map((p) => p.name).join(", ")}`
              : status,
          owned: !parents.length,
          parents: parents.length ? parents.map((p) => p.id) : [root.id],
        };
      }),
    );
  }
  const targets = rows.flat().filter((node) => !node.owned && node.parents.length);
  const target = targets.length === 1 ? ` for ${targets[0]?.label}` : "";
  return {
    rows,
    title: "Lane dependencies",
    legend: `Dashed lines show ownership. Arrows show prerequisites${target}.`,
  };
}

function label(step: GraphStep) {
  if (step.kind === "task") return "Worker";
  const name = step.kind === "fix" || step.kind === "polish" ? step.kind : step.stage;
  return name.charAt(0).toUpperCase() + name.slice(1).replace(/[-_]/g, " ");
}

function pipelineGraph(input: RunGraphInput & { pipeline: PipelineRun }) {
  const run = input.pipeline;
  // A fresh agent replaces the failed attempt; the two aren't siblings or prerequisites.
  const turns = run.turns.filter((turn) => !turn.error);
  const rounds = toRounds(stepsOf({ ...run, turns }, () => undefined));
  const parallel = rounds.findIndex((row) => row.length > 1);
  const reviews = rounds[parallel];
  const repeated = rounds.some((row) => row.some((step) => (step.round ?? 1) > 1));
  const paired =
    reviews?.length === 2 && reviews.every((step) => step.kind === "review") && !repeated;
  const next = rounds[parallel + 1];
  const separateGates = paired && next?.length === 1 && next[0]?.kind === "gates";
  const rows = rounds.map((row, index) => {
    const previous = rounds[index - 1] ?? [];
    return row.map((step): Node => {
      const turn = turns.find((turn) => turn.id === step.id);
      const node = {
        id: step.id,
        label:
          label(step) + (repeated && step.round && step.kind !== "task" ? ` · R${step.round}` : ""),
        parents: previous.map((p) => p.id),
      };
      if (turn) return { ...node, ...input.turn(turn) };
      const gate = run.gateRuns.findLast((gate) => gate.stage === step.stage);
      const latest = gate && step.round === gate.round;
      let status = "Not started";
      if (step.state === "done") status = step.outcome === "passed" ? "Passed" : "Complete";
      else if (step.state === "failed") {
        const ended = run.gateRuns.find((g) => g.stage === step.stage && g.round === step.round);
        if (ended?.state === "running") status = "Interrupted";
        else status = run.state === "stopped" && !ended ? "Cancelled" : "Failed";
      } else if (step.state === "running")
        status = run.blocked ? "Blocked" : run.paused ? "Paused" : "Running";
      else if (run.state === "running" && previous.some((p) => p.state === "running")) {
        status = previous.every((p) => p.kind === "review")
          ? "Waiting for reviews"
          : previous.length === 1 && previous[0]
            ? `Waiting for ${label(previous[0]).toLowerCase()}`
            : "Waiting for group";
      }
      return {
        ...node,
        status,
        destination: input.href(latest ? { gate: gate.stage, round: gate.round } : undefined),
      };
    });
  });
  return {
    rows,
    title: paired ? "Parallel reviews · Round 1" : "Parallel stages",
    legend: separateGates
      ? "Arrows show prerequisites. Both reviews must finish before gates can start."
      : "Arrows show prerequisites. Steps on the same row belong to one parallel group.",
  };
}

// Measure the labels too: long names and wait reasons can wrap in the phone sheet.
function Threads({ rows }: { rows: Node[][] }) {
  const svg = useRef<SVGSVGElement>(null);
  const [paths, setPaths] = useState<React.ReactNode[]>([]);
  useLayoutEffect(() => {
    const box = svg.current?.parentElement;
    if (!box) return;
    const pods = [...box.querySelectorAll<HTMLElement>("[data-pod]")];
    const measure = () => {
      const positions = new Map<string, { x: number; bottom: number; row: number }>();
      const edges = [];
      let i = 0;
      for (const [index, row] of rows.entries()) {
        for (const node of row) {
          const pod = pods[i++];
          if (!pod) continue;
          const x = pod.offsetLeft + pod.offsetWidth / 2;
          const y = pod.offsetTop - 3;
          positions.set(node.id, { x, bottom: pod.offsetTop + pod.offsetHeight + 2, row: index });
          for (const source of node.parents) {
            const from = positions.get(source);
            if (!from) continue;
            // A dependency that skips rows goes around their labels.
            const d =
              from.row === index - 1
                ? threadPath(from.x, from.bottom, x, y, false)
                : `M${from.x},${from.bottom} Q${from.x},${from.bottom + 12} 8,${from.bottom + 16} V${y - 16} Q${x},${y - 12} ${x},${y}`;
            edges.push(
              <path
                key={`${source}:${node.id}`}
                data-source={source}
                data-target={node.id}
                strokeDasharray={node.owned ? "4 6" : undefined}
                d={node.owned ? d : `${d} m-5,-6 5,6 5,-6`}
              />,
            );
          }
        }
      }
      setPaths(edges);
    };
    const observer = new ResizeObserver(measure);
    for (const pod of pods) observer.observe(pod);
    measure();
    return () => observer.disconnect();
  }, [rows]);
  return (
    <svg
      ref={svg}
      aria-hidden="true"
      className="ag-links absolute inset-0 size-full pointer-events-none"
    >
      {paths}
    </svg>
  );
}

const symbol = { ok: "✓", fail: "×", run: "●", neutral: "…", warn: "?", accent: "●" };

export default function RunGraph({
  input,
  lanes,
  tone,
}: {
  input: RunGraphInput;
  lanes: LaneNode[][] | null | undefined;
  tone: Parameters<RunGraphView>[1];
}) {
  const { rows, title, legend } = input.pipeline
    ? pipelineGraph(input)
    : laneGraph(input, lanes ?? []);
  const names = new Map(rows.flat().map((node) => [node.id, node.label]));
  return (
    <>
      <SectionLabel className="mb-3 text-xs">{title}</SectionLabel>
      <div className="ag-group live ag-context">
        <div
          className="relative flex flex-col gap-9 py-4"
          style={{ minWidth: Math.max(...rows.map((row) => row.length)) * 108 }}
        >
          <Threads rows={rows} />
          {rows.map((row) => (
            <div className="flex" key={row[0]?.id}>
              {row.map(({ id, label, destination, status, parents, owned }) => (
                <Pod
                  key={id}
                  className={`ag-compact ag-${tone(status)}`}
                  destination={destination}
                  role={label}
                  meta={status === "Waiting for answer" ? "Needs answer" : status}
                  shape={<span aria-hidden="true">{symbol[tone(status)]}</span>}
                >
                  {parents.length > 0 && (
                    <span className="sr-only">
                      {owned ? "Owned by" : "Requires"}{" "}
                      {parents.map((id) => names.get(id)).join(", ")}
                    </span>
                  )}
                </Pod>
              ))}
            </div>
          ))}
        </div>
      </div>
      <p className="mt-3 mb-0 text-[13px] text-muted">{legend}</p>
    </>
  );
}
