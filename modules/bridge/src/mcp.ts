import { createHash, randomUUID } from "node:crypto";
import { AgentsKey, type OpenWorkbench, type Workbench } from "@pi-spore/mod-agents/server";
import { type Pipelines, PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { RunsKey } from "@pi-spore/mod-runs/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerHost } from "@pi-spore/module-api";
import {
  CODING_RULES,
  CodingReport,
  ISOLATED_RULES,
  isNativeRuntime,
  isolatedBinding,
  NATIVE_REVIEW_RULES,
  NATIVE_WORKER_RULES,
  NativeReviewReport,
  NativeWorkerReport,
  StageRole,
  workspaceTool,
} from "@pi-spore/shared";
import {
  BridgeClient,
  type BridgeEnv,
  BridgeError,
  registerWorkbench,
  rulesFor,
  type WorkbenchTool,
} from "@pi-spore/spore-bridge/workbench";
import Type from "typebox";
import { Check } from "typebox/value";

const closed = { additionalProperties: false };
const meta = { _meta: Type.Optional(Type.Record(Type.String(), Type.Unknown())) };
const empty = Type.Object(meta, closed);
const object = Type.Record(Type.String(), Type.Unknown());
const Request = Type.Object(
  {
    jsonrpc: Type.Literal("2.0"),
    id: Type.Optional(
      Type.Union([
        Type.String({ minLength: 1, maxLength: 256 }),
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      ]),
    ),
    method: Type.String(),
    params: Type.Optional(object),
  },
  closed,
);
const Initialize = Type.Object(
  {
    ...meta,
    protocolVersion: Type.String({ minLength: 1 }),
    capabilities: object,
    clientInfo: Type.Object({ name: Type.String(), version: Type.String() }),
  },
  closed,
);
const Call = Type.Object(
  { ...meta, name: Type.String(), arguments: Type.Optional(object) },
  closed,
);
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const error = (id: unknown, code: number, message: string) =>
  JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

function stale(): never {
  throw new ApiError(403, "stale_workbench", "Workbench scope is no longer current");
}

export function openWorkbench(host: ServerHost): OpenWorkbench {
  const agents = host.use(AgentsKey);
  const workspaces = host.use(WorkspacesKey);
  const pipelines = host.use(PipelinesKey);
  const runs = host.use(RunsKey);
  return (agent, workspace, context, signal, current) => {
    const { id: agentId, kind, role } = agent;
    const { id: workspaceId, projectId } = workspace;
    const caller = { agentId, workspaceId };
    const planner = kind === "worker" && role === "planner";
    const stageRole = kind === "stage" && Check(StageRole, role) ? role : undefined;
    const ordinary = (kind === "worker" || kind === "side") && role === "orchestrator";
    if (!stageRole && !planner && !ordinary) stale();
    const stage = stageRole && pipelines.stageTurn(caller);
    if (stageRole && (!stage || stage.role !== stageRole || stage.reported)) stale();
    const native = isNativeRuntime(agent.runtime);
    const workerFile = native && stage?.role === "worker" ? stage.workerFile : undefined;
    const selection = native && stage?.isolated;
    if (native && (!stage || (stage.role === "worker" && !workerFile && !selection))) stale();
    const coding = !!selection && stageRole === "worker";
    const run = runs.runOf(workspaceId);
    const lane = runs.laneOf(workspaceId);
    const coordinator = !!run && kind === "worker";
    const runId = coordinator ? run.id : lane?.runId;
    const runRole = coordinator ? "coordinator" : lane ? "lane" : undefined;
    if (
      runId !== context.env?.PI_SPORE_RUN_ID ||
      runRole !== context.env?.PI_SPORE_RUN_ROLE ||
      (coordinator && !context.tools) ||
      (kind === "worker" && !context.env?.PI_SPORE_EVIDENCE_KEY) ||
      (planner && runId)
    )
      stale();

    const requireCurrent = (reported = false) => {
      if (signal.aborted || !current()) stale();
      const chat = agents.get(agentId);
      const owner = workspaces.get(workspaceId);
      const active = runs.runOf(workspaceId);
      const member = runs.laneOf(workspaceId);
      if (
        !chat.active ||
        agents.isClosed(agentId) ||
        chat.workspaceId !== workspaceId ||
        chat.kind !== kind ||
        chat.role !== role ||
        owner.projectId !== projectId ||
        owner.state !== "active" ||
        owner.planner !== planner ||
        active?.id !== run?.id ||
        (active && active.projectId !== projectId) ||
        active?.state === "cancelled" ||
        (coordinator && active?.coordinatorAgentId !== agentId) ||
        member?.runId !== lane?.runId ||
        member?.laneId !== lane?.laneId ||
        (lane && runs.status(caller, lane.runId).state === "cancelled")
      )
        stale();
      if (stage) {
        const latest = pipelines.stageTurn(caller);
        if (
          !latest ||
          latest.turn !== stage.turn ||
          latest.stage !== stage.stage ||
          latest.attempt !== stage.attempt ||
          latest.role !== stageRole ||
          latest.runId !== stage.runId ||
          (latest.reported && !reported)
        )
          stale();
      }
    };
    requireCurrent();
    const evidence = context.env?.PI_SPORE_EVIDENCE_KEY;
    let terminal: string | undefined;
    const token = host.agentTokens.issue({
      ...caller,
      ...(native || kind === "side" || (stageRole && stageRole !== "worker")
        ? { readOnly: true }
        : {}),
      requireCurrent: () => requireCurrent(terminal !== undefined),
      promptSignal: signal,
    });
    signal.addEventListener("abort", () => host.agentTokens.revoke(token), { once: true });
    const env: BridgeEnv = {
      url: host.url,
      token,
      serverPid: process.pid,
      serverCancelsForeground: true,
      chatKind: planner ? "planner" : kind,
      ...(stageRole && { stageRole }),
      ...(runRole && runId && { runRole, runId }),
    };
    const tools = new Map<string, WorkbenchTool>();
    registerWorkbench(
      {
        registerTool(tool) {
          if (native && tool.name !== "report") return;
          if (tool.name === "push_line" || (context.tools && !context.tools.includes(tool.name)))
            return;
          tools.set(tool.name, {
            ...tool,
            parameters: coding
              ? CodingReport
              : workerFile
                ? NativeWorkerReport
                : native
                  ? NativeReviewReport
                  : { ...tool.parameters, ...closed },
          });
        },
      },
      new BridgeClient(env),
      env,
      evidence,
    );
    if (native && !tools.has("report")) stale();
    let session: Awaited<ReturnType<Pipelines["openIsolated"]>> | undefined;
    const isolated =
      selection && stage
        ? {
            worker: coding,
            access: selection.access ?? stale(),
            binding: isolatedBinding(stage.turn, selection),
            ...(selection.cli && { cli: selection.cli }),
            schema: workspaceTool(coding, selection),
            async open(deadline: number) {
              requireCurrent();
              session = await pipelines.openIsolated(
                { ...caller, promptSignal: signal, requireCurrent },
                deadline,
              );
            },
            check: () => session?.check() ?? stale(),
            async operate(value: unknown) {
              requireCurrent();
              if (!session || (selection && JSON.stringify(value)?.includes(token))) return stale();
              const text = await session.operate(value);
              requireCurrent();
              if (text.includes(token)) return stale();
              return text;
            },
          }
        : undefined;
    return connection(tools, {
      native,
      isolated,
      prepareCoding: (args) => session?.prepare(args) ?? stale(),
      workerFile,
      prepareWorker: (proposal, deadline) =>
        pipelines.prepareNativeWorker(
          { ...caller, promptSignal: signal, requireCurrent },
          proposal,
          deadline,
        ),
      prepareReport: () => pipelines.prepareNativeReport(signal),
      instructions: () =>
        isolated
          ? coding
            ? CODING_RULES
            : ISOLATED_RULES
          : workerFile
            ? NATIVE_WORKER_RULES
            : native
              ? NATIVE_REVIEW_RULES
              : `${rulesFor(env, host.home.root)}\n\nOnly the listed workbench tools are available. No CLI or API credential, helper, branch push or user decision is available through MCP.`,
      signal,
      turn: stage?.turn,
      containsCredential: (json) => json.includes(token) || (!!evidence && json.includes(evidence)),
      authorize(fingerprint) {
        if (terminal && terminal !== fingerprint) stale();
        requireCurrent(terminal === fingerprint);
      },
      complete(name, fingerprint, terminate) {
        requireCurrent(name === "report");
        if (terminate) terminal = fingerprint;
      },
    });
  };
}

interface Scope {
  native: boolean;
  isolated: NonNullable<Workbench["submission"]>["isolated"];
  prepareCoding(report: CodingReport): Promise<() => void>;
  workerFile: string | undefined;
  prepareWorker(proposal: NativeWorkerReport, deadline: number): Promise<() => void>;
  prepareReport(): Promise<() => void>;
  instructions(): string;
  signal: AbortSignal;
  turn: string | undefined;
  containsCredential(json: string): boolean;
  authorize(fingerprint: string): void;
  complete(name: string, fingerprint: string, terminate?: boolean): void;
}

function connection(tools: ReadonlyMap<string, WorkbenchTool>, scope: Scope): Workbench {
  const prefix = `mcp:${randomUUID()}:`;
  let state: "new" | "initializing" | "ready" = "new";
  let executing = false;
  let pending: ((deadline: number) => Promise<() => void>) | undefined;
  const wire: Workbench = async (message) => {
    if (typeof message !== "string") return error(null, -32600, "Invalid request");
    let request: unknown;
    try {
      request = JSON.parse(message);
    } catch {
      return error(null, -32700, "Parse error");
    }
    if (!Check(Request, request)) return error(null, -32600, "Invalid request");
    const { id, method, params = {} } = request;
    const fingerprint = createHash("sha256").update(message, "utf16le").digest("hex");
    const reply = (result: unknown) => {
      const json = JSON.stringify({ jsonrpc: "2.0", id, result });
      return scope.containsCredential(json) ? error(null, -32603, "Result withheld") : json;
    };
    const invalid = () => error(id, -32602, "Invalid parameters");
    try {
      scope.authorize(fingerprint);
      if (id === undefined) {
        if (
          method === "notifications/initialized" &&
          state === "initializing" &&
          Check(empty, params)
        )
          state = "ready";
        return;
      }
      if (method === "ping") return Check(empty, params) ? reply({}) : invalid();
      if (method === "initialize" && state === "new") {
        if (!Check(Initialize, params)) return invalid();
        const instructions = scope.instructions();
        state = "initializing";
        return reply({
          protocolVersion: versions.includes(params.protocolVersion)
            ? params.protocolVersion
            : versions[0],
          capabilities: { tools: {} },
          serverInfo: { name: "pi-spore", version: "1" },
          instructions,
        });
      }
      if (state !== "ready") return error(id, -32600, "Expected MCP initialization");
      if (method === "tools/list") {
        if (!Check(empty, params)) return invalid();
        return reply({
          tools: [
            ...(scope.isolated
              ? [
                  {
                    name: "workspace",
                    description: "Use one workspace operation at a time",
                    inputSchema: scope.isolated.schema,
                  },
                ]
              : []),
            ...[...tools.values()].map(({ name, description, parameters, promptGuidelines }) => ({
              name,
              description: scope.isolated?.worker
                ? "Submit the implementation once, then stop."
                : scope.workerFile
                  ? "Submit one proposed replacement, then stop."
                  : scope.native
                    ? "Submit the review once, then stop."
                    : [description, ...(promptGuidelines ?? [])].join("\n"),
              inputSchema: parameters,
            })),
          ],
        });
      }
      if (method !== "tools/call") return error(id, -32601, "Method not found");
      if (!Check(Call, params)) return invalid();
      if (scope.isolated && params.name === "workspace") {
        if (executing || pending) return invalid();
        executing = true;
        try {
          return reply({
            content: [{ type: "text", text: await scope.isolated.operate(params.arguments) }],
          });
        } finally {
          executing = false;
        }
      }
      const tool = tools.get(params.name);
      const args = params.arguments ?? {};
      if (
        !tool ||
        !Check(tool.parameters, args) ||
        (tool.name === "report" && args.turn !== scope.turn)
      )
        return invalid();
      if (executing || pending) return error(id, -32000, "Wait for the current call");
      const execute = async () => {
        scope.authorize(fingerprint);
        const result = await tool.execute(
          prefix + createHash("sha256").update(JSON.stringify(id)).digest("hex"),
          args,
          scope.signal,
          undefined,
        );
        scope.complete(tool.name, fingerprint, result.terminate);
        return result;
      };
      if (scope.native) {
        if (scope.isolated?.worker) {
          if (!Check(CodingReport, args)) return invalid();
          pending = () => scope.prepareCoding(args);
        } else if (scope.workerFile) {
          if (!Check(NativeWorkerReport, args) || args.path !== scope.workerFile) return invalid();
          pending = (deadline) => scope.prepareWorker(args, deadline);
        } else {
          pending = async () => {
            await scope.isolated?.check();
            const result = await execute();
            if (result.isError || !result.terminate) stale();
            return scope.prepareReport();
          };
        }
        return reply({
          content: [{ type: "text", text: "Report received pending normal completion. Stop now." }],
        });
      }
      executing = true;
      try {
        const result = await execute();
        return reply({
          content: result.content,
          ...(result.isError && { isError: true }),
          ...(result.terminate && { _meta: { "pi-spore/terminate": true } }),
        });
      } finally {
        executing = false;
      }
    } catch (cause) {
      if (cause instanceof BridgeError && cause.code && !scope.signal.aborted)
        return reply({ isError: true, content: [{ type: "text", text: cause.code }] });
      return error(id ?? null, -32000, "Workbench unavailable or call refused");
    }
  };
  if (scope.native && scope.turn)
    wire.submission = {
      turn: scope.turn,
      ...(scope.workerFile && { workerFile: scope.workerFile }),
      ...(scope.isolated && { isolated: scope.isolated }),
      requireCurrent: () => scope.authorize(prefix),
      async prepare(deadline) {
        if (!pending || executing) stale();
        executing = true;
        return pending(deadline);
      },
    };
  return wire;
}
