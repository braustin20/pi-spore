import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { TraitDefinition, WorkerEditor } from "@pi-spore/mod-projects/server";
import { containsCredentialPattern } from "@pi-spore/shared";
import type { WorkerAttempt } from "./native-worker.js";

const refused = () =>
  new Error("Unity MCP is unavailable or stale. Inspect the worktree and editor before retrying.");

export function unityMcp(
  open: NonNullable<TraitDefinition["openWorkerEditor"]>,
  workspaceId: string,
  attempt: WorkerAttempt,
) {
  const { signal, current } = attempt;
  let editor: WorkerEditor | undefined;
  let client: Client | undefined;
  let dir: string | undefined;
  let closing: Promise<void> | undefined;
  let last: string | undefined;
  const check = async () => {
    current();
    signal.throwIfAborted();
    await editor?.check();
    current();
  };
  const close = async () => {
    const owned = editor;
    editor = undefined;
    last = undefined;
    try {
      await client?.close();
    } finally {
      client = undefined;
      try {
        if (dir) await rm(dir, { recursive: true, force: true });
        dir = undefined;
      } finally {
        await owned?.close();
      }
    }
  };
  const dispose = () => (closing ??= close());
  const abort = () => {
    // The Unity module reports a failed close and relinquishes the lease.
    void dispose().catch(() => {});
  };
  return {
    get active() {
      return !!editor;
    },
    check,
    async start() {
      if (editor || closing) throw refused();
      const owned = await open(workspaceId, signal, current);
      editor = owned;
      try {
        await check();
        dir = await mkdtemp(join(tmpdir(), "spore-unity-"));
        await check();
        client = new Client({ name: "spore", version: "1" });
        const transport = new StdioClientTransport({
          command: owned.command,
          args: owned.args,
          cwd: dir,
          stderr: "ignore",
          maxBufferSize: 4 * 1024 * 1024,
        });
        signal.addEventListener("abort", abort, { once: true });
        await client.connect(transport, { signal, timeout: 60000 });
        await check();
      } catch {
        await dispose();
        throw refused();
      }
    },
    async tools() {
      if (!client || !editor) throw refused();
      const tools = [];
      let cursor: string | undefined;
      for (let i = 0; i < 16; i++) {
        await check();
        const result = await client.listTools(cursor ? { cursor } : {}, { signal });
        tools.push(...result.tools);
        cursor = result.nextCursor;
        if (!cursor) return tools;
      }
      throw refused();
    },
    async call(tool: string, args: Record<string, unknown>) {
      await check();
      if (!client || !editor) throw refused();
      return client.callTool({ name: tool, arguments: args }, { signal, timeout: 120000 });
    },
    save(value: unknown) {
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text) > 4 * 1024 * 1024 || containsCredentialPattern(text))
        throw refused();
      last = text;
      return text;
    },
    result() {
      if (!last) throw refused();
      return last;
    },
    async close() {
      signal.removeEventListener("abort", abort);
      await dispose();
      closing = undefined;
    },
  };
}
