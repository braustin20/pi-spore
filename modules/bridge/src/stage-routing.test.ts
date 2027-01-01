import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PipelineRun } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DONE,
  getRun,
  modelOf,
  scratch,
  scriptEnv,
  setUp,
  start,
  startRun,
  tearDown,
  userPipeline,
  withReview,
  workspace,
} from "./pipelines-testing.js";
import { json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

const codex = { runtime: "codex", model: "codex/gpt-5.4", thinking: "high" };
const agy = { runtime: "antigravity", model: "antigravity/gemini-helium", thinking: "low" };
const pi = { model: "fake/mid", thinking: "medium" };
const pipeline = `${withReview('model = "fake/strong"').replace('tier = "route"', 'tier = "route"\nruntimes = ["antigravity", "codex", "pi"]')}
[[stage]]
name="gates"
gates=["check","test"]
fail_first="artifact"`;

it("uses the classified rung in configured order after full and missing native candidates", async () => {
  const classifier = vi.fn(async () => ({
    stopReason: "stop",
    answers: Object.fromEntries(
      Object.entries({
        bounded: "bounded",
        explicit: "explicit",
        visual: "nonvisual",
        straightforward: "straightforward",
        foundational: "routine",
        design: "given",
      }).map(([key, choice]) => [key, { type: "choice", probabilities: { [choice]: 1 } }]),
    ),
  }));
  const server = await start({
    classifier,
    env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Checked", verdict: "approve" }] }),
  });
  const { workspaceId } = await workspace(server, "ordered");
  const home = server.paths.root;
  userPipeline(home, "p", pipeline);
  const ladders = [
    { plan: "first", rungs: [codex, pi, pi] },
    { plan: "second", rungs: [agy, pi, pi] },
    { plan: "last", rungs: [pi, codex, codex] },
  ];
  writeFileSync(join(home, "settings.json"), JSON.stringify({ router: { ladders } }));
  mkdirSync(join(home, "usage"), { recursive: true });
  const seenAt = server.services.now();
  writeFileSync(
    join(home, "usage/codex.json"),
    JSON.stringify({
      plan: "codex",
      source: "test",
      seenAt,
      windows: { "5h": { seenAt, utilization: 1, resetsAt: seenAt + 60000 } },
    }),
  );
  const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
  expect(run.stages[0]).toMatchObject(pi);
  await until(async () => !!(await getRun(server, run.id)).turns[0]?.report);
  const turn = (await getRun(server, run.id)).turns[0];
  expect(modelOf(turn?.agentId as string)).toBe(pi.model);
  expect(turn?.routing).toMatchObject({ runtime: "pi", thinking: "medium", rung: 1, plan: "last" });
  expect(turn?.routing?.reasons.join(" ")).toMatch(
    /codex plan is full.*Install the official agy.*usage unknown/,
  );
  expect(classifier).toHaveBeenCalledTimes(1);
});

it("reports reset and CLI skips, rejects bad pins and never starts an unapproved fallback", async () => {
  const server = await start({ env: scriptEnv({}) });
  const { workspaceId, folder } = await workspace(server, "unavailable");
  const home = server.paths.root;
  const save = (entry: object) =>
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        router: {
          stageRoles: { worker: entry },
          ladders: [
            { plan: "primary", rungs: Array(3).fill(codex) },
            { plan: "paid", rungs: Array(3).fill(pi) },
          ],
        },
      }),
    );
  save(agy);
  const native = pipeline.replace('"antigravity", "codex", "pi"', '"codex"');
  userPipeline(home, "p", native);
  const seenAt = server.services.now();
  mkdirSync(join(home, "usage"), { recursive: true });
  const attempt = async () => JSON.stringify(await json(await startRun(server, workspaceId), 422));
  for (const resetsAt of [seenAt + 1000, seenAt - 1]) {
    writeFileSync(
      join(home, "usage/codex.json"),
      JSON.stringify({
        plan: "codex",
        source: "test",
        seenAt,
        windows: { "5h": { seenAt, utilization: 1, resetsAt } },
      }),
    );
    expect(await attempt()).toContain(
      resetsAt > seenAt ? new Date(resetsAt).toISOString() : "Install standalone codex-cli",
    );
  }
  userPipeline(home, "p", native.replace('tier = "route"', ""));
  expect(await attempt()).toContain("runtime not allowed");
  save({ ...agy, thinking: "high" });
  expect(await attempt()).toContain("low thinking");
  expect(existsSync(join(scratch, "record.jsonl"))).toBe(false);
  userPipeline(home, "p", pipeline.replace('tier = "route"', ""));
  save({ ...pi, model: "codex/gpt-5.4" });
  expect(await attempt()).toContain("Pinned pi codex/gpt-5.4");
  save({ ...pi, thinking: "xhigh" });
  expect(await attempt()).toContain("xhigh");
  userPipeline(join(folder, ".pi-spore"), "p", pipeline);
  expect(await attempt()).toContain("conflicts");
  expect(readFileSync(join(scratch, "record.jsonl"), "utf8")).not.toContain(
    '"PI_SPORE_CHAT_KIND":"stage"',
  );
});
