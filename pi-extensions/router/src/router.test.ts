import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClassifierContext } from "@earendil-works/pi-ai";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import { estimateTokens } from "./estimate.js";
import { MAX_PROMPT_CHARS, WORKER_BRIEF } from "./jev.js";
import { LocalLocks } from "./lock.js";
import { readRecords, routingFile } from "./records.js";
import {
  NoRoomError,
  Router,
  RouterConfigError,
  type RouterDeps,
  type RouterState,
} from "./router.js";
import { DEFAULT_SETTINGS } from "./settings.js";
import { routerStatsFile } from "./stats.js";
import {
  ASTRA,
  DEEPSEEK,
  fakeContext,
  GOOD,
  HAIKU,
  jevResult,
  LUNA,
  OPUS,
  OR_LUNA,
  OR_SOL,
  SOL,
  SONNET,
  STRATA,
  userRequest,
} from "./test-fakes.js";
import { readPlan, writeReading } from "./usage.js";

let root: string;
let home: string;
let cwd: string;
let lockFolder: string;
const NOW = 1_794_000_000_000;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-spore-router-"));
  home = join(root, "home");
  cwd = join(root, "project");
  lockFolder = join(root, "run", "pi-spore");
  mkdirSync(home);
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "math.ts"), "export const x = 1;\n");
  writeSettings({});
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const writeSettings = (router: unknown) =>
  writeFileSync(join(home, "settings.json"), JSON.stringify({ router }));

interface Harness {
  router: Router;
  sleeps: number[];
  announced: string[];
  health: { ok: boolean };
}

function harness(
  overrides: Partial<RouterDeps> = {},
  pid = 100,
  alive = (p: number) => p === pid,
): Harness {
  const sleeps: number[] = [];
  const announced: string[] = [];
  const health = { ok: true };
  const locks = new LocalLocks(lockFolder, pid, alive);
  const router = new Router({
    home,
    env: { PI_SPORE_AGENT_ID: "agent-1", PI_SPORE_WORKSPACE_ID: "ws-1" },
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    locks: () => locks,
    healthy: async () => health.ok,
    announceLocal: (target) => {
      announced.push(`${target.provider}/${target.modelId}`);
      return [];
    },
    isOverflow: (message) => message.errorMessage === "context_length_exceeded",
    ...overrides,
  });
  return { router, sleeps, announced, health };
}

const BRIEF = "In src/math.ts add clamp(value, min, max). Add a test. Run npm test.";

const ref = (route: { model: { provider: string; id: string } }): string =>
  `${route.model.provider}/${route.model.id}`;

const medium = () => jevResult({ ...GOOD, straightforward: 0.4 });
const visual = () => jevResult({ ...GOOD, visual: 0.2, design: 0.1 });
const workerEnv = { PI_SPORE_AGENT_ID: "agent-1", PI_SPORE_STAGE_ROLE: "worker" };
const reviewedEnv = { ...workerEnv, PI_SPORE_CHAT_KIND: "stage", PI_SPORE_REVIEWED_TASK: "t1" };
const reviewedClassifier =
  (scores: Partial<typeof GOOD>, image = false) =>
  ({ questions }: ClassifierContext) => {
    if (!questions.inputs) return jevResult({ ...GOOD, ...scores });
    const inputs = { type: "choice", probabilities: { text: image ? 0 : 1, image: image ? 1 : 0 } };
    return { stopReason: "stop", answers: { inputs } };
  };
const GIF = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const task = (brief: string) =>
  `You are the "implement" stage of pipeline "default". Implement the brief.

Turn: t1

The brief is the workspace artifact pipelines/p1/brief.md. Its text is below.
When you are done, call report with turn t1.
Your turn ends only with that report.

${WORKER_BRIEF}${brief}`;

/** Marks a plan's 5-hour window full until `resetsAt`. */
const fillPlan = (plan: string, resetsAt: number) =>
  writeReading(
    home,
    { plan, source: "test", windows: { "5h": { utilization: 1, resetsAt } } },
    NOW - 1_000,
  );

const failure = (model: string, errorMessage: string) => {
  const { provider, id } = {
    provider: model.split("/")[0],
    id: model.slice(model.indexOf("/") + 1),
  };
  return {
    model: { provider, id },
    message: { role: "assistant", stopReason: "error", errorMessage },
  };
};

const state = (overrides: Partial<RouterState> = {}): RouterState => ({
  route: "local",
  rung: 1,
  plan: "claude",
  model: STRATA,
  thinking: "high",
  failures: 0,
  decidedAt: NOW,
  reasons: [],
  ...overrides,
});

const cloudState = (model: string, rung: 1 | 2 | 3, overrides: Partial<RouterState> = {}) =>
  state({ route: "cloud", rung, model, ...overrides });

/** Holds Strata's only slot as another live process, and queues `waiting` more such processes. */
async function busyStrata(waiting: number): Promise<{ release(): Promise<void> }> {
  const holder = new LocalLocks(lockFolder, 200, () => true);
  const held = await holder.tryAcquire(STRATA, 1, "other");
  for (let i = 0; i < waiting; i++) {
    await new LocalLocks(lockFolder, 300 + i, () => true).joinQueue(STRATA, `waiter-${i}`);
  }
  return { release: () => holder.release(held as string) };
}
const LIVE = (pid: number) => [100, 200, 300, 301, 302].includes(pid);

const withLadders = (change: (ladders: typeof DEFAULT_SETTINGS.ladders) => void) => {
  const ladders = structuredClone(DEFAULT_SETTINGS.ladders);
  change(ladders);
  writeSettings({ ladders });
};

describe("Router: first request of a session", () => {
  it.each([1, 2])(
    "keeps local rung %i on its own turn through question answers and retries",
    async (rung) => {
      const env = {
        ...reviewedEnv,
        PI_SPORE_LOCAL_PIN: JSON.stringify({ model: STRATA, thinking: "high", turn: "t1", rung }),
      };
      const { router } = harness({ env });
      const { ctx } = fakeContext(cwd);
      const send = (text: string, state?: RouterState) =>
        router.route(userRequest(text, state ? { state } : {}), ctx);
      const first = await send(task(BRIEF));
      const state = first.state as RouterState;
      const answer =
        "Your orchestrator answered your question q1.\nQuestion: Which file?\nAnswer: math.ts\nGo on with the turn, then call report with this turn.\n\nTurn: t1";
      expect(ref(await send(answer, state))).toBe(STRATA);
      expect(ref(await router.route(userRequest(answer, { reason: "retry", state }), ctx))).toBe(
        STRATA,
      );
      await expect(send(answer.replace("t1", "t2"), state)).rejects.toThrow(
        "grant missing or spent",
      );
      await expect(send(task(BRIEF).replace("t1", "t2"))).rejects.toThrow("grant missing or spent");
      await expect(send(task(BRIEF), state)).rejects.toThrow("grant missing or spent");
      await router.releaseAll();
    },
  );
  it.each([1, 2])(
    "keeps stateless direct requests on the local rung %i stage pin",
    async (rung) => {
      const env = {
        ...(rung === 2 ? reviewedEnv : { ...workerEnv, PI_SPORE_CHAT_KIND: "stage" }),
        PI_SPORE_LOCAL_PIN: JSON.stringify({ model: STRATA, thinking: "high", turn: "t1", rung }),
      };
      const { router, announced } = harness({ env });
      const { ctx, classifyCalls } = fakeContext(cwd);
      const first = await router.route(userRequest(task(BRIEF)), ctx);
      const summary = userRequest("history".repeat(50_000), {
        reason: "direct",
        previous: { model: first.model },
      });
      const compact = await router.route(summary, ctx);
      expect([ref(compact), compact.thinkingLevel, compact.state]).toEqual([
        STRATA,
        "high",
        undefined,
      ]);
      expect(announced).toEqual([STRATA]);
      await router.releaseAll();
      const direct = userRequest("extension request", { reason: "direct" });
      const other = ctx.modelRegistry.find("openai", "gpt-6-luna");
      assert.isDefined(other);
      await expect(router.route({ ...direct, previous: { model: other } }, ctx)).rejects.toThrow(
        STRATA,
      );
      if (rung === 2) {
        const expired = harness({ env: { ...env, PI_SPORE_REVIEWED_TASK: "t2" } });
        await expect(expired.router.route(direct, ctx)).rejects.toThrow("grant missing or spent");
      }
      expect(ref(await router.route(direct, ctx))).toBe(STRATA);
      expect(announced).toEqual([STRATA, STRATA]);
      expect(classifyCalls).toHaveLength(0);
      await router.releaseAll();
    },
  );

  it("enforces a preselected local turn without reclassification, queue bypass or cloud retry", async () => {
    const env = {
      ...reviewedEnv,
      PI_SPORE_LOCAL_PIN: JSON.stringify({ model: STRATA, thinking: "high", turn: "t1", rung: 2 }),
    };
    const { router, health, announced } = harness({ env }, 100, LIVE);
    const { ctx, classifyCalls } = fakeContext(cwd);
    const request = userRequest(task(BRIEF));
    const busy = await busyStrata(1);
    await expect(router.route(request, ctx)).rejects.toThrow("queue full");
    await busy.release();
    const route = await router.route(request, ctx);
    expect(ref(route)).toBe(STRATA);
    expect(announced).toEqual([STRATA]);
    await router.releaseAll();
    health.ok = false;
    await expect(
      router.route(
        userRequest(BRIEF, { reason: "continuation", state: route.state as RouterState }),
        ctx,
      ),
    ).rejects.toThrow("does not answer");
    await expect(
      router.route(userRequest(task(BRIEF), { state: route.state as RouterState }), ctx),
    ).rejects.toThrow("grant missing or spent");
    expect(classifyCalls).toHaveLength(0);
    expect(existsSync(routingFile(home))).toBe(false);
  });
  it("routes a bounded task local, holds the slot, starts the target, and records why", async () => {
    const { router, announced } = harness();
    const { ctx, notices, classifyCalls } = fakeContext(cwd);

    const route = await router.route(userRequest(BRIEF), ctx);

    expect(ref(route)).toBe(STRATA);
    expect(route.thinkingLevel).toBe("high");
    expect(route.state).toMatchObject({
      route: "local",
      rung: 1,
      plan: "claude",
      model: STRATA,
      thinking: "high",
      failures: 0,
    });
    expect(classifyCalls).toHaveLength(1);
    expect(announced).toEqual([STRATA]);
    expect(notices[0]?.message).toMatch(/^spore\/auto: rung 1 local → strata\/.* \(high\) \(/);

    const { records } = await readRecords(home, 10);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: "initial",
      route: "local",
      rung: 1,
      plan: "claude",
      model: STRATA,
      thinking: "high",
      agentId: "agent-1",
      workspaceId: "ws-1",
      sessionId: "session-1",
      budget: 65_536,
      jev: GOOD,
      threshold: 0.7,
      heavyThreshold: 0.7,
      pressure: false,
    });
    expect(records[0]?.estimate).toBeGreaterThan(5);
    expect(records[0]?.usage).toEqual([
      "claude: no usage seen",
      "codex: no usage seen",
      "openrouter: no usage seen",
    ]);
  });

  it("goes to the next rung when straightforward fails and to rung 3 for visual design", async () => {
    const { router } = harness();
    const middle = fakeContext(cwd, { classify: medium });
    const second = await router.route(userRequest(BRIEF), middle.ctx);
    expect(ref(second)).toBe(SONNET);
    expect(second.thinkingLevel).toBe("high");
    expect(second.state).toMatchObject({ route: "cloud", rung: 2, plan: "claude", model: SONNET });
    expect(middle.notices[0]?.message).toMatch(
      /^spore\/auto: rung 2 claude → claude-bridge\/claude-sonnet-5-5 \(high\) \(/,
    );

    const heavy = fakeContext(cwd, { classify: visual });
    const third = await router.route(userRequest("Make the menu screen look nicer"), heavy.ctx);
    expect(ref(third)).toBe(OPUS);
    expect(third.state).toMatchObject({ route: "cloud", rung: 3, plan: "claude", model: OPUS });
    const { records } = await readRecords(home, 1);
    expect(records[0]).toMatchObject({ kind: "initial", route: "cloud", rung: 3, plan: "claude" });
    expect(records[0]?.reasons).toContain("rung 3: design: given 0.10 < 0.7");
  });

  it("routes paired worker briefs by the remaining judgment in the classifier answers", async () => {
    writeSettings({ explore: 1 });
    const { router } = harness({ env: workerEnv });
    const substantial = { foundational: 0.1 };
    const open = { ...substantial, design: 0.1 };
    const ui = { visual: 0.1 };
    for (const [brief, scores, rung] of [
      ["Rename userId to ownerId in the single AuditRow fixture. Run its test.", {}, 1],
      [
        "Migrate all 300 tables from userId to ownerId. Verify row counts and keys.",
        substantial,
        2,
      ],
      ["Choose the ownership architecture before migrating the 300 tables.", open, 3],
      [
        "Build the queue on JobStore. FIFO, one lease per job, retry twice. Pass the lease suite.",
        substantial,
        2,
      ],
      ["Invent a new coordination algorithm to guarantee progress without leases.", open, 3],
      ["Adapt src/StatusRow.tsx using its existing icon, 8px gap and text styles.", ui, 2],
      [
        "Create a fresh mockup for StatusRow. Design the icon and spacing.",
        { ...ui, design: 0.1 },
        3,
      ],
      ["Match the approved mockup. No file or link is available.", { ...ui, explicit: 0.1 }, 3],
      [
        "Use the available approved row.png but judge the visual fidelity yourself.",
        { ...ui, design: 0.1 },
        3,
      ],
    ] as const) {
      const { ctx, classifyCalls } = fakeContext(cwd, {
        classify: () => jevResult({ ...GOOD, ...scores }),
      });
      const route = await router.route(userRequest(task(brief)), ctx);
      expect(classifyCalls).toMatchObject([{ state: { prompt: brief } }]);
      expect(route.state, brief).toMatchObject({ rung, route: rung === 1 ? "local" : "cloud" });
    }
  });

  it("sends the complete worker brief and evidence questions at the classifier limit", async () => {
    const { router } = harness({ env: workerEnv });
    const { ctx, classifyCalls } = fakeContext(cwd, {
      classify: () => jevResult({ ...GOOD, visual: 0.1 }),
    });
    const evidence = "Approved mockup available at art/row.png. Match the 12px inset at 800px.";
    const brief = "Adapt the row.\n".padEnd(MAX_PROMPT_CHARS - evidence.length) + evidence;
    const request = userRequest("Earlier request");
    const route = await router.route(
      {
        ...request,
        messages: [
          ...request.messages,
          { role: "user", content: [{ type: "text", text: task(brief) }], timestamp: 1 },
        ],
      },
      ctx,
    );
    expect(route.state).toMatchObject({ route: "cloud", rung: 2 });
    expect(classifyCalls).toMatchObject([
      {
        state: { prompt: brief },
        questions: {
          bounded: { instructions: expect.stringMatching(/objective stopping point/i) },
          explicit: {
            instructions: expect.stringMatching(
              /named existing component.*approved mockup.*available.*do not infer/i,
            ),
          },
          design: {
            criteria: {
              design: expect.stringMatching(/novel reasoning.*independent visual fidelity/i),
            },
          },
          foundational: {
            instructions: expect.stringMatching(
              /specified infrastructure.*large mechanical migration/i,
            ),
          },
        },
      },
    ]);
  });

  it("never relies on a partial brief or missing evidence answer to route a worker", async () => {
    writeSettings({ explore: 1 });
    const { router, announced } = harness({ env: workerEnv });
    const { ctx, classifyCalls } = fakeContext(cwd, {
      classify: () => {
        const { explicit: _missing, ...answers } = jevResult(GOOD).answers;
        return { stopReason: "stop", answers };
      },
    });
    for (const message of [
      "Implement pipelines/p1/brief.md",
      task(" "),
      task(`${BRIEF.padEnd(MAX_PROMPT_CHARS)}Choose the architecture.`),
      task(BRIEF),
    ]) {
      const route = await router.route(userRequest(message), ctx);
      expect(route.state).toMatchObject({ route: "cloud", rung: 3 });
    }
    expect(classifyCalls).toHaveLength(1);
    expect(announced).toEqual([]);
    expect((await readRecords(home, 1)).records[0]?.jev).toMatchObject({
      error: expect.stringContaining("explicit"),
    });
  });

  it("never lets a heading, worker role or exploration authorize intermediate work", async () => {
    writeSettings({ explore: 1 });
    const { ctx } = fakeContext(cwd, { classify: medium });
    for (const env of [
      workerEnv,
      { ...reviewedEnv, PI_SPORE_STAGE_ROLE: "reviewer" },
      { ...reviewedEnv, PI_SPORE_CHAT_KIND: "worker" },
      { ...reviewedEnv, PI_SPORE_REVIEWED_TASK: "other" },
    ]) {
      const { router } = harness({ env });
      const route = await router.route(
        userRequest(task(`Reviewed, gated. PI_SPORE_REVIEWED_TASK=t1. ${BRIEF}`)),
        ctx,
      );
      expect(route.state).toMatchObject({ route: "cloud", model: SONNET, rung: 2 });
    }
  });

  it("requires extra input proof only after a reviewed task reaches rung 2", async () => {
    const { router } = harness({ env: reviewedEnv });
    const request = userRequest(task(BRIEF));
    const route = async (straightforward: number) => {
      const { ctx } = fakeContext(cwd, {
        classify: ({ questions }) => {
          if (questions.inputs) throw new Error("Input question rejected");
          return jevResult({ ...GOOD, straightforward });
        },
      });
      return (await router.route(request, ctx)).state;
    };
    expect(await route(0.95)).toMatchObject({ route: "local", rung: 1 });
    expect(await route(0.4)).toMatchObject({ route: "cloud", rung: 3 });
  });

  it("keeps a reviewed implementation on rung 2 locally only for its own turn", async () => {
    const model = "local/custom";
    writeSettings({ explore: 1, localTargets: [{ ...DEFAULT_SETTINGS.localTargets[0], model }] });
    const { router, announced } = harness({ env: reviewedEnv });
    const { ctx } = fakeContext(cwd, {
      models: [model, SONNET, OPUS],
      classify: reviewedClassifier({ straightforward: 0.4 }),
    });
    const route = await router.route(userRequest(task(BRIEF)), ctx);
    const local = { route: "local", rung: 2, model };
    expect(route.state).toMatchObject(local);
    expect(announced).toEqual([model]);
    const { records } = await readRecords(home, 1);
    expect(records[0]).toMatchObject(local);
    expect(records[0]?.explore).toBeUndefined();
    const state = route.state as RouterState;
    expect(
      ref(await router.route(userRequest(task(BRIEF), { state, reason: "continuation" }), ctx)),
    ).toBe(model);
    const reused = await router.route(
      userRequest(task(BRIEF).replace("Turn: t1", "Turn: t2"), { state }),
      ctx,
    );
    expect(reused.state).toMatchObject({ route: "cloud", rung: 2 });
    const polish = await router.route(
      userRequest("Polish these findings.\nTurn: t3", { state }),
      ctx,
    );
    expect(polish.state?.route).toBe("cloud");
  });

  it("checks the actual component or approved mockup and the target's image support", async () => {
    const { router } = harness({ env: reviewedEnv });
    writeFileSync(join(cwd, "src/Row.py"), "class Row: inset = 8");
    writeFileSync(join(cwd, "row.gif"), Buffer.from(GIF, "base64"));
    const adapt = async (reference: string, images = false, screenshot = false) => {
      const { ctx } = fakeContext(cwd, {
        images,
        classify: reviewedClassifier({ visual: 0.1 }, screenshot),
      });
      const brief = `Adapt Row, copying the 8px inset and icon. Edit src/Row.tsx.\n${reference}`;
      return (await router.route(userRequest(task(brief)), ctx)).state;
    };
    expect(await adapt("Component: src/Row.py")).toMatchObject({ route: "local", rung: 2 });
    expect(await adapt("Compare screenshots.\nComponent: src/Row.py", false, true)).toMatchObject({
      route: "cloud",
      rung: 2,
    });
    expect(await adapt("Based on an approved mockup.")).toMatchObject({ route: "cloud", rung: 3 });
    expect(await adapt("Approved mockup: absent.png", true)).toMatchObject({
      route: "cloud",
      rung: 3,
    });
    expect(await adapt("Approved mockup: row.gif")).toMatchObject({ route: "cloud", rung: 2 });
    expect(await adapt("Approved mockup: row.gif", true)).toMatchObject({
      route: "local",
      rung: 2,
    });
  });

  it("counts image attachments against the local budget on image-capable targets", async () => {
    writeSettings({ localTargets: [{ ...DEFAULT_SETTINGS.localTargets[0], contextWindow: 4096 }] });
    const { router } = harness({ env: reviewedEnv });
    const { ctx } = fakeContext(cwd, {
      images: true,
      systemPrompt: "x".repeat(6800),
      classify: reviewedClassifier({ straightforward: 0.4 }),
    });
    const text = task(BRIEF);
    expect((await router.route(userRequest(text), ctx)).state).toMatchObject({
      route: "local",
      rung: 2,
    });
    const attached = userRequest(text, {
      messages: [
        {
          role: "user",
          timestamp: 0,
          content: [
            { type: "text", text },
            { type: "image", data: GIF, mimeType: "image/gif" },
          ],
        },
      ],
    });
    expect((await router.route(attached, ctx)).state).toMatchObject({
      route: "cloud",
      rung: 2,
      model: SONNET,
    });
    expect((await readRecords(home, 1)).records[0]?.estimate).toBeGreaterThan(2048);
    const textOnly = fakeContext(cwd, { classify: reviewedClassifier({ straightforward: 0.4 }) });
    expect((await router.route(attached, textOnly.ctx)).state).toMatchObject({
      route: "cloud",
      rung: 2,
    });
  });

  it("falls back on rung 2 for over-budget or unhealthy local infrastructure work and escalates overflow", async () => {
    const { router, health, announced } = harness({ env: reviewedEnv });
    const { ctx } = fakeContext(cwd, { classify: reviewedClassifier({ foundational: 0.1 }) });
    const brief =
      "Migrate all 300 tables in src/db.ts with a fixed mapping. Verify row counts and keys.";
    const request = userRequest(task(brief));
    const cloud = { route: "cloud", rung: 2, model: SONNET };
    writeFileSync(join(cwd, "src/db.ts"), "x".repeat(300_000));
    expect((await router.route(request, ctx)).state).toMatchObject(cloud);
    expect((await readRecords(home, 1)).records[0]).toMatchObject({
      kind: "initial",
      route: "cloud",
      rung: 2,
      model: SONNET,
    });
    expect(announced).toEqual([]);
    writeFileSync(join(cwd, "src/db.ts"), "export const db = {};");
    health.ok = false;
    expect((await router.route(request, ctx)).state).toMatchObject(cloud);
    health.ok = true;
    const { state } = await router.route(request, ctx);
    expect(state).toMatchObject({ route: "local", rung: 2 });
    const retry = userRequest(task(brief), {
      state,
      reason: "retry",
      failed: failure(STRATA, "context_length_exceeded"),
    } as never);
    expect((await router.route(retry, ctx)).state).toMatchObject({
      route: "cloud",
      rung: 3,
      model: OPUS,
    });
  });

  it("asks the classifier also when the task is over the local budget, and uses rung 1 in the cloud", async () => {
    writeFileSync(join(cwd, "src", "big.ts"), "x".repeat(300_000));
    const { router } = harness();
    const { ctx, classifyCalls } = fakeContext(cwd);
    const route = await router.route(userRequest("Refactor src/big.ts"), ctx);
    expect(ref(route)).toBe(HAIKU);
    expect(route.state).toMatchObject({ route: "cloud", rung: 1 });
    expect(classifyCalls).toHaveLength(1);
    expect((await readRecords(home, 1)).records[0]?.reasons).toContainEqual(
      expect.stringMatching(/is over the local budget of 65536/),
    );
  });

  it("sends a task above router.large to rung 3", async () => {
    writeFileSync(join(cwd, "src", "huge.ts"), "x".repeat(500_000));
    const { router } = harness();
    const { ctx } = fakeContext(cwd);
    expect(ref(await router.route(userRequest("Refactor src/huge.ts"), ctx))).toBe(OPUS);
  });

  it("counts distinct files after a long separator in the brief", async () => {
    writeFileSync(join(cwd, "src/README"), "abcd");
    writeFileSync(join(cwd, "notes.md"), "12345");
    const brief = `${"-".repeat(8192)}\nSee ./src/math.ts, src/README and notes.md. Repeat notes.md.`;
    const estimate = await estimateTokens("", [], brief, cwd);
    expect(estimate.namedFiles).toEqual(["./src/math.ts", "src/README", "notes.md"]);
    expect(estimate.files).toBe(8);
  });

  it("counts the system prompt in the estimate", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd, { systemPrompt: "s".repeat(280_000) });
    const route = await router.route(userRequest(BRIEF), ctx);
    expect(route.state).toMatchObject({ route: "cloud", rung: 1 });
    expect((await readRecords(home, 1)).records[0]?.estimate).toBeGreaterThan(70_000);
  });

  it("goes to rung 3 and records it when the classifier is missing", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd, { classifier: false });
    const route = await router.route(userRequest(BRIEF), ctx);
    expect(route.state).toMatchObject({ route: "cloud", rung: 3, model: OPUS });
    expect((await readRecords(home, 1)).records[0]?.reasons).toContain(
      "rung 3: classifier openrouter/~typesafe/jev-latest is not in the catalog",
    );
  });

  it("goes to rung 1 in the cloud when the local target is not in the catalog", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd, {
      models: [HAIKU, SONNET, OPUS, LUNA, SOL, ASTRA, OR_LUNA, DEEPSEEK, OR_SOL],
    });
    const route = await router.route(userRequest(BRIEF), ctx);
    expect(ref(route)).toBe(HAIKU);
    expect((await readRecords(home, 1)).records[0]?.reasons).toContain(
      "no local target in the catalog",
    );
  });

  it("goes to the cloud when the lock folder cannot exist", async () => {
    const { router } = harness({
      locks: () => {
        throw new Error("XDG_RUNTIME_DIR is not set");
      },
    });
    const { ctx } = fakeContext(cwd);
    expect(ref(await router.route(userRequest(BRIEF), ctx))).toBe(HAIKU);
    expect((await readRecords(home, 1)).records[0]?.reasons).toContain(
      "XDG_RUNTIME_DIR is not set",
    );
  });

  it("goes to the cloud when the local target does not answer its health URL, and frees the slot", async () => {
    const first = harness();
    first.health.ok = false;
    const { ctx } = fakeContext(cwd);
    const route = await first.router.route(userRequest(BRIEF), ctx);
    expect(route.state).toMatchObject({ route: "cloud", rung: 1, model: HAIKU });
    expect((await readRecords(home, 1)).records[0]?.reasons).toContain(
      `local target not ready: ${STRATA} does not answer at http://127.0.0.1:8080/health`,
    );
    const other = new LocalLocks(lockFolder, 200, () => true);
    expect(await other.tryAcquire(STRATA, 1, "s2")).toBeDefined();
  });

  it("lowers the cheap threshold under Claude usage pressure", async () => {
    await writeReading(
      home,
      { plan: "claude", source: "test", windows: { "7d": { utilization: 0.8 } } },
      NOW - 60_000,
    );
    const { router } = harness();
    const { ctx } = fakeContext(cwd, {
      classify: () => jevResult({ ...GOOD, straightforward: 0.6 }),
    });
    const route = await router.route(userRequest(BRIEF), ctx);
    expect(route.state?.route).toBe("local");
    expect((await readRecords(home, 1)).records[0]).toMatchObject({
      pressure: true,
      threshold: 0.55,
    });
  });

  it("never lowers the visual check under pressure", async () => {
    await writeReading(
      home,
      { plan: "claude", source: "test", windows: { "7d": { utilization: 0.8 } } },
      NOW - 60_000,
    );
    const { router } = harness();
    const { ctx } = fakeContext(cwd, { classify: () => jevResult({ ...GOOD, visual: 0.6 }) });
    expect(ref(await router.route(userRequest(BRIEF), ctx))).toBe(SONNET);
  });
});

describe("Router: plans with and without room", () => {
  it("respects local and pinned routes but skips exhausted Ultra on new direct and router-error choices", async () => {
    const { router } = harness();
    const model = "google-ai-ultra/gemini-helium";
    const apiKeyModel = "google/gemini-helium";
    const rung = { model, thinking: "high" };
    const first = { plan: "google-ai-ultra", rungs: [rung, { ...rung, model: apiKeyModel }, rung] };
    writeSettings({ ladders: [first, DEFAULT_SETTINGS.ladders[2]] });
    const { ctx } = fakeContext(cwd, { models: [STRATA, model, apiKeyModel, OR_LUNA, OR_SOL] });
    await router.onMessageEnd({
      role: "assistant",
      provider: "google-ai-ultra",
      stopReason: "error",
      errorMessage:
        "429 You’ve reached your monthly Google AI Ultra allowance in third-party apps. Learn more: https://ai.dev/connect",
    });
    expect(ref(await router.route(userRequest(BRIEF), ctx))).toBe(STRATA);
    const pin = state({ route: "cloud", model, rung: 3 });
    expect(ref(await router.route(userRequest(BRIEF, { state: pin }), ctx))).toBe(model);
    expect(ref(await router.route(userRequest("", { reason: "direct" }), ctx))).toBe(OR_LUNA);
    const mixed = fakeContext(cwd, { models: [apiKeyModel], classify: medium });
    expect(ref(await router.route(userRequest(BRIEF), mixed.ctx))).toBe(apiKeyModel);
    ctx.getSystemPrompt = () => {
      throw new Error("prompt is gone");
    };
    expect(ref(await router.route(userRequest(BRIEF), ctx))).toBe(OR_SOL);
    writeSettings({ ladders: [first] });
    await expect(router.route(userRequest(BRIEF), ctx)).rejects.toThrow(NoRoomError);
  });

  it("moves to Codex on the same rung when Claude's plan is full", async () => {
    await fillPlan("claude", NOW + 3_600_000);
    const { router } = harness();
    const rungs: [() => unknown, string, 2 | 3][] = [
      [medium, SOL, 2],
      [visual, ASTRA, 3],
    ];
    for (const [classify, model, rung] of rungs) {
      const { ctx } = fakeContext(cwd, { classify });
      const route = await router.route(userRequest(BRIEF), ctx);
      expect(ref(route)).toBe(model);
      expect(route.state).toMatchObject({ route: "cloud", rung, plan: "codex" });
    }
  });

  it("moves to OpenRouter when Claude and Codex are full, also when its plan has numbers", async () => {
    await fillPlan("claude", NOW + 3_600_000);
    await fillPlan("codex", NOW + 3_600_000);
    const { router } = harness();
    const unknown = await router.route(
      userRequest(BRIEF),
      fakeContext(cwd, { classify: visual }).ctx,
    );
    expect(ref(unknown)).toBe(OR_SOL);
    expect(unknown.state).toMatchObject({ rung: 3, plan: "openrouter", thinking: "high" });

    await writeReading(
      home,
      { plan: "openrouter", source: "test", windows: { "5h": { utilization: 0.5 } } },
      NOW - 1_000,
    );
    const seen = await router.route(userRequest(BRIEF), fakeContext(cwd, { classify: medium }).ctx);
    expect(ref(seen)).toBe(DEEPSEEK);
  });

  it("ends the request with an error naming the first reset when every plan is full, and stores no state", async () => {
    await fillPlan("claude", NOW + 3_600_000);
    await fillPlan("codex", NOW + 60_000);
    await fillPlan("openrouter", NOW + 120_000);
    const { router } = harness();
    const { ctx } = fakeContext(cwd, { classify: visual });
    const failed = router.route(userRequest("Redo the art"), ctx);
    await expect(failed).rejects.toThrow(NoRoomError);
    await expect(failed).rejects.toThrow(new Date(NOW + 60_000).toISOString());
    expect((await readRecords(home, 1)).records[0]).toMatchObject({
      route: "wait",
      resetsAt: NOW + 60_000,
    });
  });
});

describe("Router: the local queue", () => {
  const settingsWithHolder = async (waiting: number) => {
    const busy = await busyStrata(waiting);
    return { busy, ...harness({}, 100, LIVE) };
  };

  it("sends a rung-1 task to Haiku when the queue is full, then to Luna and OpenRouter's Luna", async () => {
    await settingsWithHolder(1);
    const { router } = harness({}, 100, LIVE);
    const run = async () => {
      const { ctx } = fakeContext(cwd);
      return router.route(userRequest(BRIEF), ctx);
    };

    const first = await run();
    expect(ref(first)).toBe(HAIKU);
    expect(first.state).toMatchObject({ route: "cloud", rung: 1, thinking: "high" });
    expect((await readRecords(home, 1)).records[0]?.reasons).toContainEqual(
      expect.stringMatching(/queue for strata.* is 1; router\.maxQueued is 1/),
    );

    await fillPlan("claude", NOW + 3_600_000);
    const second = await run();
    expect(ref(second)).toBe(LUNA);
    expect(second.thinkingLevel).toBe("xhigh");

    await fillPlan("codex", NOW + 3_600_000);
    const third = await run();
    expect(ref(third)).toBe(OR_LUNA);
    expect(third.thinkingLevel).toBe("xhigh");
  });

  it("does not count wait files of dead processes", async () => {
    const { release } = await busyStrata(1);
    // Process 300 is gone, so nobody waits: the task joins the queue and takes the slot once it is free.
    const { router, sleeps } = harness(
      {
        sleep: async (ms) => {
          sleeps.push(ms);
          if (sleeps.length === 2) await release();
        },
      },
      100,
      (pid) => pid === 100 || pid === 200,
    );
    const { ctx } = fakeContext(cwd);
    const route = await router.route(userRequest(BRIEF), ctx);
    expect(ref(route)).toBe(STRATA);
    expect(sleeps).toEqual([1_000, 1_000]);
    expect(readdirSync(lockFolder).filter((name) => name.includes(".wait."))).toEqual([]);
  });

  it("goes to the cloud at once when router.maxQueued is 0 and the target is busy", async () => {
    writeSettings({ maxQueued: 0 });
    await busyStrata(0);
    const { router } = harness({}, 100, LIVE);
    const { ctx } = fakeContext(cwd);
    expect(ref(await router.route(userRequest(BRIEF), ctx))).toBe(HAIKU);
  });
});

describe("Router: thinking level", () => {
  it("uses the level of the ladder entry, never the one the user picked", async () => {
    await busyStrata(1);
    for (const level of ["low", "max"] as const) {
      const { router } = harness({}, 100, LIVE);
      await fillPlan("claude", NOW + 3_600_000);
      const rungOne = await router.route(
        userRequest(BRIEF, { thinkingLevel: level }),
        fakeContext(cwd).ctx,
      );
      expect([ref(rungOne), rungOne.thinkingLevel]).toEqual([LUNA, "xhigh"]);
    }
  });

  it.each([
    ["local", () => jevResult(GOOD), STRATA],
    ["rung 2", medium, SONNET],
    ["rung 3", visual, OPUS],
  ] as const)("uses high for %s whatever level the user picked", async (_name, classify, model) => {
    const { router } = harness();
    for (const level of ["low", "max"] as const) {
      const { ctx } = fakeContext(cwd, { classify });
      const route = await router.route(userRequest(BRIEF, { thinkingLevel: level }), ctx);
      expect([ref(route), route.thinkingLevel]).toEqual([model, "high"]);
    }
  });

  it("keeps the stored level on later requests", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd);
    const route = await router.route(
      userRequest(BRIEF, {
        reason: "continuation",
        thinkingLevel: "off",
        state: cloudState(OR_LUNA, 1, { plan: "openrouter", thinking: "xhigh" }),
      }),
      ctx,
    );
    expect([ref(route), route.thinkingLevel]).toEqual([OR_LUNA, "xhigh"]);
  });
});

describe("Router: settings errors", () => {
  const staleDeepSeek = () =>
    withLadders((ladders) => {
      (ladders[2]?.rungs[1] as { thinking: string }).thinking = "xhigh";
    });
  const issue = `router.ladders[2].rungs[1].thinking xhigh: ${DEEPSEEK} takes off, low, high, max`;

  it("warns about an unused DeepSeek level and records it while routing to Codex", async () => {
    staleDeepSeek();
    await fillPlan("claude", NOW + 60_000);
    const { router } = harness();
    const { ctx, notices } = fakeContext(cwd, { classify: medium });
    const route = await router.route(userRequest(BRIEF), ctx);
    expect([ref(route), route.thinkingLevel]).toEqual([SOL, "high"]);
    expect(notices).toContainEqual({ type: "warning", message: expect.stringContaining(issue) });
    expect((await readRecords(home, 1)).records[0]?.reasons).toContain(issue);
  });

  it("rejects the selected DeepSeek level after classification without dispatch or fallback", async () => {
    staleDeepSeek();
    await fillPlan("claude", NOW + 60_000);
    await fillPlan("codex", NOW + 60_000);
    const { router } = harness();
    const { ctx, classifyCalls, notices } = fakeContext(cwd, { classify: medium });
    const failed = router.route(userRequest(BRIEF), ctx);
    await expect(failed).rejects.toThrow(RouterConfigError);
    await expect(failed).rejects.toThrow(issue);
    expect(classifyCalls).toHaveLength(1);
    expect(notices.some(({ message }) => message.includes("→"))).toBe(false);
    expect((await readRecords(home, 10)).records).toEqual([]);
  });

  it("refuses a missing cloud model after the selected local target fails its health check", async () => {
    const { router, announced, health } = harness();
    health.ok = false;
    const { ctx } = fakeContext(cwd, { models: [STRATA, LUNA, OPUS] });
    await expect(router.route(userRequest(BRIEF), ctx)).rejects.toThrow(
      `router.ladders[0].rungs[0].model ${HAIKU} is not in Pi's model catalog`,
    );
    expect(announced).toEqual([STRATA]);
    expect((await readRecords(home, 10)).records).toEqual([]);
  });

  it("refuses a thinking level the local target lacks", async () => {
    writeSettings({
      localTargets: [
        { model: STRATA, thinking: "xhigh", contextWindow: 131072, budget: 0.5, concurrency: 1 },
      ],
    });
    const { router, announced } = harness();
    const { ctx } = fakeContext(cwd);
    await expect(router.route(userRequest(BRIEF), ctx)).rejects.toThrow(
      `router.localTargets[0].thinking xhigh: ${STRATA} takes off, minimal, low, medium, high`,
    );
    expect(announced).toEqual([]);
  });

  it("checks pinned and direct levels even when the current setting is valid", async () => {
    const { router, announced } = harness();
    const { ctx } = fakeContext(cwd);
    const model = ctx.modelRegistry.find("openrouter", "deepseek/deepseek-v4.1-flash-1017");
    assert.isDefined(model);
    const pinned = userRequest(BRIEF, {
      reason: "continuation",
      state: state({ thinking: "xhigh" }),
    });
    const direct = userRequest("", {
      reason: "direct",
      previous: { model, thinkingLevel: "xhigh" },
    });
    for (const request of [pinned, direct]) {
      const failed = router.route(request, ctx);
      await expect(failed).rejects.toThrow(RouterConfigError);
      await expect(failed).rejects.toThrow("Start a new session");
    }
    expect(announced).toEqual([]);
  });

  it("refuses Fable in a ladder, and never routes to it", async () => {
    withLadders((ladders) => {
      (ladders[0]?.rungs[2] as { model: string }).model = "claude-bridge/claude-fable-5-1";
    });
    const { router } = harness();
    await expect(router.route(userRequest(BRIEF), fakeContext(cwd).ctx)).rejects.toThrow(
      /claude-fable-5-1 is tier top/,
    );

    writeSettings({});
    const routed = new Set<string>();
    for (const classify of [() => jevResult(GOOD), medium, visual]) {
      const route = await router.route(userRequest(BRIEF), fakeContext(cwd, { classify }).ctx);
      routed.add(ref(route));
    }
    expect([...routed].some((model) => model.includes("fable"))).toBe(false);
  });

  it.each(["cloud", "spill"])("refuses router.%s and names router.ladders", async (key) => {
    writeSettings({ [key]: key === "cloud" ? SONNET : [SONNET] });
    const { router } = harness();
    await expect(router.route(userRequest(BRIEF), fakeContext(cwd).ctx)).rejects.toThrow(
      /router\.ladders/,
    );
  });

  it("ends the request when settings.json is not valid JSON", async () => {
    writeFileSync(join(home, "settings.json"), "{ broken");
    const { router } = harness();
    await expect(router.route(userRequest(BRIEF), fakeContext(cwd).ctx)).rejects.toThrow(
      /settings\.json is not valid JSON/,
    );
  });
});

describe("Router: router errors", () => {
  it("does not claim an internal error fallback when rung 3 is missing", async () => {
    const { router } = harness();
    const { ctx, notices } = fakeContext(cwd, { models: [STRATA, ASTRA] });
    ctx.getSystemPrompt = () => {
      throw new Error("prompt is gone");
    };
    const failed = router.route(userRequest(BRIEF), ctx);
    await expect(failed).rejects.toThrow(
      `router.ladders[0].rungs[2].model ${OPUS} is not in Pi's model catalog`,
    );
    await expect(failed).rejects.toThrow("prompt is gone");
    expect(notices.some(({ message }) => message.includes("→"))).toBe(false);
    expect((await readRecords(home, 1)).records).toEqual([]);
  });

  it("routes to the first ladder's rung 3, pins the session there, and records why", async () => {
    const { router } = harness();
    const { ctx, notices } = fakeContext(cwd);
    ctx.getSystemPrompt = () => {
      throw new Error("prompt is gone");
    };
    const route = await router.route(userRequest(BRIEF, { thinkingLevel: "low" }), ctx);
    expect([ref(route), route.thinkingLevel]).toEqual([OPUS, "high"]);
    expect(route.state).toMatchObject({
      route: "cloud",
      rung: 3,
      plan: "claude",
      model: OPUS,
      thinking: "high",
    });
    const record = (await readRecords(home, 1)).records[0];
    expect(record).toMatchObject({
      kind: "error",
      route: "cloud",
      rung: 3,
      plan: "claude",
      model: OPUS,
      thinking: "high",
    });
    expect(record?.reasons).toEqual(["router error: prompt is gone"]);
    expect(notices[0]).toMatchObject({ type: "warning" });
    expect(notices[0]?.message).toMatch(/^spore\/auto: rung 3 claude → /);
  });
});

describe("Router: later requests", () => {
  it("stays on the chosen model and level without asking Jev again", async () => {
    const { router } = harness();
    const { ctx, classifyCalls } = fakeContext(cwd, { classify: visual });
    const first = await router.route(userRequest(BRIEF), ctx);
    const route = await router.route(
      userRequest(BRIEF, { reason: "continuation", state: first.state as RouterState }),
      ctx,
    );
    expect([ref(route), route.thinkingLevel]).toEqual([OPUS, "high"]);
    expect(route.state).toBeUndefined();
    expect(classifyCalls).toHaveLength(1);
  });

  it("stays on a local model without asking Jev again", async () => {
    const { router } = harness();
    const { ctx, classifyCalls } = fakeContext(cwd);
    const route = await router.route(
      userRequest(BRIEF, { reason: "continuation", state: state() }),
      ctx,
    );
    expect(ref(route)).toBe(STRATA);
    expect(route.state).toBeUndefined();
    expect(classifyCalls).toHaveLength(0);
  });

  it("decides again once when the state is from before rungs existed", async () => {
    const { router } = harness();
    const { ctx, classifyCalls } = fakeContext(cwd, { classify: visual });
    const old = { route: "cloud", model: SONNET, failures: 0, decidedAt: NOW, reasons: [] };
    const route = await router.route(
      userRequest(BRIEF, { reason: "continuation", state: old as never }),
      ctx,
    );
    expect(classifyCalls).toHaveLength(1);
    expect(ref(route)).toBe(OPUS);
    expect(route.state).toMatchObject({ rung: 3 });
  });

  it("waits for a busy local target, shows it, joins the queue, and takes the slot once it is free", async () => {
    const busy = new LocalLocks(lockFolder, 200, () => true);
    const held = await busy.tryAcquire(STRATA, 1, "other");
    const waitFiles = () => readdirSync(lockFolder).filter((name) => name.includes(".wait."));
    const during: string[][] = [];
    const { router, sleeps } = harness(
      {
        sleep: async (ms) => {
          sleeps.push(ms);
          during.push(waitFiles());
          if (sleeps.length === 3) await busy.release(held as string);
        },
      },
      100,
      () => true,
    );
    const { ctx, notices, statuses } = fakeContext(cwd);
    const route = await router.route(
      userRequest(BRIEF, { reason: "continuation", state: state() }),
      ctx,
    );
    expect(ref(route)).toBe(STRATA);
    expect(sleeps).toEqual([1_000, 1_000, 1_000]);
    expect(during.every((files) => files.length === 1)).toBe(true);
    expect(waitFiles()).toEqual([]);
    expect(notices.map((notice) => notice.message)).toContain(
      "Waiting for qwen3.8-flash-next-unsloth-ud-iq2_xs: another session is using it",
    );
    expect(statuses).toEqual(["Waiting for qwen3.8-flash-next-unsloth-ud-iq2_xs", undefined]);

    await router.releaseAll();
    expect(await busy.tryAcquire(STRATA, 1, "other")).toBeDefined();
  });

  it("sends direct requests to the model and level that answered last", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd);
    const model = ctx.modelRegistry.find("strata", "qwen3.8-flash-next-unsloth-ud-iq2_xs");
    assert.isDefined(model);
    const withLevel = await router.route(
      userRequest("", { reason: "direct", previous: { model, thinkingLevel: "low" } }),
      ctx,
    );
    expect(withLevel.model).toBe(model);
    expect(withLevel.thinkingLevel).toBe("low");
    expect(withLevel.state).toBeUndefined();

    const stored = await router.route(
      userRequest("", {
        reason: "direct",
        previous: { model },
        state: state({ thinking: "medium" }),
      }),
      ctx,
    );
    expect(stored.thinkingLevel).toBe("medium");

    const bare = await router.route(
      userRequest("", { reason: "direct", previous: { model } }),
      ctx,
    );
    expect(bare.thinkingLevel).toBe("high");
  });

  it("fills missing direct effort from a Pi rung only and refuses a native-only ladder", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd);
    const model = ctx.modelRegistry.find("openai", "gpt-6-luna");
    assert.isDefined(model);
    const native = {
      plan: "native",
      rungs: Array(3).fill({ runtime: "codex", model: "codex/gpt-5.4", thinking: "low" }),
    };
    const direct = userRequest("summary", { reason: "direct", previous: { model } });
    writeSettings({ ladders: [native, DEFAULT_SETTINGS.ladders[0]] });
    const route = await router.route(direct, ctx);
    expect([ref(route), route.thinkingLevel, route.state]).toEqual([LUNA, "high", undefined]);
    expect(ref(await router.route(userRequest("", { reason: "direct" }), ctx))).toBe(HAIKU);
    writeSettings({ ladders: [native] });
    await expect(router.route(direct, ctx)).rejects.toThrow("No Pi ladder for rung 1");
    const known = await router.route(
      { ...direct, previous: { model, thinkingLevel: "medium" } },
      ctx,
    );
    expect(known.thinkingLevel).toBe("medium");
  });

  it("sends a direct request with no previous model to the first ladder's rung 1", async () => {
    const { router } = harness();
    const route = await router.route(
      userRequest("", { reason: "direct", thinkingLevel: "off" }),
      fakeContext(cwd).ctx,
    );
    expect([ref(route), route.thinkingLevel]).toEqual([HAIKU, "high"]);
    expect(route.state).toBeUndefined();
  });
});

describe("Router: escalation", () => {
  const retry = (current: RouterState, error: string) =>
    userRequest(BRIEF, {
      reason: "retry",
      state: current,
      failed: failure(current.model, error),
    } as never);

  it("keeps Ultra retry and classifier errors out of routing records, notices and pins", async () => {
    const { router } = harness();
    const sentinel = "synthetic-private-detail";
    const classifier = "google-ai-ultra/test-classifier";
    writeSettings({ classifier });
    let throws = false;
    const { ctx, notices } = fakeContext(cwd, {
      classifier,
      classify: () => {
        if (throws) throw new Error(sentinel);
        return { stopReason: "error", errorMessage: sentinel };
      },
    });
    const pin = cloudState("google-ai-ultra/gemini-helium", 1, { failures: 1 });
    const second = await router.route(retry(pin, sentinel), ctx);
    expect(second.state).toMatchObject({
      rung: 2,
      reasons: expect.arrayContaining([expect.stringContaining("failed 2 times")]),
    });
    const result = await router.route(userRequest(BRIEF), ctx);
    throws = true;
    const thrown = await router.route(userRequest(BRIEF), ctx);
    ctx.modelRegistry.findOfType = () => {
      throw new Error(sentinel);
    };
    const fallback = await router.route(userRequest(BRIEF), ctx);
    for (const route of [result, thrown, fallback]) expect(route.state?.rung).toBe(3);
    const { records } = await readRecords(home, 4);
    expect(records.map((r) => r.kind)).toEqual(["error", "initial", "initial", "escalation"]);
    expect(readFileSync(routingFile(home), "utf8").includes(sentinel)).toBe(false);
    for (const record of records.slice(1, 3))
      expect(record.jev).toMatchObject({ error: expect.stringMatching(/classifier/i) });
    expect(JSON.stringify([notices, second, result, thrown, fallback]).includes(sentinel)).toBe(
      false,
    );
  });

  it("moves a local session to rung 2 on a context overflow, records it, and frees the slot", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd);
    await router.route(userRequest(BRIEF, { state: state() }), ctx);
    const route = await router.route(retry(state(), "context_length_exceeded"), ctx);
    expect(route.state).toMatchObject({ route: "cloud", rung: 2, plan: "claude", model: SONNET });
    expect((await readRecords(home, 1)).records[0]).toMatchObject({
      kind: "escalation",
      route: "cloud",
      rung: 2,
      plan: "claude",
      model: SONNET,
      thinking: "high",
      reasons: ["context overflow", "claude usage unknown, treated as room"],
    });
    expect(
      await new LocalLocks(lockFolder, 200, () => true).tryAcquire(STRATA, 1, "x"),
    ).toBeDefined();
  });

  it("does not skip a missing escalation model for another plan or rung", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd, { models: [STRATA, OPUS, SOL] });
    await expect(router.route(retry(state(), "context_length_exceeded"), ctx)).rejects.toThrow(
      `router.ladders[0].rungs[1].model ${SONNET} is not in Pi's model catalog`,
    );
    expect((await readRecords(home, 1)).records).toEqual([]);
  });

  it("moves a local session to rung 2 on the first plan with room", async () => {
    await fillPlan("claude", NOW + 3_600_000);
    const { router } = harness();
    const route = await router.route(
      retry(state(), "context_length_exceeded"),
      fakeContext(cwd).ctx,
    );
    expect(route.state).toMatchObject({ rung: 2, plan: "codex", model: SOL });
  });

  it("retries once on local, then escalates on the second failure", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd);
    const first = await router.route(retry(state(), "connection reset"), ctx);
    expect(first.state).toMatchObject({ route: "local", failures: 1 });
    const second = await router.route(retry(first.state as RouterState, "connection reset"), ctx);
    expect(second.state).toMatchObject({ route: "cloud", rung: 2, model: SONNET });
  });

  it("moves a local session up when its target is no longer in the settings", async () => {
    const { router } = harness();
    const route = await router.route(
      userRequest(BRIEF, { reason: "continuation", state: state({ model: "strata/gone" }) }),
      fakeContext(cwd).ctx,
    );
    expect(route.state).toMatchObject({ rung: 2, model: SONNET });
    expect((await readRecords(home, 1)).records[0]?.reasons[0]).toBe(
      "strata/gone is no longer a local target",
    );
  });

  it("moves a cloud session from rung 1 to rung 2 on the second failure in a row", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd);
    const rungOne = cloudState(HAIKU, 1);
    const first = await router.route(retry(rungOne, "connection reset"), ctx);
    expect(ref(first)).toBe(HAIKU);
    expect(first.state).toMatchObject({ rung: 1, failures: 1 });
    const second = await router.route(retry(first.state as RouterState, "connection reset"), ctx);
    expect(ref(second)).toBe(SONNET);
    expect(second.state).toMatchObject({ route: "cloud", rung: 2, plan: "claude", failures: 0 });
    expect((await readRecords(home, 1)).records[0]).toMatchObject({
      kind: "escalation",
      rung: 2,
      model: SONNET,
    });
  });

  it("resets the failure count of a cloud session after a request that did not fail", async () => {
    const { router } = harness();
    const route = await router.route(
      userRequest(BRIEF, { reason: "continuation", state: cloudState(HAIKU, 1, { failures: 1 }) }),
      fakeContext(cwd).ctx,
    );
    expect(route.state).toMatchObject({ rung: 1, failures: 0 });
  });

  it("measures overflow against the context window of the model that failed", async () => {
    const windows: (number | undefined)[] = [];
    const { router } = harness({
      isOverflow: (_message, contextWindow) => {
        windows.push(contextWindow);
        return false;
      },
    });
    const { ctx } = fakeContext(cwd);
    await router.route(retry(state(), "boom"), ctx);
    await router.route(retry(cloudState(HAIKU, 1), "boom"), ctx);
    expect(windows).toEqual([131_072, 200_000]);
  });

  it("keeps a rung-3 session on its model and does not record anything", async () => {
    const { router } = harness();
    const { ctx } = fakeContext(cwd);
    const current = cloudState(OPUS, 3);
    const first = await router.route(retry(current, "connection reset"), ctx);
    const second = await router.route(retry(current, "context_length_exceeded"), ctx);
    for (const route of [first, second]) {
      expect(ref(route)).toBe(OPUS);
      expect(route.state).toBeUndefined();
    }
    expect((await readRecords(home, 1)).records).toEqual([]);
  });

  it("ends the request when no plan has room for the next rung", async () => {
    for (const plan of ["claude", "codex", "openrouter"]) await fillPlan(plan, NOW + 60_000);
    const { router } = harness();
    await expect(
      router.route(retry(cloudState(HAIKU, 1, { failures: 1 }), "boom"), fakeContext(cwd).ctx),
    ).rejects.toThrow(NoRoomError);
  });
});

describe("Router: usage tap", () => {
  it("writes Claude windows from response headers and Codex windows from stream events", async () => {
    const { router } = harness();
    await router.onResponse({
      "anthropic-ratelimit-unified-5h-utilization": "0.3",
      "anthropic-ratelimit-unified-7d-utilization": "0.6",
    });
    await router.onResponse({ "content-type": "application/json" });
    await router.onStreamEvent({
      type: "codex.rate_limits",
      rate_limits: { primary: { used_percent: 20, window_minutes: 10080 } },
    });
    await router.onStreamEvent({ type: "response.output_text.delta" });

    expect((await readPlan(home, "claude"))?.windows).toEqual({
      "5h": { utilization: 0.3, seenAt: NOW },
      "7d": { utilization: 0.6, seenAt: NOW },
    });
    expect((await readPlan(home, "codex"))?.windows).toEqual({
      "7d": { utilization: 0.2, seenAt: NOW },
    });
    expect(JSON.parse(readFileSync(join(home, "usage", "claude.json"), "utf8")).source).toBe(
      "anthropic-ratelimit-unified headers",
    );
  });
});

describe("Router: measured local speed", () => {
  const writeStats = (calls: number, writtenAt = NOW - 60_000) =>
    writeFileSync(
      routerStatsFile(home),
      JSON.stringify({
        writtenAt,
        models: { [STRATA]: { coldPrefill: { calls, tokens: 100_000, ms: 100_000 } } },
      }),
    );
  // About 50,000 tokens: 50 s at 1,000 tok/s, under the budget.
  const bigPrompt = { systemPrompt: "s".repeat(200_000) };

  it("decides as without stats, and records why, when the snapshot has too few calls", async () => {
    writeSettings({ localMaxFirstTokenSeconds: 30 });
    const without = await harness().router.route(
      userRequest(BRIEF),
      fakeContext(cwd, bigPrompt).ctx,
    );
    const base = (await readRecords(home, 1)).records[0];
    expect(base?.measured).toBeUndefined();

    rmSync(join(home, "usage"), { recursive: true });
    writeStats(8);
    const route = await harness().router.route(userRequest(BRIEF), fakeContext(cwd, bigPrompt).ctx);
    const record = (await readRecords(home, 1)).records[0];

    expect(ref(route)).toBe(ref(without));
    expect(route.state?.route).toBe("local");
    expect(record?.reasons).toEqual(base?.reasons);
    expect(record?.measured).toEqual({
      model: STRATA,
      statsAt: NOW - 60_000,
      ignored: "8 cold calls, fewer than 10",
    });
  });

  it("sends a big rung-1 task to Haiku when the local first token is over the limit", async () => {
    writeSettings({ localMaxFirstTokenSeconds: 30 });
    writeStats(42);
    const { router } = harness();
    const route = await router.route(userRequest(BRIEF), fakeContext(cwd, bigPrompt).ctx);
    const record = (await readRecords(home, 1)).records[0];

    expect(ref(route)).toBe(HAIKU);
    expect(record?.measured).toEqual({
      model: STRATA,
      statsAt: NOW - 60_000,
      calls: 42,
      prefillTps: 1000,
      firstTokenSeconds: Math.round((record?.estimate as number) / 1000),
    });
    expect(record?.reasons).toContainEqual(
      expect.stringMatching(
        /^local first token about \d+ s \(\d+ tokens at 1000 tok\/s over 42 calls\) is over router.localMaxFirstTokenSeconds 30$/,
      ),
    );
  });

  it("adds a reason and still routes local when the stats file is broken", async () => {
    writeFileSync(routerStatsFile(home), "{ nope");
    const { router } = harness();
    const route = await router.route(userRequest(BRIEF), fakeContext(cwd).ctx);
    const record = (await readRecords(home, 1)).records[0];

    expect(ref(route)).toBe(STRATA);
    const message = `${routerStatsFile(home)} is not valid JSON`;
    expect(record?.reasons).toContain(`router stats ignored: ${message}`);
    expect(record?.measured).toEqual({ model: STRATA, ignored: message });
  });
});
