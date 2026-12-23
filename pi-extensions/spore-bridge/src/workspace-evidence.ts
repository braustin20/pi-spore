import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  FindWorkspaces,
  FoundWorkspaces,
  ListWorkspaceArtifacts,
  ReadWorkspaceArtifact,
  WorkspaceArtifact,
  WorkspaceArtifacts,
} from "@pi-spore/shared";
import type { TSchema } from "typebox";
import type { BridgeClient } from "./client.js";

const text = (value: unknown) => ({ type: "text" as const, text: JSON.stringify(value) });

export function registerWorkspaceEvidence(
  pi: ExtensionAPI,
  client: BridgeClient,
  evidenceKey: string | undefined,
) {
  function get<S extends TSchema>(schema: S, route: string, params: unknown, signal?: AbortSignal) {
    if (!evidenceKey) throw new Error("Missing PI_SPORE_EVIDENCE_KEY; restart the planner");
    const query = new URLSearchParams({ input: JSON.stringify(params) });
    return client.call(schema, `workspace-evidence/${route}?${query}`, {
      evidenceKey,
      ...(signal ? { signal } : {}),
    });
  }

  pi.registerTool({
    name: "find_workspaces",
    label: "Find workspaces",
    description:
      "Find retained workspaces of this project by name or ID substring and state. Continue with offset = nextOffset.",
    promptSnippet: "Find this project's active, parked or archived workspaces",
    parameters: FindWorkspaces,
    async execute(_id, params, signal) {
      const page = await get(FoundWorkspaces, "workspaces", params, signal);
      return { content: [text(page)], details: undefined };
    },
  });
  pi.registerTool({
    name: "workspace_artifacts_list",
    label: "List workspace artifacts",
    description:
      "List one project workspace's retained artifacts by relative path. Continue with offset = nextOffset. Omitted files are not available as evidence.",
    promptSnippet: "List artifacts of one workspace by ID",
    parameters: ListWorkspaceArtifacts,
    async execute(_id, params, signal) {
      const page = await get(WorkspaceArtifacts, "artifacts", params, signal);
      return { content: [text(page)], details: undefined };
    },
  });
  pi.registerTool({
    name: "workspace_artifacts_read",
    label: "Read workspace artifact",
    description:
      "Read one relative artifact path as UTF-8 text or a PNG, JPEG, GIF or WebP image (up to 3 MiB). Continue text with offset = nextOffset (UTF-16 units) and the same sha256 to detect changes.",
    promptSnippet: "Read a selected workspace's text artifact or image",
    parameters: ReadWorkspaceArtifact,
    async execute(_id, params, signal) {
      const file = await get(WorkspaceArtifact, "file", params, signal);
      if ("image" in file) {
        const { image, ...source } = file;
        return {
          content: [text(source), { type: "image" as const, ...image }],
          details: undefined,
        };
      }
      return { content: [text(file)], details: undefined };
    },
  });
}
