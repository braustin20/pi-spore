import { isDeepStrictEqual } from "node:util";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ApprovalsKey } from "@pi-spore/mod-attention/server";
import { type MemoryDirection, MemoryKey } from "@pi-spore/mod-memory/server";
import { PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type BridgeCaller, bridgeCaller, type ServerHost } from "@pi-spore/module-api";
import {
  type BridgeMemoryReport,
  BridgeMemoryRequest,
  type BridgeMemoryResult,
  chatTitle,
  MEMORY_APPROVAL,
  MEMORY_MAX_BYTES,
  MemoryId,
  MemoryProposal,
  MemoryScope,
  parse,
  parseJsonBody,
} from "@pi-spore/shared";
import Type from "typebox";
import { digest, memoryConsent } from "./memory-consent.js";

const reportQuery = Type.Object(
  { turnId: Type.Optional(MemoryId) },
  { additionalProperties: false },
);

export function registerMemory(host: ServerHost) {
  const { store, routes } = host;
  const agents = host.use(AgentsKey);
  const workspaces = host.use(WorkspacesKey);
  const memory = host.use(MemoryKey);
  const approvals = host.use(ApprovalsKey);
  const pipelines = host.use(PipelinesKey);
  store.migrate("bridge", [
    `CREATE TABLE bridge_memory_grants (
      chat_id TEXT PRIMARY KEY,
      request_id TEXT UNIQUE NOT NULL,
      binding TEXT
    )`,
    `CREATE TABLE bridge_memory_calls (
      tool_hash TEXT PRIMARY KEY,
      change_hash TEXT NOT NULL,
      approval_id TEXT
    )`,
    "CREATE INDEX bridge_memory_changes ON bridge_memory_calls (change_hash)",
  ]);
  const consume = memoryConsent(host, agents, workspaces, memory);

  function projectOf({ agentId, workspaceId }: BridgeCaller) {
    const chat = agents.get(agentId);
    const workspace = workspaces.get(workspaceId);
    if (
      !workspace.planner ||
      chat.workspaceId !== workspaceId ||
      chat.role !== "planner" ||
      chat.kind !== "worker" ||
      !chat.active ||
      agents.isClosed(agentId)
    ) {
      throw new ApiError(403, "not_a_planner", "Only a planner chat can use memory");
    }
    return workspace.projectId;
  }

  function report(projectId: string, runId: string, turnId?: string): BridgeMemoryReport {
    const run = pipelines.get(runId);
    if (
      workspaces.get(run.workspaceId).projectId !== projectId ||
      run.endedAt === undefined ||
      !["passed", "failed", "stopped"].includes(run.state)
    ) {
      throw new ApiError(404, "run_not_found", "No completed run in this project");
    }
    const turn = run.turns.findLast(
      (item) => item.role === "worker" && item.report && (!turnId || item.id === turnId),
    );
    if (!turn?.report?.summary.trim()) {
      throw new ApiError(404, "report_not_found", "No worker report for that run and turn");
    }
    return { runId, turnId: turn.id, summary: turn.report.summary };
  }

  function apply(projectId: string, change: MemoryProposal, direction: MemoryDirection) {
    const { scope } = change;
    if (change.action === "forget") {
      return memory.forget(
        { projectId, scope, id: change.id },
        { version: change.version },
        direction,
      );
    }
    const { title, body, conditions } = change;
    if (change.action === "save") {
      return memory.create(projectId, { scope, title, body, conditions }, direction);
    }
    return memory.correct(
      { projectId, scope, id: change.id },
      { version: change.version, title, body, conditions },
      direction,
    );
  }

  approvals.register({
    kind: MEMORY_APPROVAL,
    subject: MemoryProposal,
    async approve(subject, approval) {
      if (!isDeepStrictEqual(subject, approval.subject)) {
        throw new ApiError(
          409,
          "memory_proposal_changed",
          "Approve only the exact proposed change",
        );
      }
      const projectId = workspaces.get(approval.workspaceId).projectId;
      const receipt = await apply(projectId, subject, {
        key: `bridge:memory:approval:${approval.id}`,
        source: { kind: "approval", approvalId: approval.id },
      });
      const status = subject.action === "forget" ? "forgotten" : "user-confirmed";
      return `${subject.scope} note ${receipt.id}: ${status}`;
    },
  });

  function authorize(caller: BridgeCaller, projectId: string, request: BridgeMemoryRequest) {
    if ("requestId" in request) {
      consume(caller.agentId, projectId, request);
    } else if ("source" in request) {
      const { source } = request;
      if (source.kind === "report") report(projectId, source.runId, source.turnId);
    } else {
      // Indented JSON is a literal code block even if the note contains Markdown fences.
      return approvals.file(caller, {
        kind: MEMORY_APPROVAL,
        title: `Memory: ${request.action} ${request.scope} note`,
        reason: `    ${JSON.stringify(request, null, 2).replaceAll("\n", "\n    ")}`,
        subject: request,
      }).id;
    }
    return null;
  }

  async function change(
    caller: BridgeCaller,
    projectId: string,
    request: BridgeMemoryRequest,
    tool: string,
  ): Promise<BridgeMemoryResult> {
    const chatId = caller.agentId;
    const toolHash = digest([chatId, tool]);
    const hash = digest([projectId, chatId, request]);
    const approvalId = store.transaction(() => {
      const call = store.get<{ change_hash: string }>(
        "SELECT change_hash FROM bridge_memory_calls WHERE tool_hash = ?",
        toolHash,
      );
      if (call && call.change_hash !== hash) {
        throw new ApiError(
          422,
          "idempotency_mismatch",
          "Tool call already used for another memory change",
        );
      }
      // Record authorization before any await. Exact retries can outlive the grant or worker report.
      const prior = store.get<{ approval_id: string | null }>(
        "SELECT approval_id FROM bridge_memory_calls WHERE change_hash = ?",
        hash,
      );
      const id = prior ? prior.approval_id : authorize(caller, projectId, request);
      if (!call) store.run("INSERT INTO bridge_memory_calls VALUES (?, ?, ?)", toolHash, hash, id);
      return id;
    });
    const { action, scope } = request;
    if ("source" in request) {
      const { source, title, body, conditions } = request;
      const checked = source.kind === "planner";
      const receipt = await memory.create(
        projectId,
        { scope, title, body, conditions },
        {
          key: `bridge:memory:lesson:${hash}`,
          source: checked
            ? {
                kind: "planner",
                chatId,
                citation: source.citation,
                explanation: source.explanation,
              }
            : { kind: "report", runId: source.runId, turnId: source.turnId },
        },
      );
      return { action, receipt, source: source.kind, status: checked ? "verified" : "reported" };
    }
    if ("requestId" in request) {
      const { requestId } = request;
      const fields =
        "text" in request
          ? { ...request, title: chatTitle(request.text), body: request.text, conditions: "" }
          : request;
      const receipt = await apply(projectId, fields, {
        key: `bridge:memory:request:${requestId}`,
        source: { kind: "request", chatId, requestId },
      });
      return {
        action,
        receipt,
        source: "request",
        status: action === "forget" ? "forgotten" : "user-confirmed",
      };
    }
    if (!approvalId) throw new Error("Missing memory approval");
    return { action, scope, approvalId };
  }

  routes.use("/memory/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  routes.get("/memory", async (c) => c.json(await memory.list(projectOf(bridgeCaller(c)))));
  routes.get("/memory/reports/:runId", (c) => {
    const projectId = projectOf(bridgeCaller(c));
    const runId = parse(MemoryId, c.req.param("runId"), "run ID");
    const { turnId } = parse(reportQuery, c.req.query(), "report query");
    return c.json(report(projectId, runId, turnId));
  });
  routes.get("/memory/:scope/:id", async (c) => {
    const projectId = projectOf(bridgeCaller(c));
    const scope = parse(MemoryScope, c.req.param("scope"), "memory scope");
    return c.json(await memory.read({ projectId, scope, id: c.req.param("id") }));
  });
  routes.post("/memory", async (c) => {
    const caller = bridgeCaller(c);
    const projectId = projectOf(caller);
    const tool = c.req.header("idempotency-key");
    if (!tool?.trim())
      throw new ApiError(400, "receipt_missing", "Send the tool call id as Idempotency-Key");
    const text = await c.req.text();
    if (Buffer.byteLength(text) > MEMORY_MAX_BYTES) {
      throw new ApiError(413, "memory_too_large", "Memory requests are limited to 64 KiB");
    }
    const request = parseJsonBody(BridgeMemoryRequest, text, "memory change");
    return c.json(await change(caller, projectId, request, tool));
  });
}
