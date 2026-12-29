import { Client, type Transport } from "@modelcontextprotocol/client";
import type { Workbench } from "@pi-spore/mod-agents/server";
import extension from "@pi-spore/spore-bridge/extension";
import type { WorkbenchTool } from "@pi-spore/spore-bridge/workbench";
import { vi } from "vitest";

export async function connect(wire: Workbench) {
  const client = new Client({ name: "synthetic", version: "1" });
  let last = "";
  const transport: Transport = {
    async start() {},
    async close() {
      this.onclose?.();
    },
    async send(request) {
      last = JSON.stringify(request);
      const result = await wire(last);
      if (result) this.onmessage?.(JSON.parse(result));
    },
  };
  await client.connect(transport);
  const { tools } = await client.listTools();
  return {
    instructions: client.getInstructions(),
    names: tools.map((tool) => tool.name).sort(),
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }),
    replay: async () => JSON.parse(String(await wire(last))),
  };
}

export function piTools(env: Record<string, string>) {
  const tools = new Map<string, WorkbenchTool>();
  try {
    for (const key of [
      "URL",
      "TOKEN",
      "SERVER_PID",
      "CHAT_KIND",
      "STAGE_ROLE",
      "RUN_ROLE",
      "RUN_ID",
      "EVIDENCE_KEY",
    ]) {
      const name = `PI_SPORE_${key}`;
      vi.stubEnv(name, env[name]);
    }
    extension({
      registerTool: (tool: WorkbenchTool) => tools.set(tool.name, tool),
      on() {},
      events: { on() {} },
    } as unknown as Parameters<typeof extension>[0]);
  } finally {
    vi.unstubAllEnvs();
  }
  let seq = 0;
  return {
    names: [...tools.keys()].sort(),
    async call(name: string, args: Record<string, unknown> = {}, id = `pi-${++seq}`) {
      const tool = tools.get(name);
      if (!tool) throw new Error("Not registered");
      return tool.execute(id, args, undefined, undefined);
    },
  };
}
