// @vitest-environment happy-dom
import type { PipelineRun, PipelineTurn } from "@pi-spore/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { StepBar, Timeline } from "./timeline.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MIN = 60_000;

const turn = (more: Partial<PipelineTurn>): PipelineTurn => ({
  id: "t1",
  runId: "r1",
  stageIndex: 1,
  stage: "review",
  round: 1,
  kind: "review",
  role: "reviewer",
  agentId: "a1",
  createdAt: 0,
  ...more,
});

const run = (more: Partial<PipelineRun>): PipelineRun => ({
  id: "r1",
  workspaceId: "w1",
  pipelineId: "default",
  source: "built-in",
  hash: "h",
  stages: [
    { name: "implement", role: "worker" },
    { name: "review", role: "reviewer", rounds: 2 },
    { name: "verify", gates: ["check", "test"] },
  ],
  brief: "b",
  askingAgentId: "chat",
  state: "running",
  stageIndex: 1,
  tests: [],
  turns: [],
  gateRuns: [],
  createdAt: 0,
  ...more,
});

const TASK = turn({
  id: "t-task",
  stageIndex: 0,
  stage: "implement",
  kind: "task",
  role: "worker",
  agentId: "a-task",
  createdAt: 1000,
  reportedAt: 1000 + 45_000,
  report: { turn: "t-task", summary: "Built it" },
});
const REVIEW1 = turn({
  id: "t-r1",
  createdAt: 100_000,
  reportedAt: 100_000 + 3 * MIN,
  report: {
    turn: "t-r1",
    summary: "Needs work\nsecond line",
    verdict: "revise",
    findings: [
      { severity: "blocking", title: "Crash on empty input", file: "src/a.ts", line: 12 },
      { severity: "blocking", title: "Leaks a handle" },
      { severity: "minor", title: "Naming" },
    ],
  },
});
const FIX = turn({
  id: "t-fix",
  stageIndex: 1,
  stage: "review",
  kind: "fix",
  role: "worker",
  agentId: "a-fix",
  createdAt: 400_000,
  reportedAt: 410_000,
  report: { turn: "t-fix", summary: "Fixed both" },
});
const REVIEW2 = turn({
  id: "t-r2",
  round: 2,
  createdAt: 500_000,
  reportedAt: 520_000,
  report: { turn: "t-r2", summary: "Good now", verdict: "approve" },
});

let container: HTMLElement | undefined;
let reactRoot: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => reactRoot?.unmount());
  container?.remove();
});

async function mount(element: React.ReactElement) {
  container = document.body.appendChild(document.createElement("div"));
  reactRoot = createRoot(container);
  await act(async () => reactRoot?.render(element));
  return container;
}

const rows = (root: HTMLElement) => [...root.querySelectorAll("li > button[aria-expanded]")];
const expanded = (root: HTMLElement) => rows(root).map((row) => row.getAttribute("aria-expanded"));

describe("Timeline", () => {
  it("lists the turns by createdAt, numbered from 1, whatever the array order", async () => {
    const input = [REVIEW2, FIX, TASK, REVIEW1];
    const root = await mount(
      <Timeline run={run({ turns: input })} workspaceId="w1" now={600_000} />,
    );
    const texts = rows(root).map((row) => row.textContent ?? "");
    expect(texts).toHaveLength(4);
    expect(texts[0]).toMatch(/^1.*implement.*Task/);
    expect(texts[1]).toMatch(/^2.*review.*Review, round 1/);
    // A fix belongs to the worker stage, and says which review it answers.
    expect(texts[2]).toMatch(/^3.*implement.*Fix for review round 1/);
    expect(texts[3]).toMatch(/^4.*review.*Review, round 2/);
    expect(input.map((entry) => entry.id)).toEqual(["t-r2", "t-fix", "t-task", "t-r1"]);
  });

  it("opens only the last row at first, and keeps a row the user opened when a turn arrives", async () => {
    const turns = [TASK, REVIEW1, FIX];
    const root = await mount(<Timeline run={run({ turns })} workspaceId="w1" now={600_000} />);
    expect(expanded(root)).toEqual(["false", "false", "true"]);

    await act(async () => (rows(root)[0] as HTMLElement).click());
    expect(expanded(root)).toEqual(["true", "false", "true"]);

    await act(async () =>
      reactRoot?.render(
        <Timeline run={run({ turns: [...turns, REVIEW2] })} workspaceId="w1" now={600_000} />,
      ),
    );
    expect(expanded(root)).toEqual(["true", "false", "false", "true"]);
  });

  it("shows the verdict, the blocking count, and the duration on a closed row", async () => {
    const root = await mount(
      <Timeline run={run({ turns: [REVIEW1, REVIEW2] })} workspaceId="w1" now={600_000} />,
    );
    const first = rows(root)[0]?.textContent ?? "";
    expect(first).toContain("Revise");
    expect(first).toContain("2 blocking");
    expect(first).toContain("1 minor");
    expect(first).toContain("3 min");
    // The headline is the first line of the summary only.
    expect(root.textContent).toContain("Needs work");
    expect(root.textContent).not.toContain("second line");
  });

  it("shows how many times Retry sent the turn back, and nothing on a first try", async () => {
    const retried = turn({
      id: "t-retry",
      createdAt: 200_000,
      reportedAt: 260_000,
      attempts: 3,
      report: { turn: "t-retry", summary: "Passed on the third try" },
    });
    const root = await mount(
      <Timeline run={run({ turns: [TASK, retried] })} workspaceId="w1" now={600_000} />,
    );
    expect(rows(root)[1]?.textContent).toContain("attempt 3");
    // A turn that was never retried says nothing about attempts.
    expect(rows(root)[0]?.textContent).not.toContain("attempt");
  });

  it("keeps minor findings in a closed group and shows blocking ones", async () => {
    const root = await mount(
      <Timeline run={run({ turns: [REVIEW1] })} workspaceId="w1" now={600_000} />,
    );
    expect(root.textContent).toContain("Crash on empty input");
    expect(root.textContent).toContain("src/a.ts:12");
    expect(root.textContent).not.toContain("Naming");
    const group = root.querySelector('button[data-state="closed"]');
    expect(group?.textContent).toContain("1 minor");
  });

  it("keeps the first failure folded and marks the passing retry as intermittent", async () => {
    const passed = run({
      state: "passed",
      stageIndex: 2,
      gateRuns: [
        {
          stage: "verify",
          round: 1,
          state: "passed",
          attempts: [
            {
              gate: 1,
              action: "test",
              runId: "first",
              retry: false,
              status: "failed",
              log: "first failure",
            },
            { gate: 1, action: "test", runId: "second", retry: true, status: "succeeded" },
          ],
        },
      ],
    });
    const root = await mount(<Timeline run={passed} workspaceId="w1" now={600_000} />);
    expect(root.textContent).toContain("First attempt · failed");
    expect(root.textContent).toContain("Automatic retry · succeeded · Intermittent failure");
    expect(root.querySelector("details:not([open]) pre")?.textContent).toBe("first failure");
  });

  it("shows a Gates row with no escape codes when the run failed at a gates stage", async () => {
    const failed = run({
      state: "failed",
      stageIndex: 2,
      message: "\u001b[31mFAIL\u001b[0m src/a.test.ts\n\u001b[1;32mok\u001b[0m",
      turns: [TASK, REVIEW1],
    });
    const root = await mount(<Timeline run={failed} workspaceId="w1" now={600_000} />);
    const gates = rows(root)[2];
    expect(gates?.textContent).toContain("Gates: check, test");
    const log = root.querySelector("pre");
    expect(log?.textContent).toContain("FAIL src/a.test.ts");
    expect(log?.textContent).not.toContain("\u001b");
  });

  it("shows the worker's tests with proofs, the route, and the chat link in an open row", async () => {
    const worker = turn({
      id: "t-w",
      stageIndex: 0,
      stage: "implement",
      kind: "task",
      role: "worker",
      agentId: "a-w",
      createdAt: 0,
      reportedAt: 1000,
      report: {
        turn: "t-w",
        summary: "Done",
        tests: [{ name: "adds", proof: "proofs/adds.txt" }],
      },
      routing: { route: "local", model: "strata/qwen", reasons: ["bounded", "free quota"] },
    });
    const root = await mount(<Timeline run={run({ turns: [worker] })} workspaceId="w1" now={0} />);
    // The tests and the route sit in closed groups.
    for (const group of root.querySelectorAll('button[data-state="closed"]')) {
      await act(async () => (group as HTMLElement).click());
    }
    const text = root.textContent ?? "";
    expect(text).toContain("adds");
    expect(text).toContain("proofs/adds.txt");
    expect(text).toContain("Route: local → strata/qwen. bounded. free quota");
    expect(root.querySelector("a")?.getAttribute("href")).toBe("#/workspaces/w1/chats/a-w");
  });

  it("says how long a turn without a report has been running, from now", async () => {
    const running = turn({ id: "t-run", createdAt: 100_000 });
    const root = await mount(
      <Timeline run={run({ turns: [running] })} workspaceId="w1" now={100_000 + 3 * MIN} />,
    );
    expect(rows(root)[0]?.textContent).toContain("running 3 min");
    expect(root.textContent).toContain("Waiting for the report.");
  });

  it("shows an open stage question in place of the report wait, linked to the asked chat's workspace", async () => {
    const asking = turn({
      id: "t-ask",
      createdAt: 100_000,
      question: {
        id: "q1",
        question: "Which color?",
        askedAgentId: "chat",
        askedWorkspaceId: "run-w",
        askedTitle: "Plan chat",
      },
    });
    const root = await mount(
      <Timeline run={run({ turns: [asking] })} workspaceId="w1" now={100_000 + MIN} />,
    );
    expect(root.textContent).toContain("Waiting for an answer from Plan chat.");
    expect(root.textContent).toContain("Which color?");
    expect(root.textContent).not.toContain("Waiting for the report.");
    const link = [...root.querySelectorAll("a")].find((a) => a.textContent === "Plan chat");
    expect(link?.getAttribute("href")).toBe("#/workspaces/run-w/chats/chat");
  });

  it("shows the turn's model on a running turn with no route", async () => {
    const running = turn({ id: "t-run", createdAt: 100_000, model: "strata/qwen" });
    const root = await mount(
      <Timeline run={run({ turns: [running] })} workspaceId="w1" now={100_000 + 3 * MIN} />,
    );
    expect(rows(root)[0]?.textContent).toContain("strata/qwen");
  });

  it("does not call a turn of a stopped run running", async () => {
    const left = turn({ id: "t-left", createdAt: 100_000 });
    const root = await mount(
      <Timeline
        run={run({ state: "stopped", turns: [left] })}
        workspaceId="w1"
        now={100_000 + 3 * MIN}
      />,
    );
    expect(rows(root)[0]?.textContent).not.toContain("running");
  });
});

describe("StepBar", () => {
  const labels = (root: HTMLElement) =>
    [...root.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));

  it("shows done, running, and not started stages of a running run", async () => {
    const root = await mount(<StepBar run={run({ stageIndex: 1 })} onStep={() => {}} />);
    expect(labels(root)).toEqual(["implement: done", "review: running", "verify: not started"]);
  });

  it("shows the stage a failed run stopped at as failed", async () => {
    const root = await mount(
      <StepBar run={run({ state: "failed", stageIndex: 1 })} onStep={() => {}} />,
    );
    expect(labels(root)).toEqual(["implement: done", "review: failed", "verify: not started"]);
  });

  it("keeps an approved review green when a parallel gate fails", async () => {
    const failed = run({
      state: "failed",
      stages: [
        { name: "implement", role: "worker" },
        { name: "review", role: "reviewer" },
        { name: "verify", gates: ["test"], with_previous: true },
      ],
      turns: [TASK, { ...REVIEW2, round: 1 }],
      gateRuns: [{ stage: "verify", state: "failed", round: 1 }],
    });
    const root = await mount(<StepBar run={failed} onStep={() => {}} />);
    expect(labels(root)).toEqual(["implement: done", "review: done", "verify: failed"]);
  });

  it("counts review rounds and fixes, and reports the clicked stage", async () => {
    const clicked: number[] = [];
    const root = await mount(
      <StepBar
        run={run({ turns: [TASK, REVIEW1, FIX, REVIEW2] })}
        onStep={(index) => clicked.push(index)}
      />,
    );
    expect(root.textContent).toContain("implement · 1 fix");
    expect(root.textContent).toContain("review · 2 rounds");
    await act(async () => (root.querySelectorAll("button")[1] as HTMLElement).click());
    expect(clicked).toEqual([1]);
  });

  const GROUPED = [
    { name: "implement", role: "worker" as const },
    { name: "review", role: "reviewer" as const, rounds: 2 },
    { name: "adversarial", role: "reviewer" as const, with_previous: true },
    { name: "verify", gates: ["check", "test"] },
  ];
  const ADVERSARIAL = turn({
    id: "t-adv",
    stageIndex: 2,
    stage: "adversarial",
    agentId: "a-adv",
    createdAt: 100_000,
    reportedAt: 200_000,
    report: { turn: "t-adv", summary: "Fine", verdict: "approve" },
  });
  const OPEN_REVIEW = turn({ id: "t-open", createdAt: 100_000 });

  it("shows a running group as one box with each member's own state", async () => {
    const root = await mount(
      <StepBar
        run={run({ stages: GROUPED, turns: [TASK, OPEN_REVIEW, ADVERSARIAL] })}
        onStep={() => {}}
      />,
    );
    expect(labels(root)).toEqual([
      "implement: done",
      "review: running",
      "adversarial: done",
      "verify: not started",
    ]);
    const groups = root.querySelectorAll('[role="group"]');
    expect(groups).toHaveLength(1);
    expect(groups[0]?.getAttribute("aria-label")).toBe("parallel: review, adversarial");
    expect(labels(groups[0] as HTMLElement)).toEqual(["review: running", "adversarial: done"]);
  });

  it("reports the clicked member of a group", async () => {
    const clicked: number[] = [];
    const root = await mount(
      <StepBar
        run={run({ stages: GROUPED, turns: [TASK, OPEN_REVIEW, ADVERSARIAL] })}
        onStep={(index) => clicked.push(index)}
      />,
    );
    const member = root.querySelector('[aria-label="adversarial: done"]') as HTMLElement;
    await act(async () => member.click());
    expect(clicked).toEqual([2]);
  });

  // A fix turn carries the review stage's index, but its work is the worker's.
  const { report: _fixReport, reportedAt: _fixAt, ...FIXING } = FIX;

  it("shows the worker running and the review waiting while a fix runs", async () => {
    const root = await mount(
      <StepBar run={run({ turns: [TASK, REVIEW1, FIXING] })} onStep={() => {}} />,
    );
    expect(labels(root)).toEqual([
      "implement: running",
      "review: waiting for the fix",
      "verify: not started",
    ]);
    expect(root.textContent).toContain("implement · fixing");
    expect(root.textContent).not.toContain("1 fix");
  });

  it("numbers the second running fix and counts only reported fixes", async () => {
    const stages = [
      { name: "implement", role: "worker" as const },
      { name: "review", role: "reviewer" as const, rounds: 3 },
      { name: "verify", gates: ["check", "test"] },
    ];
    const revise2 = turn({
      ...REVIEW2,
      report: { turn: "t-r2", summary: "Still off", verdict: "revise" },
    });
    const fixing2 = turn({ ...FIXING, id: "t-fix2", round: 2, createdAt: 600_000 });
    const root = await mount(
      <StepBar
        run={run({ stages, turns: [TASK, REVIEW1, FIX, revise2, fixing2] })}
        onStep={() => {}}
      />,
    );
    expect(labels(root)[0]).toBe("implement: running");
    expect(root.textContent).toContain("implement · fix 2");
    expect(root.textContent).not.toContain("fixes");
  });

  it("shows the worker done with its fix once the next review round runs", async () => {
    const { report: _report, reportedAt: _at, ...open2 } = REVIEW2;
    const root = await mount(
      <StepBar run={run({ turns: [TASK, REVIEW1, FIX, open2] })} onStep={() => {}} />,
    );
    expect(labels(root)).toEqual(["implement: done", "review: running", "verify: not started"]);
    expect(root.textContent).toContain("implement · 1 fix");
  });

  it("keeps the blocked look of a run blocked during a fix", async () => {
    const root = await mount(
      <StepBar
        run={run({ blocked: "agent crashed", turns: [TASK, REVIEW1, FIXING] })}
        onStep={() => {}}
      />,
    );
    expect(labels(root)).toEqual(["implement: done", "review: blocked", "verify: not started"]);
    expect(root.textContent).not.toContain("1 fix");
  });

  it("shows every member of a group waiting while the fix for them runs", async () => {
    const reviewed = turn({ ...REVIEW1, id: "t-rev" });
    const fixing = turn({ ...FIXING, fixFor: ["review", "adversarial"] });
    const root = await mount(
      <StepBar
        run={run({ stages: GROUPED, turns: [TASK, reviewed, ADVERSARIAL, fixing] })}
        onStep={() => {}}
      />,
    );
    expect(labels(root)).toEqual([
      "implement: running",
      "review: waiting for the fix",
      "adversarial: waiting for the fix",
      "verify: not started",
    ]);
  });

  it("shows the worker polishing and the reviewers waiting while a polish runs", async () => {
    const polishing = turn({ ...FIXING, id: "t-polish", kind: "polish", fixFor: ["review"] });
    const root = await mount(
      <StepBar
        run={run({ stages: GROUPED, turns: [TASK, REVIEW2, ADVERSARIAL, polishing] })}
        onStep={() => {}}
      />,
    );
    expect(labels(root)).toEqual([
      "implement: running",
      "review: waiting for the fix",
      "adversarial: waiting for the fix",
      "verify: not started",
    ]);
    expect(root.textContent).toContain("implement · polishing");
  });

  it.each([
    [
      "the current stage of a paused run as paused, not running",
      { stageIndex: 1, paused: true as const },
      ["implement: done", "review: paused", "verify: not started"],
    ],
    [
      "the worker of a paused run as paused during a fix",
      { turns: [TASK, REVIEW1, FIXING], paused: true as const },
      ["implement: paused", "review: waiting for the fix", "verify: not started"],
    ],
    [
      "a blocked paused run as blocked",
      { stageIndex: 1, paused: true as const, blocked: "no report" },
      ["implement: done", "review: blocked", "verify: not started"],
    ],
  ])("shows %s", async (_what, fields, expected) => {
    const root = await mount(<StepBar run={run(fields)} onStep={() => {}} />);
    expect(labels(root)).toEqual(expected);
  });

  it("renders one button per stage and no group box for a pipeline without groups", async () => {
    const root = await mount(<StepBar run={run({ stageIndex: 1 })} onStep={() => {}} />);
    expect(root.querySelectorAll("button")).toHaveLength(3);
    expect(root.querySelector('[role="group"]')).toBeNull();
  });
});

describe("Timeline of a parallel group", () => {
  it("names every stage a fix answers", async () => {
    const fix = turn({ ...FIX, fixFor: ["review", "adversarial"] });
    const root = await mount(
      <Timeline run={run({ turns: [TASK, fix] })} workspaceId="w1" now={600_000} />,
    );
    expect(rows(root)[1]?.textContent).toContain("Fix for review, adversarial round 1");
  });

  it("shows a polish row with each response in number order", async () => {
    const polish = turn({
      ...FIX,
      id: "t-polish",
      kind: "polish",
      fixFor: ["review", "adversarial"],
      report: {
        turn: "t-polish",
        summary: "Polished",
        responses: [
          { finding: 2, status: "fixed" },
          { finding: 1, status: "declined", reason: "The name is clear" },
        ],
      },
    });
    const root = await mount(
      <Timeline run={run({ turns: [TASK, polish] })} workspaceId="w1" now={600_000} />,
    );
    expect(rows(root)[1]?.textContent).toContain("Polish for review, adversarial round 1");
    const lines = [...root.querySelectorAll("li li")].map((line) => line.textContent);
    expect(lines).toEqual(["1. Declined: The name is clear", "2. Fixed"]);
  });

  it("shows the Gates row of a gate member while its group runs", async () => {
    const stages = [
      { name: "implement", role: "worker" as const },
      { name: "review", role: "reviewer" as const },
      { name: "gates", with_previous: true, gates: ["check", "test"] },
    ];
    const root = await mount(
      <Timeline
        run={run({
          stages,
          stageIndex: 1,
          turns: [TASK, turn({ id: "t-open", createdAt: 100_000 })],
        })}
        workspaceId="w1"
        now={600_000}
      />,
    );
    expect(rows(root).map((row) => row.textContent)).toContainEqual(
      expect.stringContaining("Gates: check, test"),
    );
  });
});
