import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import type { BridgeClient, BridgeEnv } from "./client.js";

const ProjectStatusAnswer = Type.Object({
  status: Type.Object({ projectId: Type.String() }),
});
const text = (value: string) => [{ type: "text" as const, text: value }];

export function registerProjectStatusTool(
  pi: ExtensionAPI,
  client: BridgeClient,
  env: BridgeEnv,
): void {
  if (env.chatKind !== "planner" || env.helper) return;
  pi.registerTool({
    name: "project_status",
    label: "Project status",
    description:
      "Read this project's current local work status as compact JSON: active cards and direct blockers, workspaces, cached pull requests, open decisions, omissions, partial/stale/unavailable markers, and whether docs/index.md exists. Use knowledge_read to check document eligibility. This tool changes nothing and never refreshes pull requests from the network.",
    promptSnippet: "Read current project status as JSON",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      const { status } = await client.call(ProjectStatusAnswer, "project-status", {
        ...(signal ? { signal } : {}),
      });
      return { content: text(JSON.stringify(status)), details: status };
    },
  });
}
