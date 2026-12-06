// @vitest-environment happy-dom
import type { PipelineRun, PipelineTurn } from "@pi-spore/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { openFindings, TestList } from "./turns.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const turn = (more: Partial<PipelineTurn>): PipelineTurn => ({
  id: "t1",
  runId: "r1",
  stageIndex: 0,
  stage: "review",
  round: 1,
  kind: "review",
  role: "reviewer",
  agentId: "a1",
  createdAt: 0,
  ...more,
});

const REVIEW = turn({
  report: {
    turn: "t1",
    summary: "Needs work",
    verdict: "revise",
    findings: [
      { severity: "minor", title: "Naming" },
      { severity: "blocking", title: "Crash on empty input", file: "src/a.ts", line: 12 },
    ],
    earlyStop: { stop: false, probability: 0.2 },
  },
});

describe("openFindings", () => {
  it("counts the latest reported review by severity", () => {
    const run = { turns: [REVIEW, turn({ id: "t2", kind: "fix", role: "worker" })] } as PipelineRun;
    expect(openFindings(run)).toEqual({ blocking: 1, important: 0, minor: 1 });
  });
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

// ADR 0206: only a bug fix's regression test needs a proof; any test may carry one.
describe("TestList", () => {
  it("shows a test with no proof, marks a regression test, and shows a proof only where there is one", async () => {
    const list = await mount(
      <TestList
        tests={[
          { name: "plain" },
          { name: "repro", regression: true, proof: "proofs/repro.md" },
          { name: "extra", proof: "proofs/extra.md" },
        ]}
      />,
    );

    const rows = [...list.querySelectorAll("li")].map((row) => row.textContent);
    expect(rows).toEqual([
      "plain",
      "repro regression proof proofs/repro.md",
      "extra proof proofs/extra.md",
    ]);
  });
});
