import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import {
  type AgentEvent,
  type AgentsModuleOptions,
  createAgentsModule,
} from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { createGithubPrModule, type GithubPrModuleOptions } from "@pi-spore/mod-github-pr/server";
import { kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import {
  createPipelinesModule,
  type Pipelines,
  PipelinesKey,
} from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { Exec, JobTimer, ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import type { PipelineRun } from "@pi-spore/shared";
import { bridgeModule } from "./server.js";
import { json, until } from "./testing.js";

const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));

const FAKE_GH = fileURLToPath(
  new URL("../../github-pr/test-fixtures/fake-gh.mjs", import.meta.url),
);

const GATE_ACTION = fileURLToPath(new URL("../test-fixtures/gate-action.mjs", import.meta.url));

export let scratch: string;

export let servers: { server: TestServer; agents: ReturnType<typeof createAgentsModule> }[];

export const setUp = () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-pipelines-")));
  servers = [];
};

export const tearDown = async () => {
  for (const { server, agents } of servers) {
    // A job could start an agent after stopAll; it would exit after the store closed.
    server.services.jobs.stop();
    await agents.manager().stopAll();
    server.close();
  }
  rmSync(scratch, { recursive: true, force: true });
};

/** The fake Pi's script (see fake-pi.mjs), and a file that records how each agent process was launched. */
export function scriptEnv(script: Record<string, unknown[]>, root = scratch) {
  const file = join(root, "script.json");
  writeFileSync(file, JSON.stringify(script));
  return { FAKE_PI_SCRIPT: file, FAKE_PI_RECORD: join(root, "record.jsonl") };
}

/** A server with every module a pipeline run needs, the fake Pi, and a real HTTP port for it to call. */
export async function start(
  options: {
    home?: string;
    firstId?: number;
    startAt?: number;
    timer?: JobTimer;
    withoutPr?: boolean;
    env?: Record<string, string>;
    extraModules?: readonly ServerModule[];
    exec?: Exec;
    taskPrRemote?: GithubPrModuleOptions["taskPrRemote"];
    receiveTaskPr?: GithubPrModuleOptions["receiveTaskPr"];
    roleDefaults?: AgentsModuleOptions["roleDefaults"];
    runtime?: AgentsModuleOptions["runtime"];
    reviewCommand?: AgentsModuleOptions["reviewCommand"];
    codexCommand?: AgentsModuleOptions["codexCommand"];
    classifier?: Parameters<typeof createPipelinesModule>[0];
  } = {},
) {
  const agents = createAgentsModule({
    ...(options.runtime && { runtime: options.runtime }),
    ...(options.reviewCommand && { reviewCommand: options.reviewCommand }),
    ...(options.codexCommand && { codexCommand: options.codexCommand }),
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: options.roleDefaults ?? (async () => ({})),
    baseEnv: {
      PATH: process.env.PATH,
      FAKE_PI_MODELS:
        "fake/fake-1,fake/weak,fake/strong,fake/mid,alpha/high,beta/high,gamma/high,claude-bridge/claude-opus-5-5,openai/gpt-6-astra,openrouter/openai/gpt-6.1-sol",
      ...options.env,
    },
    idleStopMs: 60_000,
    startTimeoutMs: 1_000,
  });
  const server = await createTestServer(
    [
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agents,
      actionsModule,
      attentionModule,
      kanbanModule,
      artifactsModule,
      ...(options.withoutPr
        ? []
        : [
            createGithubPrModule({
              gh: { command: process.execPath, args: [FAKE_GH, join(scratch, "gh.json")] },
              ...(options.taskPrRemote && { taskPrRemote: options.taskPrRemote }),
              ...(options.receiveTaskPr !== undefined && { receiveTaskPr: options.receiveTaskPr }),
            }),
          ]),
      createPipelinesModule(options.classifier ?? (async () => undefined)),
      runsModule,
      memoryModule,
      bridgeModule,
      ...(options.extraModules ?? []),
    ],
    {
      listen: true,
      ...(options.timer && { timer: options.timer }),
      ...(options.exec && { exec: options.exec }),
      ...(options.home ? { home: options.home } : {}),
      ...(options.firstId ? { firstId: options.firstId } : {}),
      ...(options.startAt ? { startAt: options.startAt } : {}),
    },
  );
  servers.push({ server, agents });
  return server;
}

/** A folder project with one in-place workspace and its worker chat, the chat that asks for pipeline runs. */
export async function workspace(
  server: TestServer,
  name: string,
  options: { git?: boolean; config?: string } = {},
) {
  const folder = join(scratch, name);
  mkdirSync(join(folder, ".pi-spore"), { recursive: true });
  writeFileSync(join(folder, ".pi-spore", "config.toml"), options.config ?? "");
  if (options.git) {
    writeFileSync(join(folder, "a.txt"), "one\n");
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["add", "."],
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base"],
      ["checkout", "-q", "-b", "feature"],
    ]) {
      execFileSync("git", args, { cwd: folder });
    }
  }
  const { project } = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: folder }),
    201,
  );
  const { workspace } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId: project.id,
      name,
      isolation: "in-place",
    }),
    201,
  );
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
    201,
  );
  return { projectId: project.id, workspaceId: workspace.id, agentId: agent.id, folder };
}

/** The agent's messages as seen live. */
export const said = (server: TestServer, agentId: string) =>
  (server.events.eventsOf(`agent:${agentId}`) as AgentEvent[]).flatMap((event) => {
    const pi =
      event.type === "pi"
        ? (event.event as { type: string; message?: { role: string; content: unknown } })
        : undefined;
    if (pi?.type !== "message_end" || !pi.message) return [];
    const { role, content } = pi.message;
    return [
      `${role}: ${typeof content === "string" ? content : (content as { text?: string }[]).map((block) => block.text).join("")}`,
    ];
  });

/** A user pipeline file in the server's home. */
export function userPipeline(home: string, id: string, text: string): string {
  mkdirSync(join(home, "pipelines"), { recursive: true });
  const path = join(home, "pipelines", `${id}.toml`);
  writeFileSync(path, text);
  return path;
}

export const IMPLEMENT = `id = "p"

[[stage]]
name = "implement"
role = "worker"
tier = "route"
`;

/** A review stage after the implement stage; `lines` are more keys of the stage. */
export const withReview = (...lines: string[]) =>
  `${IMPLEMENT}\n[[stage]]\nname = "review"\nrole = "reviewer"\n${lines.join("\n")}\n`;

export const startRun = (server: TestServer, workspaceId: string, pipeline = "p") =>
  server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
    pipeline,
    brief: "Build the thing",
  });

/** A bug-fix run: only its regression tests need fail-first proofs. */
export const startBugFix = (server: TestServer, workspaceId: string, pipeline = "p") =>
  server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
    pipeline,
    brief: "Build the thing",
    bugFix: true,
  });

export const getRun = async (server: TestServer, id: string) =>
  (await json<{ run: PipelineRun }>(await server.request("GET", `/api/pipelines/runs/${id}`))).run;

/** Starts a run and waits until its worker stage agent has answered its first prompt. */
export async function startAndWork(server: TestServer, workspaceId: string) {
  const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
  await until(async () => (await getRun(server, run.id)).workerAgentId !== undefined);
  const { workerAgentId } = await getRun(server, run.id);
  await until(() => said(server, workerAgentId as string).some((m) => m.startsWith("assistant:")));
  return { runId: run.id, workerId: workerAgentId as string };
}

/** Stops the stage job, so a report is stored and the run stays where it is. */
export function holdJobs(server: TestServer) {
  for (const job of server.services.jobs.list({ kind: "pipelines.stage" }))
    server.services.jobs.cancel(job.id);
}

export const DONE = { summary: "Done", tests: [{ name: "adds", proof: "proofs/adds.md" }] };

/** The report of a bug-fix run's worker: one regression test with its proof. */
export const REGRESSION = {
  summary: "Done",
  tests: [{ name: "adds", regression: true, proof: "proofs/adds.md" }],
};

/**
 * A provider refusal the stage blocks on at once: a usage limit gets no nudge, because a retry would fail the same
 * way.
 */
export const LIMIT = "The ChatGPT user has reached their Subscription Sharing usage limit";

export const FIX = { summary: "Fixed the findings" };

/** The last fix of one finding answers it. */
export const LAST_FIX = { ...FIX, responses: [{ finding: 1, status: "fixed" }] };

export const FINDING = {
  severity: "important",
  title: "Missing null check",
  file: "a.txt",
  line: 2,
};

export const TIERS = {
  "spore/auto": "local",
  "fake/strong": "heavy",
  "fake/weak": "local",
  "fake/mid": "medium",
};

export const writeTiers = (home: string, tiers: Record<string, string>) =>
  writeFileSync(join(home, "settings.json"), JSON.stringify({ tiers }));

/** A stage agent as the server shows it, and how its process was launched. */
export async function stageAgent(server: TestServer, agentId: string) {
  const { agent } = await json<{ agent: { role: string; title: string; kind: string } }>(
    await server.request("GET", `/api/agents/${agentId}`),
  );
  const launched = readFileSync(join(scratch, "record.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> })
    .find((entry) => entry.env.PI_SPORE_AGENT_ID === agentId);
  const { argv } = launched as { argv: string[] };
  return {
    agent,
    tools: argv[argv.indexOf("--tools") + 1],
    reviewedTask: launched?.env.PI_SPORE_REVIEWED_TASK,
  };
}

/** The `provider/id` an agent's process was launched with. */
export const modelOf = (agentId: string) => {
  const { argv } = readFileSync(join(scratch, "record.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> })
    .find((entry) => entry.env.PI_SPORE_AGENT_ID === agentId) as { argv: string[] };
  return `${argv[argv.indexOf("--provider") + 1]}/${argv[argv.indexOf("--model") + 1]}`;
};

/** Starts a run on a fresh workspace and waits for the run to end in `state`. */
export async function runUntil(
  server: TestServer,
  name: string,
  pipeline: string,
  state: PipelineRun["state"],
  bugFix = false,
) {
  const { workspaceId, projectId } = await workspace(server, name);
  userPipeline(server.paths.root, "p", pipeline);
  const { run } = await json<{ run: PipelineRun }>(
    await (bugFix ? startBugFix : startRun)(server, workspaceId),
    201,
  );
  await until(async () => (await getRun(server, run.id)).state === state);
  return { workspaceId, projectId, run: await getRun(server, run.id) };
}

export const kinds = (run: PipelineRun) => run.turns.map((turn) => `${turn.kind}${turn.round}`);

export const REVISE = { summary: "Still wrong", verdict: "revise", findings: [FINDING] };

export const reminderOf = (turnId: string) =>
  `user: You ended your turn without calling report. Finish the work, then call report with this turn.\n\nTurn: ${turnId}`;

/** The labels the gate actions appended to the counter file, one per run. */
const counterOf = () => join(scratch, "counter.txt");

export const ran = (): string[] =>
  existsSync(counterOf()) ? readFileSync(counterOf(), "utf8").split("\n").filter(Boolean) : [];

/** config.toml text that declares each action as the gate-action fixture in the given mode. */
export const config = (modes: Record<string, string>, counter = counterOf()) =>
  Object.entries(modes)
    .map(
      ([name, mode]) =>
        `[actions.${name}]\nrun = ${JSON.stringify([process.execPath, GATE_ACTION, counter, name, mode])}\n`,
    )
    .join("\n");

export const untilState = (server: TestServer, runId: string, state: PipelineRun["state"]) =>
  until(async () => (await getRun(server, runId)).state === state);

/** Waits until the run passes or fails, and returns it, so a wrong end shows its state and message. */
export async function untilEnded(server: TestServer, runId: string) {
  await until(async () =>
    ["passed", "failed", "changes_requested"].includes((await getRun(server, runId)).state),
  );
  return getRun(server, runId);
}

/** A module that starts runs through `PipelinesKey` and records every run that ends. */
export function probe() {
  const ended: PipelineRun[] = [];
  let pipelines: Pipelines | undefined;
  const module: ServerModule = {
    id: "runs-probe",
    requires: ["pipelines"],
    core: false,
    setup(host) {
      pipelines = host.use(PipelinesKey);
      pipelines.afterRunEnded((run) => ended.push(run));
    },
  };
  const startThrough = (...args: Parameters<Pipelines["start"]>) => {
    if (!pipelines) throw new Error("The probe module is not set up");
    return pipelines.start(...args);
  };
  const stopThrough = (...args: Parameters<Pipelines["stop"]>) => {
    if (!pipelines) throw new Error("The probe module is not set up");
    pipelines.stop(...args);
  };
  const runsOfThrough = (workspaceId: string) => {
    if (!pipelines) throw new Error("The probe module is not set up");
    return pipelines.runsOf(workspaceId);
  };
  return { module, ended, startThrough, stopThrough, runsOfThrough };
}
