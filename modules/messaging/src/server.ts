import { join } from "node:path";
import { HomeItemsKey } from "@pi-spore/mod-attention/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { ApiError, type ServerHost, type ServerModule } from "@pi-spore/module-api";
import {
  CreateMessagingAssistantRequest,
  LOCAL_ASSISTANT_ID,
  type MessagingAssistant,
  parseJsonBody,
  ReplaceMessagingGrantsRequest,
} from "@pi-spore/shared";
import { setupConversations } from "./conversations.js";
import { issueCredential } from "./credential.js";
import { type ListenerTestOptions, setupListeners } from "./listener.js";

export {
  type MessagingLookup,
  MessagingLookupKey,
  type MessagingPeer,
  MessagingPeerKey,
  type MessagingRecipient,
  MessagingRecipientKey,
  type MessagingScope,
} from "./conversations.js";

const MIGRATIONS = [
  `CREATE TABLE messaging_assistants (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    verifier TEXT UNIQUE NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE TABLE messaging_grants (
    id TEXT PRIMARY KEY,
    assistant_id TEXT NOT NULL REFERENCES messaging_assistants(id),
    project_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  CREATE UNIQUE INDEX messaging_current_grant ON messaging_grants (assistant_id, project_id)
    WHERE ended_at IS NULL;
  CREATE TABLE messaging_setup (
    key TEXT PRIMARY KEY,
    request TEXT NOT NULL,
    result TEXT NOT NULL
  )`,
  `CREATE TABLE messaging_entries (
    seq INTEGER PRIMARY KEY,
    id TEXT UNIQUE NOT NULL,
    grant_id TEXT NOT NULL REFERENCES messaging_grants(id),
    request_id TEXT REFERENCES messaging_entries(id),
    author TEXT NOT NULL,
    kind TEXT,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT,
    reason TEXT,
    retry_key TEXT,
    UNIQUE (grant_id, author, retry_key)
  );
  CREATE INDEX messaging_replies ON messaging_entries(request_id, seq);
  CREATE INDEX messaging_history ON messaging_grants(assistant_id, project_id);
  CREATE UNIQUE INDEX messaging_user_keys ON messaging_entries(retry_key) WHERE author = 'user'`,
  `ALTER TABLE messaging_entries ADD COLUMN refresh_state TEXT`,
  `ALTER TABLE messaging_entries ADD COLUMN answer_state TEXT;
   ALTER TABLE messaging_entries ADD COLUMN answer_attempt TEXT;
   CREATE INDEX messaging_answers ON messaging_entries(grant_id, seq)
     WHERE answer_state IN ('queued', 'running')`,
  `ALTER TABLE messaging_entries RENAME COLUMN answer_attempt TO attempt_id;
   UPDATE messaging_entries SET attempt_id = id WHERE refresh_state IS NOT NULL;
   ALTER TABLE messaging_entries ADD COLUMN settled_at INTEGER;
   CREATE INDEX messaging_attention ON messaging_entries(grant_id)
     WHERE answer_state IN ('waiting', 'unresolved', 'interrupted')
        OR refresh_state IN ('unresolved', 'interrupted');
   CREATE VIEW messaging_problems AS
     SELECT g.id AS grantId, g.project_id AS projectId, a.id AS assistantId, a.label AS assistant,
            e.id AS requestId, e.attempt_id AS attempt, COALESCE(e.settled_at, e.created_at) AS at,
            e.kind, e.text, COALESCE(e.answer_state, e.refresh_state) AS state
     FROM messaging_entries e JOIN messaging_grants g ON g.id = e.grant_id
     JOIN messaging_assistants a ON a.id = g.assistant_id
     WHERE g.ended_at IS NULL AND a.revoked_at IS NULL
       AND (e.answer_state IN ('waiting', 'unresolved', 'interrupted')
         OR e.refresh_state IN ('unresolved', 'interrupted'))
       AND NOT EXISTS (SELECT 1 FROM messaging_entries r WHERE r.request_id = e.id AND r.author = 'user')`,
  `ALTER TABLE messaging_entries ADD COLUMN sender TEXT;
   INSERT INTO messaging_assistants (id, label, verifier, created_at)
   VALUES ('${LOCAL_ASSISTANT_ID}', 'Local', '', 0)`,
];

type Change = CreateMessagingAssistantRequest | { id: string; projectIds: string[] | null };

export function createMessagingModule(test?: ListenerTestOptions): ServerModule {
  function setup(host: ServerHost) {
    const { store, routes, newId, now } = host;
    const projects = host.use(ProjectsKey);
    store.migrate("messaging", MIGRATIONS);

    const home = host.use(HomeItemsKey);
    setupListeners(host, setupConversations(host, projects, home), test);

    const credentialFile = (id: string) => join(host.home.root, "messaging", `${id}.token`);
    function metadata(id: string): MessagingAssistant {
      const row = store.get<Pick<MessagingAssistant, "id" | "label" | "createdAt" | "revokedAt">>(
        `SELECT id, label, created_at AS createdAt, revoked_at AS revokedAt
         FROM messaging_assistants WHERE id = ? AND id <> ?`,
        id,
        LOCAL_ASSISTANT_ID,
      );
      if (!row) throw new ApiError(404, "assistant_not_found", "No such messaging assistant");
      const grants = store.all<MessagingAssistant["grants"][number]>(
        `SELECT id, project_id AS projectId FROM messaging_grants
         WHERE assistant_id = ? AND ended_at IS NULL ORDER BY created_at, id`,
        id,
      );
      return { ...row, grants, credentialFile: credentialFile(row.id) };
    }

    async function changeAccess(
      key: string | undefined,
      change: Change,
    ): Promise<MessagingAssistant> {
      if (!key) throw new ApiError(400, "missing_key", "Messaging setup requires Idempotency-Key");
      const wanted = new Set(change.projectIds);
      for (const projectId of wanted) await projects.get(projectId);

      return store.transaction(() => {
        // Core caches after the handler returns. Cover simultaneous retries and a crash before that write.
        const request = JSON.stringify(change);
        const prior = store.get<{ request: string; result: string }>(
          "SELECT request, result FROM messaging_setup WHERE key = ?",
          key,
        );
        if (prior) {
          if (prior.request !== request) {
            throw new ApiError(
              422,
              "idempotency_mismatch",
              "Idempotency-Key already used for another request",
            );
          }
          return JSON.parse(prior.result) as MessagingAssistant;
        }

        const id = "label" in change ? newId() : change.id;
        const at = now();
        if ("label" in change) {
          store.run(
            "INSERT INTO messaging_assistants (id, label, verifier, created_at) VALUES (?, ?, ?, ?)",
            id,
            change.label,
            issueCredential(credentialFile(id)),
            at,
          );
        } else {
          const assistant = metadata(id);
          if (assistant.revokedAt !== null) {
            throw new ApiError(
              409,
              "assistant_revoked",
              "This messaging assistant has been revoked",
            );
          }
          for (const grant of assistant.grants) {
            if (!wanted.delete(grant.projectId)) {
              if (store.get("SELECT 1 FROM messaging_problems WHERE grantId = ?", grant.id))
                home.changed();
              store.run("UPDATE messaging_grants SET ended_at = ? WHERE id = ?", at, grant.id);
            }
          }
          if (change.projectIds === null) {
            store.run("UPDATE messaging_assistants SET revoked_at = ? WHERE id = ?", at, id);
          }
        }
        for (const projectId of wanted) {
          store.run(
            "INSERT INTO messaging_grants (id, assistant_id, project_id, created_at) VALUES (?, ?, ?, ?)",
            newId(),
            id,
            projectId,
            at,
          );
        }
        const result = metadata(id);
        store.run(
          "INSERT INTO messaging_setup VALUES (?, ?, ?)",
          key,
          request,
          JSON.stringify(result),
        );
        return result;
      });
    }

    routes.get("/assistants", (c) => {
      const rows = store.all<{ id: string }>(
        "SELECT id FROM messaging_assistants WHERE id <> ? ORDER BY created_at, id",
        LOCAL_ASSISTANT_ID,
      );
      return c.json({ assistants: rows.map(({ id }) => metadata(id)) });
    });
    routes.post("/assistants", async (c) => {
      const body = parseJsonBody(
        CreateMessagingAssistantRequest,
        await c.req.text(),
        "create assistant",
      );
      return c.json(await changeAccess(c.req.header("idempotency-key"), body), 201);
    });
    routes.put("/assistants/:id/grants", async (c) => {
      const { projectIds } = parseJsonBody(
        ReplaceMessagingGrantsRequest,
        await c.req.text(),
        "replace grants",
      );
      return c.json(
        await changeAccess(c.req.header("idempotency-key"), { id: c.req.param("id"), projectIds }),
      );
    });
    routes.delete("/assistants/:id", async (c) => {
      return c.json(
        await changeAccess(c.req.header("idempotency-key"), {
          id: c.req.param("id"),
          projectIds: null,
        }),
      );
    });
  }
  return {
    id: "messaging",
    requires: ["projects", "agents", "memory", "workspaces", "attention"],
    core: false,
    setup,
  };
}

export const messagingModule = createMessagingModule();
