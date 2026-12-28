import { ApiError, type ServerHost } from "@pi-spore/module-api";
import { ChatTasks, type ChatTasksSnapshot, parseJsonBody } from "@pi-spore/shared";

const TOPIC = "agent-tasks:";

type LaneLookup = (workspaceId: string, laneId: string) => { workspaceId?: string } | undefined;

export interface TaskLists {
  read(agentId: string): ChatTasks;
  replace(agentId: string, list: ChatTasks): void;
  /** A lane of this coordinator workspace, possibly still waiting for its own workspace. */
  setLaneLookup(lookup: LaneLookup): void;
  laneChanged(workspaceId: string, laneId: string): void;
}

export function registerTaskLists(host: ServerHost): TaskLists {
  let lookup: LaneLookup | undefined;
  const load = (agentId: string) => {
    const row = host.store.get<{ workspace_id: string; tasks: string | null }>(
      "SELECT workspace_id, tasks FROM agents_agents WHERE id = ?",
      agentId,
    );
    if (!row) throw new ApiError(404, "agent_not_found", `No agent ${agentId}`);
    const list: ChatTasks = row.tasks
      ? parseJsonBody(ChatTasks, row.tasks, "chat tasks")
      : { tasks: [] };
    return { workspaceId: row.workspace_id, list };
  };
  const resolve = (
    agentId: string,
    workspaceId: string,
    list: ChatTasks,
    writing = false,
  ): ChatTasksSnapshot => ({
    agentId,
    ...list,
    tasks: list.tasks.map((task) => {
      if (!task.laneId) return task;
      const lane = lookup?.(workspaceId, task.laneId);
      if (!lane && writing)
        throw new ApiError(400, "invalid_lane", "Use a lane id from this chat's run");
      return lane?.workspaceId ? { ...task, workspaceId: lane.workspaceId } : task;
    }),
  });
  const snapshot = (agentId: string) => {
    const { workspaceId, list } = load(agentId);
    return resolve(agentId, workspaceId, list);
  };
  host.events.onSubscribe(TOPIC, (topic) => [snapshot(topic.slice(TOPIC.length))]);
  host.routes.get("/:id/tasks", (c) => c.json(snapshot(c.req.param("id"))));

  return {
    read: (id) => load(id).list,
    replace(agentId, list) {
      if (!list.tasks.length && list.activity !== undefined)
        throw new ApiError(400, "empty_tasks", "Clear tasks with an empty array and no activity");
      const event = resolve(agentId, load(agentId).workspaceId, list, true);
      host.store.run(
        "UPDATE agents_agents SET tasks = ? WHERE id = ?",
        list.tasks.length ? JSON.stringify(list) : null,
        agentId,
      );
      host.events.publish(TOPIC + agentId, event);
    },
    setLaneLookup(fn) {
      if (lookup) throw new Error("Task lane lookup already registered");
      lookup = fn;
    },
    laneChanged(workspaceId, laneId) {
      // An earlier coordinator may still be open as history when a lane starts.
      const chats = host.store.all<{ id: string }>(
        "SELECT id FROM agents_agents WHERE workspace_id = ? AND tasks IS NOT NULL",
        workspaceId,
      );
      for (const { id } of chats) {
        const { list } = load(id);
        if (list.tasks.some((task) => task.laneId === laneId))
          host.events.publish(TOPIC + id, resolve(id, workspaceId, list));
      }
    },
  };
}
