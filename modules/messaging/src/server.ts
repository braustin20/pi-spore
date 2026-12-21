import { join } from "node:path";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { ApiError, defineInterface, type ServerModule } from "@pi-spore/module-api";
import {
  CreateMessagingAssistantRequest,
  type MessagingAssistant,
  parseJsonBody,
  ReplaceMessagingGrantsRequest,
} from "@pi-spore/shared";
import { issueCredential, verifier } from "./credential.js";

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
];

type Change = CreateMessagingAssistantRequest | { id: string; projectIds: string[] | null };

export const messagingModule: ServerModule = {
  id: "messaging",
  requires: ["projects"],
  core: false,
  setup(host) {
    const { store, routes, newId, now } = host;
    const projects = host.use(ProjectsKey);
    store.migrate("messaging", MIGRATIONS);

    host.provide(MessagingLookupKey, async (bearer, projectId) => {
      const scope = store.get<MessagingScope>(
        `SELECT a.id AS assistantId, g.project_id AS projectId, g.id AS grantId
         FROM messaging_assistants a JOIN messaging_grants g ON g.assistant_id = a.id
         WHERE a.verifier = ? AND a.revoked_at IS NULL AND g.project_id = ? AND g.ended_at IS NULL`,
        verifier(bearer),
        projectId,
      );
      if (!scope) return undefined;
      try {
        await projects.get(projectId);
      } catch (error) {
        if (error instanceof ApiError && error.code === "project_not_found") return undefined;
        throw error;
      }
      // Access may have changed during the project read. A regrant cannot revive this grant.
      return store.get(
        "SELECT 1 FROM messaging_grants WHERE id = ? AND ended_at IS NULL",
        scope.grantId,
      )
        ? scope
        : undefined;
    });

    const credentialFile = (id: string) => join(host.home.root, "messaging", `${id}.token`);
    function metadata(id: string): MessagingAssistant {
      const row = store.get<Pick<MessagingAssistant, "id" | "label" | "createdAt" | "revokedAt">>(
        `SELECT id, label, created_at AS createdAt, revoked_at AS revokedAt
         FROM messaging_assistants WHERE id = ?`,
        id,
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
          if (change.projectIds === null) {
            store.run("UPDATE messaging_assistants SET revoked_at = ? WHERE id = ?", at, id);
          }
          for (const grant of assistant.grants) {
            if (!wanted.delete(grant.projectId)) {
              store.run("UPDATE messaging_grants SET ended_at = ? WHERE id = ?", at, grant.id);
            }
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
        "SELECT id FROM messaging_assistants ORDER BY created_at, id",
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
  },
};
