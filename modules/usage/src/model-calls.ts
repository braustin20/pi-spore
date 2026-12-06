import { stat } from "node:fs/promises";
import type { Agents, ModelCall } from "@pi-spore/mod-agents/server";
import type { Pipelines } from "@pi-spore/mod-pipelines/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerHost } from "@pi-spore/module-api";
import { loadSettings, type RoutingRecord, readRecords, routingFile } from "@pi-spore/router";
import type { PipelineTurn } from "@pi-spore/shared";

/** One row per model call (ADR 0207). The unique key on session file and start makes a message one row. */
export const MODEL_CALLS_MIGRATION = `
CREATE TABLE usage_model_calls (
  id TEXT PRIMARY KEY,
  agent_id TEXT,
  workspace_id TEXT,
  project_id TEXT,
  session_file TEXT,
  role TEXT,
  chat_kind TEXT,
  run_id TEXT,
  stage TEXT,
  turn_id TEXT,
  turn_kind TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  requested_model TEXT,
  rung INTEGER,
  thinking_level TEXT,
  started_at INTEGER NOT NULL,
  first_token_at INTEGER,
  ended_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  input INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output INTEGER NOT NULL,
  reasoning INTEGER NOT NULL,
  prefill_tps REAL,
  decode_tps REAL,
  stop_reason TEXT NOT NULL,
  error TEXT,
  local INTEGER NOT NULL,
  backfilled INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX usage_model_calls_message ON usage_model_calls (session_file, started_at);
CREATE INDEX usage_model_calls_model ON usage_model_calls (provider, model, started_at);
CREATE INDEX usage_model_calls_run ON usage_model_calls (run_id);
CREATE INDEX usage_model_calls_agent ON usage_model_calls (agent_id);
`;

const ERROR_LENGTH = 200;

/**
 * A call's duration and speeds in tokens per second. Pi's `input` is already the uncached part; cache writes are
 * processed too, so both count toward prefill. A speed is null without a first token or over an empty span.
 */
export function speeds(call: {
  startedAt: number;
  firstTokenAt?: number | undefined;
  endedAt: number;
  input: number;
  cacheWrite: number;
  output: number;
}): { durationMs: number; prefillTps: number | null; decodeTps: number | null } {
  const rate = (tokens: number, from: number, to: number) =>
    to - from > 0 ? tokens / ((to - from) / 1000) : null;
  const first = call.firstTokenAt;
  return {
    durationMs: Math.max(0, call.endedAt - call.startedAt),
    prefillTps:
      first === undefined ? null : rate(call.input + call.cacheWrite, call.startedAt, first),
    decodeTps: first === undefined ? null : rate(call.output, first, call.endedAt),
  };
}

const notFound = (error: unknown) => error instanceof ApiError && error.status === 404;
/** Only the name: an error's message can quote the call's error text. */
const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/** Stores each model call of every agent as one `usage_model_calls` row. No prompt, reply, or tool text. */
export function recordModelCalls(
  host: ServerHost,
  deps: { agents: Agents; pipelines: Pipelines; workspaces: Workspaces },
): void {
  let routing: { size: number; records: RoutingRecord[] } = { size: -1, records: [] };
  // The router appends from other Pi processes; a new size means new lines.
  const routingRecords = async (): Promise<RoutingRecord[]> => {
    const stats = await stat(routingFile(host.home.root)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    // A read of a FIFO waits for a writer, and every later write waits behind it.
    if (stats && !stats.isFile()) throw new Error("The routing file is not a regular file");
    const size = stats?.size ?? 0;
    if (size !== routing.size) {
      const { records } = await readRecords(host.home.root, Number.POSITIVE_INFINITY);
      routing = { size, records };
    }
    return routing.records;
  };

  const settingsErrors = new Set<string>();
  const isLocal = async (provider: string, model: string): Promise<boolean> => {
    try {
      const { tiers } = await loadSettings(host.home.root);
      return tiers[`${provider}/${model}`] === "local";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!settingsErrors.has(message)) {
        settingsErrors.add(message);
        host.log.warn("Model calls are stored as not local: the settings file is bad", {
          message,
        });
      }
      return false;
    }
  };

  // A failed lookup leaves its field null; the call is still stored (plan model-metrics-1).
  const orNull = async <T>(
    call: ModelCall,
    field: string,
    lookup: () => T | Promise<T>,
  ): Promise<T | null> => {
    try {
      return await lookup();
    } catch (error) {
      host.log.error("A model call field was not filled", {
        agent: call.agentId,
        field,
        error: errorName(error),
      });
      return null;
    }
  };

  const projectOf = (workspaceId: string): string | null => {
    try {
      return deps.workspaces.get(workspaceId).projectId;
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  };

  /** The agent's newest turn created at or before the call's start, across the workspace's runs. */
  const turnOf = (call: ModelCall): PipelineTurn | undefined => {
    let found: PipelineTurn | undefined;
    for (const run of deps.pipelines.runsOf(call.workspaceId)) {
      for (const turn of run.turns) {
        if (turn.agentId !== call.agentId || turn.createdAt > call.startedAt) continue;
        if (!found || turn.createdAt > found.createdAt) found = turn;
      }
    }
    return found;
  };

  const rungOf = async (call: ModelCall): Promise<number | null> => {
    let found: RoutingRecord | undefined;
    for (const record of await routingRecords()) {
      if (record.agentId !== call.agentId || record.at > call.startedAt) continue;
      if (!found || record.at > found.at) found = record;
    }
    return found?.rung ?? null;
  };

  const store = async (call: ModelCall): Promise<void> => {
    const local = await isLocal(call.provider, call.model);
    const rung =
      call.requestedModel === "spore/auto" ? await orNull(call, "rung", () => rungOf(call)) : null;
    const turn = call.kind === "stage" ? await orNull(call, "turn", () => turnOf(call)) : null;
    const projectId = await orNull(call, "project", () => projectOf(call.workspaceId));
    const { usage } = call;
    const { durationMs, prefillTps, decodeTps } = speeds({ ...call, ...usage });
    host.store.run(
      `INSERT OR IGNORE INTO usage_model_calls (id, agent_id, workspace_id, project_id, session_file, role, chat_kind,
        run_id, stage, turn_id, turn_kind, provider, model, requested_model, rung, thinking_level, started_at,
        first_token_at, ended_at, duration_ms, input, cache_read, cache_write, output, reasoning, prefill_tps,
        decode_tps, stop_reason, error, local)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      host.newId(),
      call.agentId,
      call.workspaceId,
      projectId,
      call.sessionFile ?? null,
      call.role,
      call.kind,
      turn?.runId ?? null,
      turn?.stage ?? null,
      turn?.id ?? null,
      turn?.kind ?? null,
      call.provider,
      call.model,
      call.requestedModel ?? null,
      rung,
      call.thinkingLevel ?? null,
      call.startedAt,
      call.firstTokenAt ?? null,
      call.endedAt,
      durationMs,
      usage.input,
      usage.cacheRead,
      usage.cacheWrite,
      usage.output,
      usage.reasoning,
      prefillTps,
      decodeTps,
      call.stopReason,
      // Code points, so a cut never splits a surrogate pair.
      call.errorMessage === undefined
        ? null
        : Array.from(call.errorMessage).slice(0, ERROR_LENGTH).join(""),
      local ? 1 : 0,
    );
  };

  // The listener must be synchronous; the chain keeps rows in call order. A failure never reaches the chat.
  let writing: Promise<void> = Promise.resolve();
  deps.agents.onModelCall((call) => {
    writing = writing
      .then(() => store(call))
      .catch((error: unknown) => {
        host.log.error("A model call was not stored", {
          agent: call.agentId,
          error: errorName(error),
        });
      });
  });
}
