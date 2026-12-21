import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  CorrectMemoryRequest,
  CreateMemoryRequest,
  ForgetMemoryRequest,
  MemoryId,
  type MemoryList,
  type MemoryOwner,
  type MemoryReceipt,
  MemoryScope,
  parse,
  parseJsonBody,
} from "@pi-spore/shared";
import type { Context, Env } from "hono";
import { type Memory, type MemoryChange, MemoryKey, type MemoryTarget } from "./contract.js";
import { listNotes, loadNote, removeNote, saveNote } from "./files.js";

export * from "./contract.js";

export const memoryModule: ServerModule = {
  id: "memory",
  requires: ["projects"],
  core: true,
  setup(host) {
    const projects = host.use(ProjectsKey);
    const home = host.home.root;
    const ownerOf = async (projectId: string, scope: MemoryScope): Promise<MemoryOwner> => {
      await projects.get(parse(MemoryId, projectId, "project ID"));
      return scope === "project" ? { scope, projectId } : { scope };
    };
    const listeners: ((change: MemoryChange) => void)[] = [];
    let pending: Promise<unknown> = Promise.resolve();
    const mutate = (action: MemoryChange["action"], run: () => Promise<MemoryReceipt>) => {
      const result = pending.then(run);
      pending = result.catch(() => undefined);
      return result.then((receipt) => {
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
    };

    const current = async (target: MemoryTarget, version: string) => {
      const note = await memory.read(target);
      if (note.version !== version) {
        throw new ApiError(409, "memory_changed", "The note changed. Review the latest version.");
      }
      return note;
    };

    const memory: Memory = {
      async list(projectId) {
        const result: MemoryList = { notes: [], errors: [] };
        await listNotes(home, await ownerOf(projectId, "project"), result);
        await listNotes(home, { scope: "global" }, result);
        return result;
      },
      async read({ projectId, scope, id }) {
        return loadNote(home, await ownerOf(projectId, scope), id);
      },
      create: (projectId, { scope, title, body, conditions }) =>
        mutate("create", async () => {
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
              source: { kind: "user", reference: "Workbench" },
              status: "user-confirmed",
              revision: 1,
              createdAt: now,
              updatedAt: now,
            },
            body,
            "create",
          );
        }),
      correct: (target, { version, title, body, conditions }) =>
        mutate("correct", async () => {
          const { body: _body, version: _version, ...metadata } = await current(target, version);
          if (metadata.revision === Number.MAX_SAFE_INTEGER) {
            throw new ApiError(409, "revision_limit", "Cannot increment this note's revision");
          }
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
      forget: (target, { version }) =>
        mutate("forget", async () => {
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
