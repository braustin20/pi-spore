import type { Lane, Project, Run, Workspace } from "@pi-spore/shared";
import {
  type NavigationLane,
  type NavigationProject,
  type NavigationRuns,
  type NavigationWorkspace,
  projectAgentHref,
  type WorkspaceStatus,
  workspaceDestinationHref,
} from "./web-contract.js";

const workspaceHref = (id: string) => `#/workspaces/${encodeURIComponent(id)}`;

function laneStatus(
  lane: Lane,
  state: WorkspaceStatus,
  status: WorkspaceStatus | undefined,
  asking: boolean,
): WorkspaceStatus {
  if (status?.wait === "user") return status;
  if (lane.state !== "running") return state;
  if (lane.blocked) return { text: "Blocked", tone: "fail" };
  if (asking) return { text: "Waiting for coordinator", tone: "neutral", wait: "agent" };
  return status && status.tone !== "neutral" ? status : state;
}

export function navigation(
  projects: readonly Project[],
  workspaces: readonly Workspace[],
  statuses: ReadonlyMap<string, WorkspaceStatus>,
  source: NavigationRuns | undefined,
): readonly NavigationProject[] {
  const active = workspaces.filter((workspace) => workspace.state === "active");
  const byId = new Map(active.map((workspace) => [workspace.id, workspace]));
  const coordinators = new Map<string, { run: Run; lanes: NavigationLane[] }>();
  const nested = new Set<string>();
  source?.runs?.forEach((run) => {
    const parent = byId.get(run.workspaceId);
    if (!parent || parent.planner || parent.projectId !== run.projectId) return;
    const asking = new Set(run.questions.filter((q) => q.state === "open").map((q) => q.laneId));
    const lanes = run.lanes.map((lane) => {
      const child = lane.workspaceId && byId.get(lane.workspaceId);
      const workspace =
        child && !child.planner && child.projectId === run.projectId ? child : undefined;
      if (workspace) nested.add(workspace.id);
      const status = workspace && statuses.get(workspace.id);
      const label = laneStatus(lane, source.states[lane.state], status, asking.has(lane.id));
      return {
        lane,
        workspace,
        status: status?.chats ? { ...label, chats: status.chats } : label,
        href: workspace
          ? workspaceHref(workspace.id)
          : workspaceDestinationHref({ workspaceId: parent.id, tab: "run" }),
      };
    });
    coordinators.set(parent.id, { run, lanes });
  });

  const byProject = Map.groupBy(active, (workspace) => workspace.projectId);
  return projects.map((project) => {
    let status: WorkspaceStatus | undefined;
    const rows: NavigationWorkspace[] = [];
    for (const workspace of byProject.get(project.id) ?? []) {
      if (workspace.planner) {
        status = statuses.get(workspace.id);
      } else if (!nested.has(workspace.id)) {
        const coordinator = coordinators.get(workspace.id);
        rows.push({
          workspace,
          status: statuses.get(workspace.id),
          href: workspaceHref(workspace.id),
          run: coordinator?.run,
          lanes: coordinator?.lanes ?? [],
        });
      }
    }
    rows.sort((a, b) => b.workspace.updatedAt - a.workspace.updatedAt);
    return { project, status, href: projectAgentHref(project.id), workspaces: rows };
  });
}
