import { createHash } from "node:crypto";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  CorrectMemoryRequest,
  CreateMemoryRequest,
  ForgetMemoryRequest,
  KnowledgeDocumentRequest,
  KnowledgeQuery,
  MemoryId,
  type MemoryList,
  type MemoryMetadata,
  type MemoryOwner,
  MemoryReceipt,
  MemoryScope,
  parse,
  parseJsonBody,
} from "@pi-spore/shared";
import type { Context, Env } from "hono";
import {
  type Memory,
  type MemoryChange,
  type MemoryDirection,
  MemoryKey,
  type MemoryLesson,
  type MemoryTarget,
} from "./contract.js";
import { inspectDocument } from "./documents.js";
import { listNotes, loadNote, recipientNote, removeNote, saveNote } from "./files.js";
import { notePassage, search } from "./knowledge.js";

export * from "./contract.js";

function human(source?: MemoryDirection["source"]) {
  if (!source) return { kind: "user", reference: "Workbench" };
  const reference =
    source.kind === "request"
      ? `Chat ${source.chatId}, request ${source.requestId}`
      : `Home approval ${source.approvalId}`;
  return { kind: "user", reference };
}

function attribution(
  scope: MemoryScope,
  source?: MemoryDirection["source"] | MemoryLesson["source"],
): Pick<MemoryMetadata, "source" | "status"> {
  if (!source || source.kind === "request" || source.kind === "approval") {
    return { status: "user-confirmed", source: human(source) };
  }
  if (scope !== "project") {
    throw new ApiError(400, "memory_scope", "Lessons belong to one project");
  }
  if (source.kind === "report") {
    return {
      status: "reported",
      source: { kind: "Worker report", reference: `Run ${source.runId}, turn ${source.turnId}` },
    };
  }
  return {
    status: "verified",
    source: {
      kind: "Planner check",
      reference: `Chat ${source.chatId}, ${source.citation}`,
      evidence: source.explanation,
    },
  };
}

export const memoryModule: ServerModule = {
  id: "memory",
  requires: ["projects"],
  core: true,
  setup(host) {
    const { store } = host;
    store.migrate("memory", [
      `CREATE TABLE memory_operations (
        key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        receipt TEXT
      )`,
    ]);
    const projects = host.use(ProjectsKey);
    const home = host.home.root;
    const project = (id: string) => projects.get(parse(MemoryId, id, "project ID"));
    const ownerOf = async (projectId: string, scope: MemoryScope): Promise<MemoryOwner> => {
      await project(projectId);
      return scope === "project" ? { scope, projectId } : { scope };
    };
    const listeners: ((change: MemoryChange) => void)[] = [];
    let pending: Promise<unknown> = Promise.resolve();
    const mutate = (
      action: MemoryChange["action"],
      operation: MemoryDirection | MemoryLesson | undefined,
      request: unknown,
      run: () => Promise<MemoryReceipt>,
    ) => {
      const result = pending.then(async () => {
        if (operation) {
          const { key, source } = operation;
          const hash = createHash("sha256")
            .update(JSON.stringify([action, source, request]))
            .digest("hex");
          const prior = store.get<{ request_hash: string; receipt: string | null }>(
            "SELECT request_hash, receipt FROM memory_operations WHERE key = ?",
            key,
          );
          if (prior) {
            if (prior.request_hash !== hash) {
              throw new ApiError(422, "idempotency_mismatch", "Memory operation key already used");
            }
            if (prior.receipt === null) {
              throw new ApiError(
                409,
                "memory_uncertain",
                "Check Memory before requesting a new change",
              );
            }
            return parseJsonBody(MemoryReceipt, prior.receipt, "memory receipt");
          }
          // Publication can succeed even if the server stops before it records the receipt.
          store.run("INSERT INTO memory_operations (key, request_hash) VALUES (?, ?)", key, hash);
        }
        const receipt = await run();
        if (operation) {
          store.run(
            "UPDATE memory_operations SET receipt = ? WHERE key = ?",
            JSON.stringify(receipt),
            operation.key,
          );
        }
        const { owner, id, revision } = receipt;
        for (const listener of listeners) {
          try {
            listener({ action, owner, id, revision });
          } catch {
            host.log.warn("Memory change listener failed");
          }
        }
        return receipt;
      });
      pending = result.catch(() => undefined);
      return result;
    };

    const current = async (target: MemoryTarget, version: string) => {
      const note = await memory.read(target);
      if (note.version !== version) {
        throw new ApiError(409, "memory_changed", "The note changed. Review the latest version.");
      }
      return note;
    };

    const memory: Memory = {
      async search(projectId, input) {
        return search(
          host.exec,
          home,
          await project(projectId),
          parse(KnowledgeQuery, input, "knowledge query"),
        );
      },
      async projectEvidence(projectId, query) {
        const {
          matches,
          docs,
          project: notes,
          omitted,
        } = await search(host.exec, home, await project(projectId), { query }, false);
        return {
          partial: omitted || docs !== "complete" || notes !== "complete",
          matches: matches.map((hit) => {
            const { kind, text, clipped } = hit;
            if (kind === "document") return { kind, text, clipped };
            const { title, conditions, status } = hit;
            return { kind, title, conditions, status, text, clipped };
          }),
        };
      },
      async inspectDocument(projectId, input) {
        return inspectDocument(
          host.exec,
          await project(projectId),
          parse(KnowledgeDocumentRequest, input, "document request"),
        );
      },
      async list(projectId) {
        const result: MemoryList = { notes: [], errors: [] };
        await listNotes(home, await ownerOf(projectId, "project"), result);
        await listNotes(home, { scope: "global" }, result);
        return result;
      },
      async read({ projectId, scope, id }) {
        return loadNote(home, await ownerOf(projectId, scope), id);
      },
      async passage({ projectId, scope, id }) {
        const owner = await ownerOf(projectId, scope);
        for (;;) {
          const writer = pending;
          await writer;
          const note = await recipientNote(home, owner, id);
          if (pending === writer) return note && notePassage(note);
        }
      },
      create: (projectId, input, operation) =>
        mutate("create", operation, [projectId, input], async () => {
          const { scope, title, body, conditions } = input;
          const owner = await ownerOf(projectId, scope);
          const now = host.now();
          return saveNote(
            home,
            {
              format: 1,
              owner,
              id: host.newId(),
              title,
              conditions,
              ...attribution(scope, operation?.source),
              revision: 1,
              createdAt: now,
              updatedAt: now,
            },
            body,
            "create",
          );
        }),
      correct: (target, input, operation) =>
        mutate("correct", operation, [target, input], async () => {
          const { version, title, body, conditions } = input;
          const { body: _body, version: _version, ...metadata } = await current(target, version);
          if (metadata.revision === Number.MAX_SAFE_INTEGER) {
            throw new ApiError(409, "revision_limit", "Cannot increment this note's revision");
          }
          if (operation) metadata.correctedBy = human(operation.source);
          else delete metadata.correctedBy;
          const now = host.now();
          return saveNote(
            home,
            {
              ...metadata,
              title,
              conditions,
              status: "user-confirmed",
              revision: metadata.revision + 1,
              updatedAt: now,
              correctedAt: now,
            },
            body,
            "correct",
          );
        }),
      forget: (target, input, operation) =>
        mutate("forget", operation, [target, input], async () => {
          const { version } = input;
          const note = await current(target, version);
          await removeNote(home, note);
          return { owner: note.owner, id: note.id, revision: note.revision, version };
        }),
      onChange(listener) {
        listeners.push(listener);
      },
    };
    host.provide(MemoryKey, memory);

    const collection = "/projects/:projectId";
    const item = `${collection}/:scope/:id`;
    const target = (c: Context<Env, typeof item>): MemoryTarget => ({
      projectId: c.req.param("projectId"),
      scope: parse(MemoryScope, c.req.param("scope"), "memory scope"),
      id: c.req.param("id"),
    });
    host.routes.use("*", async (c, next) => {
      c.header("Cache-Control", "no-store");
      await next();
    });
    host.routes.get(collection, async (c) => c.json(await memory.list(c.req.param("projectId"))));
    host.routes.get(item, async (c) => c.json(await memory.read(target(c))));
    host.routes.post(collection, async (c) => {
      const request = parseJsonBody(CreateMemoryRequest, await c.req.text(), "new memory note");
      return c.json(await memory.create(c.req.param("projectId"), request), 201);
    });
    host.routes.put(item, async (c) => {
      const request = parseJsonBody(CorrectMemoryRequest, await c.req.text(), "memory correction");
      return c.json(await memory.correct(target(c), request));
    });
    host.routes.delete(item, async (c) => {
      const request = parseJsonBody(ForgetMemoryRequest, await c.req.text(), "forget memory note");
      return c.json(await memory.forget(target(c), request));
    });
  },
};
