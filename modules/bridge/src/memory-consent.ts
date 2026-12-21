import { createHash } from "node:crypto";
import type { Agents } from "@pi-spore/mod-agents/server";
import type { Memory } from "@pi-spore/mod-memory/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerHost } from "@pi-spore/module-api";
import {
  type BridgeMemoryRequest,
  MEMORY_GLOBAL_TEXT_LIMIT,
  type MemoryScope,
} from "@pi-spore/shared";

export function digest(value: unknown) {
  const json = JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return createHash("sha256").update(json).digest("hex");
}

function instruction(message: string) {
  const save = /^remember (?:this )?for (the project|all projects):([\s\S]+)$/i.exec(message);
  const correct = /^correct (project|global) note ([0-9a-z]{26}):([\s\S]+)$/i.exec(message);
  const forget = /^forget (project|global) note ([0-9a-z]{26})\.?\s*$/i.exec(message);
  const target = (save ?? correct ?? forget)?.[1]?.toLowerCase();
  if (!target) return;
  const scope: MemoryScope =
    target === "global" || target === "all projects" ? "global" : "project";
  const id = (correct ?? forget)?.[2]?.toUpperCase();
  const text = (save?.[2] ?? correct?.[3])?.trim();
  if (!forget && !text) return;
  if (scope === "global" && text && (text.length > MEMORY_GLOBAL_TEXT_LIMIT || /[\r\n]/.test(text)))
    return;
  return {
    action: save ? "save" : correct ? "correct" : "forget",
    scope,
    id,
    text: scope === "global" ? text : undefined,
  };
}

export function memoryConsent(
  { store, newId }: ServerHost,
  agents: Agents,
  workspaces: Workspaces,
  memory: Memory,
) {
  const clear = (chatId: string) => {
    store.run("DELETE FROM bridge_memory_grants WHERE chat_id = ?", chatId);
  };
  agents.beforeDeleteChat(clear);
  agents.addUserPromptHook(async (agent, message) => {
    if (agent.role !== "planner") return;
    clear(agent.id);
    const request = instruction(message);
    if (!request || !agent.active || agents.isClosed(agent.id)) return;
    const { action, scope, id, text } = request;
    const projectId = workspaces.get(agent.workspaceId).projectId;
    const requestId = newId();
    // A later submission can supersede this one while the file is being read.
    store.run(
      "INSERT INTO bridge_memory_grants (chat_id, request_id) VALUES (?, ?)",
      agent.id,
      requestId,
    );
    let version: string | undefined;
    if (id) {
      try {
        version = (await memory.read({ projectId, scope, id })).version;
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return () => `No memory request issued: ${error.message}`;
      }
    }
    return () => {
      const binding = digest([projectId, action, scope, id, version, text]);
      const { changes } = store.run(
        "UPDATE bridge_memory_grants SET binding = ? WHERE request_id = ?",
        binding,
        requestId,
      );
      if (!changes) return;
      return `Memory request: ${JSON.stringify({ requestId, action, scope, id, version })}`;
    };
  });

  return (
    chatId: string,
    projectId: string,
    request: Extract<BridgeMemoryRequest, { requestId: string }>,
  ) => {
    const { action, scope, requestId } = request;
    const binding = digest([
      projectId,
      action,
      scope,
      action === "save" ? undefined : request.id,
      action === "save" ? undefined : request.version,
      "text" in request ? request.text : undefined,
    ]);
    const { changes } = store.run(
      "DELETE FROM bridge_memory_grants WHERE chat_id = ? AND request_id = ? AND binding = ?",
      chatId,
      requestId,
      binding,
    );
    if (!changes) {
      throw new ApiError(
        403,
        "memory_consent",
        "No matching current request. Propose the change on Home instead.",
      );
    }
  };
}
