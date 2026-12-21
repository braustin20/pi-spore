import type { Projects } from "@pi-spore/mod-projects/server";
import { ApiError, defineInterface, type ServerHost } from "@pi-spore/module-api";
import {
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
  parse,
  parseJsonBody,
} from "@pi-spore/shared";
import { verifier } from "./credential.js";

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

export function setupConversations(host: ServerHost, projects: Projects): MessagingPeer {
  const { store, routes, newId, now } = host;

  function lookup(bearer: string, projectId: string) {
    return store.get<MessagingScope>(
      `SELECT a.id AS assistantId, g.project_id AS projectId, g.id AS grantId
       FROM messaging_assistants a JOIN messaging_grants g ON g.assistant_id = a.id
       WHERE a.verifier = ? AND a.revoked_at IS NULL AND g.project_id = ? AND g.ended_at IS NULL`,
      verifier(bearer),
      projectId,
    );
  }

  // Projects.get reads the row before awaiting trait detection. Retry if removal raced that read.
  let removals = 0;
  projects.addRemovalGuard(() => {
    removals++;
  });
  async function withGrant<T>(
    scope: MessagingScope | undefined,
    run: (scope: MessagingScope) => T,
    denied: () => T = notFound,
  ): Promise<T> {
    if (!scope) return denied();
    let before: number;
    do {
      before = removals;
      try {
        await projects.get(scope.projectId);
      } catch (error) {
        if (error instanceof ApiError && error.code === "project_not_found") return denied();
        throw new ApiError(503, "project_unavailable", "Cannot check messaging access");
      }
    } while (before !== removals);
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

  const peer: MessagingPeer = {
    async submit(bearer, key, input) {
      parse(MessagingRetryKey, key, "Idempotency-Key");
      const { projectId, kind, text } = parse(MessagingSubmit, input, "message");
      return withGrant(lookup(bearer, projectId), ({ assistantId, grantId }) => {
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
        store.run(
          `INSERT INTO messaging_entries (id, grant_id, author, kind, text, created_at, status, retry_key)
           VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?)`,
          requestId,
          grantId,
          kind,
          text,
          now(),
          kind === "notice" ? "delivered" : "accepted",
          key,
        );
        return receipt(grantId, requestId);
      });
    },
    async status(bearer, input) {
      const { projectId, requestId } = parse(MessagingStatus, input, "message status");
      return withGrant(lookup(bearer, projectId), ({ grantId }) => receipt(grantId, requestId));
    },
    async replies(bearer, input) {
      const { projectId, requestId, after, limit = 50 } = parse(MessagingReplies, input, "replies");
      return withGrant(lookup(bearer, projectId), ({ grantId }) => {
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
      `UPDATE messaging_entries SET status = 'answered'
       WHERE id = ? AND kind = 'question' AND status IN ('accepted', 'delivered')`,
      requestId,
    );
    return { id, author, text, createdAt };
  }

  host.provide(MessagingRecipientKey, async ({ requestId, ...scope }, transition) => {
    const change = { ...parse(MessagingTransition, transition, "recipient transition") };
    return withGrant(scope, ({ grantId }) => {
      const current = receipt(grantId, requestId, true);
      if (current.status === "answered" || current.status === "failed") return current;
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
      return receipt(grantId, requestId);
    });
  });

  const thread = "/assistants/:assistantId/projects/:projectId";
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
    }>(
      `SELECT e.id, e.grant_id AS grantId, e.request_id AS requestId, e.author, e.kind,
              e.text, e.created_at AS createdAt, e.status, e.reason
       FROM messaging_entries e JOIN messaging_grants g ON g.id = e.grant_id
       WHERE g.assistant_id = ? AND g.project_id = ? ORDER BY e.seq`,
      assistantId,
      projectId,
    );
    const entries = rows.map(({ requestId, kind, status, reason, ...entry }) =>
      requestId ? { ...entry, requestId } : { ...entry, kind, status, reason },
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
