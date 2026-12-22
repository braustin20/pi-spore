import { AgentsKey, QuestionInterrupted } from "@pi-spore/mod-agents/server";
import type { HomeItems } from "@pi-spore/mod-attention/server";
import { MemoryKey } from "@pi-spore/mod-memory/server";
import type { Projects } from "@pi-spore/mod-projects/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, defineInterface, type ServerHost } from "@pi-spore/module-api";
import {
  LOCAL_ASSISTANT_ID,
  LocalMessagingSubmit,
  MessagingAction,
  type MessagingProblem,
  type MessagingReceipt,
  MessagingReplies,
  type MessagingReply,
  type MessagingReplyPage,
  MessagingRetryKey,
  MessagingStatus,
  MessagingSubmit,
  MessagingThreadTarget,
  MessagingTransition,
  MessagingUserReply,
  ORIENTATION_LIMIT,
  parse,
  parseJsonBody,
} from "@pi-spore/shared";
import Type from "typebox";
import { verifier } from "./credential.js";

export const LOOPBACK_SOURCE = Symbol("loopback");
type Source = typeof LOOPBACK_SOURCE | string;

const strict = { additionalProperties: false };
const Answer = Type.Union([
  Type.Object(
    { status: Type.Literal("answered"), text: MessagingUserReply.properties.text },
    strict,
  ),
  Type.Object({ status: Type.Literal("declined") }, strict),
  Type.Object({ status: Type.Literal("needs_user") }, strict),
]);

export interface MessagingScope {
  assistantId: string;
  projectId: string;
  grantId: string;
}

export type MessagingLookup = (
  bearer: string,
  projectId: string,
) => Promise<MessagingScope | undefined>;
export const MessagingLookupKey = defineInterface<MessagingLookup>("messaging", "lookup");

export interface MessagingPeer {
  submit(bearer: string, key: string, input: MessagingSubmit): Promise<MessagingReceipt>;
  status(bearer: string, input: MessagingStatus): Promise<MessagingReceipt>;
  replies(bearer: string, input: MessagingReplies): Promise<MessagingReplyPage>;
}
export const MessagingPeerKey = defineInterface<MessagingPeer>("messaging", "peer");

export type MessagingRecipient = (
  target: MessagingScope & { requestId: string },
  transition: MessagingTransition,
) => Promise<MessagingReceipt>;
export const MessagingRecipientKey = defineInterface<MessagingRecipient>("messaging", "recipient");

function notFound(): never {
  throw new ApiError(404, "message_not_found", "Messaging request not found");
}

function conflict(): never {
  throw new ApiError(422, "idempotency_mismatch", "Idempotency-Key already used");
}

type Problem = Omit<MessagingProblem, "project"> & { at: number; attempt: string };

export function setupConversations(host: ServerHost, projects: Projects, home: HomeItems) {
  const { store, routes, newId, now } = host;
  const agents = host.use(AgentsKey);
  const memory = host.use(MemoryKey);
  const workspaces = host.use(WorkspacesKey);

  home.register("messaging", (projectNames) =>
    store.all<Problem>("SELECT * FROM messaging_problems").flatMap(({ at, attempt, ...row }) => {
      const project = projectNames.get(row.projectId);
      if (project === undefined) return [];
      const waiting = row.state === "waiting";
      return [
        {
          id: attempt,
          at,
          href: "#/",
          title: waiting
            ? "Assistant question"
            : row.kind === "question"
              ? "Automatic answer failed"
              : "Model discovery failed",
          detail: waiting ? "Reply or decline on Home." : "Retry or dismiss on Home.",
          messaging: { ...row, project },
        },
      ];
    }),
  );
  const problem = (id: string) =>
    store.get<Problem>("SELECT * FROM messaging_problems WHERE requestId = ?", id);

  function lookup(bearer: string, projectId: string) {
    return store.get<MessagingScope>(
      `SELECT a.id AS assistantId, g.project_id AS projectId, g.id AS grantId
       FROM messaging_assistants a JOIN messaging_grants g ON g.assistant_id = a.id
       WHERE a.verifier = ? AND a.id <> ? AND a.revoked_at IS NULL
         AND g.project_id = ? AND g.ended_at IS NULL`,
      verifier(bearer),
      LOCAL_ASSISTANT_ID,
      projectId,
    );
  }

  // Projects.get reads the row before awaiting trait detection. Retry if removal raced that read.
  let removals = 0;
  projects.addRemovalGuard(({ id }) => {
    removals++;
    if (store.get("SELECT 1 FROM messaging_problems WHERE projectId = ?", id)) home.changed();
  });
  async function withProject<T>(
    { projectId }: { projectId: string },
    run: () => T | Promise<T>,
    denied: () => T = notFound,
  ): Promise<T> {
    let before: number;
    do {
      before = removals;
      try {
        await projects.get(projectId);
      } catch (error) {
        if (error instanceof ApiError && error.code === "project_not_found") return denied();
        throw new ApiError(503, "project_unavailable", "Cannot check messaging access");
      }
    } while (before !== removals);
    return run();
  }

  function grantTransaction<T>(
    scope: MessagingScope,
    run: (scope: MessagingScope) => T,
    denied: () => T = notFound,
  ): T {
    return store.transaction(() => {
      const live = store.get(
        `SELECT 1 FROM messaging_grants g JOIN messaging_assistants a ON a.id = g.assistant_id
         WHERE g.id = ? AND g.assistant_id = ? AND g.project_id = ?
           AND g.ended_at IS NULL AND a.revoked_at IS NULL`,
        scope.grantId,
        scope.assistantId,
        scope.projectId,
      );
      return live ? run(scope) : denied();
    });
  }

  async function withGrant<T>(
    scope: MessagingScope | undefined,
    run: (scope: MessagingScope) => T,
    denied: () => T = notFound,
  ): Promise<T> {
    if (!scope) return denied();
    return withProject(scope, () => grantTransaction(scope, run, denied), denied);
  }

  function withPeer<T>(
    source: Source,
    projectId: string,
    operation: "submit" | "read",
    run: (scope: MessagingScope) => T,
  ) {
    if (source !== LOOPBACK_SOURCE) return withGrant(lookup(source, projectId), run);
    return withProject({ projectId }, () =>
      store.transaction(() => {
        const assistantId = LOCAL_ASSISTANT_ID;
        const grant = store.get<{ id: string }>(
          "SELECT id FROM messaging_grants WHERE assistant_id = ? AND project_id = ? AND ended_at IS NULL",
          assistantId,
          projectId,
        );
        if (grant) return run({ assistantId, projectId, grantId: grant.id });
        if (operation !== "submit") notFound();
        const grantId = newId();
        store.run(
          "INSERT INTO messaging_grants (id, assistant_id, project_id, created_at) VALUES (?, ?, ?, ?)",
          grantId,
          assistantId,
          projectId,
          now(),
        );
        return run({ assistantId, projectId, grantId });
      }),
    );
  }

  host.provide(MessagingLookupKey, (bearer, projectId) =>
    withGrant(
      lookup(bearer, projectId),
      (scope) => scope,
      () => undefined,
    ),
  );

  function receipt(grantId: string, requestId: string, questionOnly = false): MessagingReceipt {
    return (
      store.get<MessagingReceipt>(
        `SELECT id AS requestId, status, reason FROM messaging_entries
         WHERE grant_id = ? AND id = ? AND author = 'assistant' AND (? = 0 OR kind = 'question')`,
        grantId,
        requestId,
        Number(questionOnly),
      ) ?? notFound()
    );
  }

  async function discover(server: string) {
    try {
      const view = await agents.refreshModelServer(server);
      return view.failure ? "failed" : "refreshed";
    } catch (error) {
      if (error instanceof ApiError && error.code === "unknown_model_server")
        return "informational";
      return "failed";
    }
  }

  type Refresh = MessagingScope & {
    requestId: string;
    server: string;
    attempt: string;
    state: "queued" | "running";
  };
  async function refresh(target: Refresh) {
    const { requestId, grantId, server, state, attempt } = target;
    let status: MessagingReceipt["status"] = "failed";
    if (state === "queued") {
      status = await withProject(target, () => {
        grantTransaction(target, () => {
          const claim = store.run(
            `UPDATE messaging_entries SET refresh_state = 'running'
             WHERE id = ? AND grant_id = ? AND attempt_id = ? AND refresh_state = 'queued'`,
            requestId,
            grantId,
            attempt,
          );
          if (!claim.changes) notFound();
        });
        // Commit the claim before dispatch, with no yield after the grant check.
        return discover(server);
      });
    }
    return withGrant(target, () => {
      const unresolved = state === "running" ? "interrupted" : "unresolved";
      store.run(
        `UPDATE messaging_entries SET status = ?, reason = ?, refresh_state = ?, settled_at = ?
         WHERE id = ? AND grant_id = ? AND attempt_id = ? AND refresh_state = 'running'`,
        status,
        status === "failed" ? "unavailable" : null,
        status === "failed" ? unresolved : null,
        now(),
        requestId,
        grantId,
        attempt,
      );
      if (status === "failed" && problem(requestId)?.attempt === attempt) home.changed();
      return receipt(grantId, requestId);
    });
  }

  type Question = MessagingScope & {
    requestId: string;
    attempt: string;
    seq: number;
    text: string;
    state: "queued" | "running";
  };

  async function evidence({ projectId, grantId, text, seq }: Question) {
    const knowledge = await memory.projectEvidence(projectId, text);
    const status = await workspaces.projectStatus(projectId);
    const work = status
      ? {
          partial:
            status.partial ||
            status.cards.length > ORIENTATION_LIMIT ||
            status.workspaces.length > ORIENTATION_LIMIT,
          cards: status.cards
            .slice(0, ORIENTATION_LIMIT)
            .map(({ title, column, blocked }) => ({ title, column, blocked })),
          workspaces: status.workspaces
            .slice(0, ORIENTATION_LIMIT)
            .map(({ state, pipeline }) => ({ state, pipeline: pipeline?.state })),
        }
      : "unavailable";
    const words = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
    const terms = new Set(words(text));
    // A preceding question may have received its answer after this question arrived.
    const previous = store
      .all<{ message: string; reply: string | null }>(
        `SELECT substr(e.text, 1, 640) AS message,
         (SELECT substr(r.text, 1, 640) FROM messaging_entries r
          WHERE r.grant_id = e.grant_id AND r.request_id = e.id ORDER BY r.seq DESC LIMIT 1) AS reply
       FROM messaging_entries e WHERE e.grant_id = ? AND e.seq < ? AND e.kind IN ('notice', 'question')
       ORDER BY e.seq DESC LIMIT 3`,
        grantId,
        seq,
      )
      .filter(
        ({ message, reply }, index) =>
          (index === 0 && terms.size <= 2) ||
          words(`${message} ${reply ?? ""}`).some((word) => terms.has(word)),
      )
      .reverse();
    return JSON.stringify({ question: text, previous, knowledge, work });
  }

  async function answer(target: Question) {
    const { grantId, requestId, attempt } = target;
    let change: MessagingTransition = { status: "failed", reason: "unavailable" };
    let remaining: "interrupted" | "waiting" | "unresolved" | null = "interrupted";
    let expected = target.state;
    if (target.state === "queued") {
      try {
        const checkAccess = () =>
          withGrant(target, () => {
            if (
              !store.get(
                `SELECT 1 FROM messaging_entries WHERE id = ? AND grant_id = ?
                 AND attempt_id = ? AND answer_state = 'queued'`,
                requestId,
                grantId,
                attempt,
              )
            )
              notFound();
          });
        const output = await agents.answerProjectQuestion(checkAccess, async (send) => {
          await checkAccess();
          const input = await evidence(target);
          return withProject(target, () => {
            grantTransaction(target, () => {
              const claim = store.run(
                `UPDATE messaging_entries SET answer_state = 'running'
                 WHERE id = ? AND grant_id = ? AND attempt_id = ? AND answer_state = 'queued'`,
                requestId,
                grantId,
                attempt,
              );
              if (!claim.changes) notFound();
            });
            expected = "running";
            return send(input);
          });
        });
        const result = parse(Answer, JSON.parse(output), "project answer");
        remaining = result.status === "needs_user" ? "waiting" : null;
        change =
          result.status === "needs_user"
            ? { status: "delivered" }
            : result.status === "declined"
              ? { status: "failed", reason: "declined" }
              : result;
      } catch (error) {
        remaining = error instanceof QuestionInterrupted ? "interrupted" : "unresolved";
      }
    }
    await withGrant(target, () => {
      const current = store.run(
        `UPDATE messaging_entries SET answer_state = ?, settled_at = ?
         WHERE id = ? AND grant_id = ? AND attempt_id = ? AND answer_state = ?`,
        remaining,
        now(),
        requestId,
        grantId,
        attempt,
        expected,
      );
      if (!current.changes) return;
      applyTransition(grantId, requestId, change);
      if (remaining) home.changed();
    });
  }

  const draining = new Set<string>();
  async function drain(grantId: string) {
    if (draining.has(grantId)) return;
    draining.add(grantId);
    try {
      for (;;) {
        const next = store.get<Question>(
          `SELECT e.id AS requestId, e.seq, e.text, e.answer_state AS state, e.attempt_id AS attempt,
                  g.id AS grantId, g.assistant_id AS assistantId, g.project_id AS projectId
           FROM messaging_entries e JOIN messaging_grants g ON g.id = e.grant_id
           WHERE e.grant_id = ? AND e.answer_state IN ('queued', 'running') AND g.ended_at IS NULL
           ORDER BY e.seq LIMIT 1`,
          grantId,
        );
        if (!next) return;
        await answer(next);
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === "message_not_found") return;
      host.log.error("Cannot process a messaging question");
    } finally {
      draining.delete(grantId);
    }
  }

  function startRefresh(target: Refresh) {
    void refresh(target).catch((error) => {
      if (error instanceof ApiError && error.code === "message_not_found") return;
      host.log.error("Cannot process a messaging refresh");
    });
  }

  host.onStarted(() => {
    for (const { grantId } of store.all<{ grantId: string }>(
      `SELECT DISTINCT grant_id AS grantId FROM messaging_entries WHERE answer_state IN ('queued', 'running')`,
    ))
      void drain(grantId);
    const pending = store.all<Refresh>(
      `SELECT e.id AS requestId, e.text AS server, e.refresh_state AS state, e.attempt_id AS attempt,
              g.id AS grantId, g.assistant_id AS assistantId, g.project_id AS projectId
       FROM messaging_entries e JOIN messaging_grants g ON g.id = e.grant_id
       WHERE e.refresh_state IN ('queued', 'running') AND g.ended_at IS NULL`,
    );
    for (const target of pending) startRefresh(target);
  });

  const peer = {
    async submit(source: Source, key: string, input: LocalMessagingSubmit) {
      parse(MessagingRetryKey, key, "Idempotency-Key");
      const message =
        source === LOOPBACK_SOURCE
          ? parse(LocalMessagingSubmit, input, "message")
          : parse(MessagingSubmit, input, "message");
      const { projectId, kind } = message;
      const text = kind === "model_change" ? message.server : message.text;
      const admitted = await withPeer(source, projectId, "submit", (scope) => {
        const { assistantId, grantId } = scope;
        // Check ended grants too: an old retry must not start work under a new grant.
        const prior = store.get<{ id: string; grantId: string; kind: string; text: string }>(
          `SELECT e.id, e.grant_id AS grantId, e.kind, e.text
           FROM messaging_entries e JOIN messaging_grants g ON g.id = e.grant_id
           WHERE g.assistant_id = ? AND g.project_id = ? AND e.author = 'assistant' AND e.retry_key = ?`,
          assistantId,
          projectId,
          key,
        );
        if (prior) {
          if (prior.grantId !== grantId || prior.kind !== kind || prior.text !== text) conflict();
          return receipt(grantId, prior.id);
        }
        const requestId = newId();
        const attempt = newId();
        store.run(
          `INSERT INTO messaging_entries (id, grant_id, author, kind, text, created_at, status, retry_key,
                                           refresh_state, answer_state, attempt_id, sender)
           VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          requestId,
          grantId,
          kind,
          text,
          now(),
          kind === "notice" ? "delivered" : "accepted",
          key,
          kind === "model_change" ? "queued" : null,
          kind === "question" ? "queued" : null,
          kind === "notice" ? null : attempt,
          source === LOOPBACK_SOURCE ? (input.from ?? null) : null,
        );
        if (kind === "question") return { grantId, result: receipt(grantId, requestId) };
        if (kind === "model_change")
          return { ...scope, requestId, attempt, server: text, state: "queued" } as const;
        return receipt(grantId, requestId);
      });
      if ("result" in admitted) {
        void drain(admitted.grantId);
        return admitted.result;
      }
      return "state" in admitted ? refresh(admitted) : admitted;
    },
    async status(source: Source, input: MessagingStatus) {
      const { projectId, requestId } = parse(MessagingStatus, input, "message status");
      return withPeer(source, projectId, "read", ({ grantId }) => receipt(grantId, requestId));
    },
    async replies(source: Source, input: MessagingReplies) {
      const { projectId, requestId, after, limit = 50 } = parse(MessagingReplies, input, "replies");
      return withPeer(source, projectId, "read", ({ grantId }) => {
        receipt(grantId, requestId);
        const cursor =
          after &&
          store.get<{ seq: number }>(
            "SELECT seq FROM messaging_entries WHERE request_id = ? AND id = ?",
            requestId,
            after,
          );
        if (after && !cursor) notFound();
        const replies = store.all<MessagingReply>(
          `SELECT id, author, text, created_at AS createdAt FROM messaging_entries
           WHERE request_id = ? AND grant_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
          requestId,
          grantId,
          cursor ? cursor.seq : 0,
          limit,
        );
        return { replies };
      });
    },
  };
  host.provide(MessagingPeerKey, peer);

  function reply(grantId: string, requestId: string, text: string, key?: string): MessagingReply {
    const author = key ? "user" : "recipient";
    if (key) {
      const prior = store.get<MessagingReply & { requestId: string }>(
        `SELECT id, author, text, created_at AS createdAt, request_id AS requestId
         FROM messaging_entries WHERE author = 'user' AND retry_key = ?`,
        key,
      );
      if (prior) {
        if (prior.requestId !== requestId || prior.text !== text) conflict();
        const { requestId: _, ...result } = prior;
        return result;
      }
    }
    if (problem(requestId)) home.changed();
    const id = newId();
    const createdAt = now();
    store.run(
      `INSERT INTO messaging_entries (id, grant_id, request_id, author, text, created_at, retry_key)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      grantId,
      requestId,
      author,
      text,
      createdAt,
      key ?? null,
    );
    store.run(
      `UPDATE messaging_entries SET status = 'answered', answer_state = NULL
       WHERE id = ? AND kind = 'question' AND status IN ('accepted', 'delivered')`,
      requestId,
    );
    return { id, author, text, createdAt };
  }

  function applyTransition(grantId: string, requestId: string, change: MessagingTransition) {
    if (change.status === "answered") {
      reply(grantId, requestId, change.text);
    } else {
      store.run(
        "UPDATE messaging_entries SET status = ?, reason = ? WHERE id = ?",
        change.status,
        change.status === "failed" ? change.reason : null,
        requestId,
      );
    }
  }

  host.provide(MessagingRecipientKey, async ({ requestId, ...scope }, transition) => {
    const change = { ...parse(MessagingTransition, transition, "recipient transition") };
    return withGrant(scope, ({ grantId }) => {
      const current = receipt(grantId, requestId, true);
      if (current.status === "answered" || current.status === "failed") return current;
      if (change.status === "failed") {
        if (problem(requestId)) home.changed();
        store.run("UPDATE messaging_entries SET answer_state = NULL WHERE id = ?", requestId);
      }
      applyTransition(grantId, requestId, change);
      return receipt(grantId, requestId);
    });
  });

  routes.get("/local-threads", (c) =>
    c.json(
      store.all(
        `SELECT project_id AS projectId, id AS grantId FROM messaging_grants
         WHERE assistant_id = ? AND ended_at IS NULL ORDER BY created_at, id`,
        LOCAL_ASSISTANT_ID,
      ),
    ),
  );

  const thread = "/assistants/:assistantId/projects/:projectId";
  routes.post(`${thread}/home`, async (c) => {
    const target = parse(MessagingThreadTarget, c.req.param(), "thread");
    const key = parse(MessagingRetryKey, c.req.header("idempotency-key"), "Idempotency-Key");
    const input = parseJsonBody(MessagingAction, await c.req.text(), "messaging action");
    const { grantId, requestId, action } = input;
    const retry = await withGrant({ ...target, grantId }, (scope) => {
      const current = problem(requestId);
      if (!current || current.grantId !== grantId || current.attempt !== input.attempt) notFound();
      if ((current.state === "waiting") !== (action === "answer" || action === "decline"))
        throw new ApiError(409, "wrong_action", "This action is not available");
      if (action === "answer") {
        reply(grantId, requestId, input.text, key);
        return;
      }
      home.changed();
      if (action === "retry") {
        const attempt = newId();
        const column = current.kind === "question" ? "answer_state" : "refresh_state";
        store.run(
          `UPDATE messaging_entries SET ${column} = 'queued', attempt_id = ?, status = 'accepted', reason = NULL WHERE id = ?`,
          attempt,
          requestId,
        );
        if (current.kind === "question") return () => void drain(grantId);
        return () =>
          startRefresh({ ...scope, requestId, attempt, server: current.text, state: "queued" });
      }
      store.run(
        "UPDATE messaging_entries SET answer_state = NULL, refresh_state = NULL WHERE id = ?",
        requestId,
      );
      if (action === "decline")
        applyTransition(grantId, requestId, { status: "failed", reason: "declined" });
    });
    retry?.();
    return c.json({ ok: true });
  });
  routes.get(`${thread}/thread`, (c) => {
    const { assistantId, projectId } = parse(MessagingThreadTarget, c.req.param(), "thread");
    const rows = store.all<{
      id: string;
      grantId: string;
      requestId: string | null;
      author: string;
      kind: string | null;
      text: string;
      createdAt: number;
      status: string | null;
      reason: string | null;
      sender: string | null;
    }>(
      `SELECT e.id, e.grant_id AS grantId, e.request_id AS requestId, e.author, e.kind, e.sender,
              e.text, e.created_at AS createdAt, e.status, e.reason
       FROM messaging_entries e JOIN messaging_grants g ON g.id = e.grant_id
       WHERE g.assistant_id = ? AND g.project_id = ? ORDER BY e.seq`,
      assistantId,
      projectId,
    );
    const entries = rows.map(({ requestId, kind, status, reason, sender, ...entry }) =>
      requestId
        ? { ...entry, requestId }
        : { ...entry, kind, status, reason, from: sender ?? undefined },
    );
    return c.json({ entries });
  });
  routes.post(`${thread}/replies`, async (c) => {
    const target = parse(MessagingThreadTarget, c.req.param(), "thread");
    const key = parse(MessagingRetryKey, c.req.header("idempotency-key"), "Idempotency-Key");
    const { grantId, requestId, text } = parseJsonBody(
      MessagingUserReply,
      await c.req.text(),
      "reply",
    );
    const result = await withGrant({ ...target, grantId }, () => {
      receipt(grantId, requestId);
      return reply(grantId, requestId, text, key);
    });
    return c.json(result, 201);
  });
  return peer;
}
