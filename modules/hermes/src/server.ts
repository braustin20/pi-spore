import { ApiError, type ServerModule, type StartupReads } from "@pi-spore/module-api";
import type { HermesHistory, HermesHistoryDetail } from "@pi-spore/shared";

export function hermesBlocker(
  { store, hasTable }: StartupReads,
  pendingHeaders: readonly string[],
): string | undefined {
  // Interrupt and resend claim a resolution before acting. Only the final state or link proves completion.
  if (
    hasTable("hermes_handoffs") &&
    store.get(`SELECT 1 FROM hermes_handoffs h WHERE state NOT IN ('completed', 'cancelled', 'failed')
      AND NOT (state = 'uncertain' AND (resolution IS 'dropped' OR
        (resolution IS 'resent' AND EXISTS (SELECT 1 FROM hermes_handoffs WHERE id = h.resent_as))))`)
  )
    return "handoff";
  if (
    hasTable("hermes_controls") &&
    store.get("SELECT 1 FROM hermes_controls WHERE state NOT IN ('answered', 'expired')")
  )
    return "control";
  if (
    hasTable("hermes_chat_runs") &&
    store.get(`SELECT 1 FROM hermes_chat_runs
      WHERE state NOT IN ('completed', 'cancelled', 'failed', 'interrupted')`)
  )
    return "chat run";
  if (
    pendingHeaders.some(
      (header) =>
        header.startsWith("Hermes answered your ask_hermes") ||
        header.startsWith("Task from the Hermes profile") ||
        header.startsWith("pi-spore restarted while you worked on the Hermes request") ||
        header.startsWith("You ended your turn without calling reply_hermes") ||
        header.startsWith("Hermes cancelled its request"),
    )
  )
    return "delivery";
  return undefined;
}

const HANDOFF_MIGRATIONS = [
  `CREATE TABLE hermes_handoffs (
    id TEXT PRIMARY KEY,
    direction TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT,
    text TEXT NOT NULL,
    prompt TEXT NOT NULL,
    hop_count INTEGER NOT NULL,
    state TEXT NOT NULL,
    run_key TEXT NOT NULL,
    run_id TEXT,
    session_id TEXT,
    admission_id TEXT,
    execution_generation INTEGER,
    idempotency_key TEXT NOT NULL,
    job_id TEXT,
    run_posted INTEGER NOT NULL DEFAULT 0,
    stop_sent_at INTEGER,
    provider TEXT,
    model TEXT,
    last_event_id TEXT,
    tool_started TEXT,
    tool_finished TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    result_text TEXT,
    error TEXT,
    resolution TEXT,
    resent_as TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX hermes_handoffs_receipt ON hermes_handoffs (agent_id, idempotency_key);
  CREATE TABLE hermes_controls (
    handoff_id TEXT NOT NULL,
    prompt_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    command TEXT,
    description TEXT,
    question TEXT,
    execution_generation INTEGER NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (handoff_id, prompt_id)
  );`,
];

const CHAT_MIGRATIONS = [
  `CREATE TABLE hermes_chat_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    project_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE hermes_chat_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    input TEXT NOT NULL,
    run_key TEXT NOT NULL,
    run_id TEXT,
    state TEXT NOT NULL,
    admission_id TEXT,
    execution_generation INTEGER,
    provider TEXT,
    model TEXT,
    error TEXT,
    run_posted INTEGER NOT NULL DEFAULT 0,
    stop_requested INTEGER NOT NULL DEFAULT 0,
    resolution TEXT,
    tool_started TEXT,
    tool_finished TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX hermes_chat_runs_session ON hermes_chat_runs (session_id, created_at);`,
];

export const hermesModule: ServerModule = {
  id: "hermes",
  requires: [],
  core: false,
  setup({ store, routes }) {
    store.migrate("hermes", HANDOFF_MIGRATIONS);
    store.migrate("hermes-chat", CHAT_MIGRATIONS);

    routes.get("/history", (c) => {
      const history: HermesHistory = {
        handoffs:
          store.all(`SELECT id, coalesce(title, kind) AS title, state, created_at AS createdAt
          FROM hermes_handoffs ORDER BY created_at DESC, id DESC`),
        sessions: store.all(`SELECT id, title, created_at AS createdAt,
          (SELECT state FROM hermes_chat_runs WHERE session_id = s.id ORDER BY created_at DESC, id DESC LIMIT 1) AS state
          FROM hermes_chat_sessions s ORDER BY created_at DESC, id DESC`),
      };
      return c.json(history);
    });
    routes.get("/history/handoffs/:id", (c) => {
      const detail = store.get<HermesHistoryDetail>(
        `SELECT direction, text AS request, result_text AS result, resolution, session_id AS sessionId
         FROM hermes_handoffs WHERE id = ?`,
        c.req.param("id"),
      );
      if (!detail) throw new ApiError(404, "not_found", "Handoff unavailable");
      return c.json(detail);
    });
    routes.get("/history/sessions/:id", (c) => {
      const id = c.req.param("id");
      if (!store.get("SELECT 1 FROM hermes_chat_sessions WHERE id = ?", id))
        throw new ApiError(404, "not_found", "Session unavailable");
      const detail: HermesHistoryDetail = {
        prompts: store.all(
          `SELECT input, state, created_at AS createdAt FROM hermes_chat_runs
          WHERE session_id = ? ORDER BY created_at, id`,
          id,
        ),
      };
      return c.json(detail);
    });
  },
};
