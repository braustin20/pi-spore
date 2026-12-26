import { type ApiClient, defineInterface } from "@pi-spore/module-api";
import type {
  CreateWorkspaceRequest,
  CreateWorkspaceResponse,
  Lane,
  Project,
  Run,
  Workspace,
} from "@pi-spore/shared";
import type { Tone } from "@pi-spore/ui";
import type { LucideIcon } from "lucide-react";
import type { ComponentType, ReactNode, RefObject } from "react";

/**
 * A section another web module adds to the workspace's right column, such as Actions or Unity. It renders its own
 * `CollapsibleSection`, so it can render nothing when it does not apply (Unity on a non-Unity project). It is
 * mounted while the Details tab is open, and again for each workspace.
 */
export interface WorkspacePanel {
  id: string;
  /** Lower comes first. */
  order: number;
  component: ComponentType<{
    workspace: Workspace;
    /**
     * The panel calls it when its first load ends, with data or with an error. The Details tab shows a spinner
     * until every panel has. A call from an earlier mount of the panel changes nothing.
     */
    onLoaded: () => void;
  }>;
}

/**
 * A tab another web module adds to the right column's tab bar, after Details, such as Terminals. Its component is
 * mounted only while the tab is open, and again for each workspace.
 */
export interface WorkspaceTab {
  id: string;
  title: string;
  /** Lower comes first. */
  order: number;
  /** The column widens while this tab is open, for content such as a terminal. */
  wide?: boolean;
  component: ComponentType<{
    workspace: Workspace;
    target?: WorkspaceTarget | undefined;
    chatId?: string | undefined;
  }>;
}

/** A record within a workspace destination. Pipeline ids here are execution ids, not definition ids. */
export interface WorkspaceTarget {
  runId?: string;
  turnId?: string;
  /** The one-based position of a finding in the turn's report. */
  finding?: number;
  /** A gate stage name and, when known, its one-based round. */
  gate?: string;
  round?: number;
  /** Set only while reading an untrusted route with a malformed numeric target. */
  invalid?: boolean;
}

export interface WorkspaceDestination extends WorkspaceTarget {
  workspaceId: string;
  tab: string;
  /** Keep this chat in the middle pane, and as the phone sheet's fallback destination. */
  chatId?: string | undefined;
}

export function workspaceDestinationHref(destination: WorkspaceDestination): string {
  const workspace = encodeURIComponent(destination.workspaceId);
  const path = destination.chatId
    ? `/workspaces/${workspace}/chats/${encodeURIComponent(destination.chatId)}`
    : `/workspaces/${workspace}`;
  const query = new URLSearchParams({ pane: destination.tab });
  if (destination.runId !== undefined) query.set("run", destination.runId);
  if (destination.turnId !== undefined) query.set("turn", destination.turnId);
  if (destination.finding !== undefined) query.set("finding", String(destination.finding));
  if (destination.gate !== undefined) query.set("gate", destination.gate);
  if (destination.round !== undefined) query.set("round", String(destination.round));
  return `#${path}?${query.toString()}`;
}

export function readWorkspaceTarget(hash: string): {
  tab?: string | undefined;
  target?: WorkspaceTarget | undefined;
} {
  const at = hash.indexOf("?");
  if (at < 0) return {};
  const query = new URLSearchParams(hash.slice(at + 1));
  const tab = query.get("pane") || undefined;
  const target: WorkspaceTarget = {};
  let invalid = false;
  if (query.has("run")) target.runId = query.get("run") ?? "";
  if (query.has("turn")) target.turnId = query.get("turn") ?? "";
  if (query.has("gate")) target.gate = query.get("gate") ?? "";
  for (const key of ["finding", "round"] as const) {
    const raw = query.get(key);
    if (raw === null) continue;
    const value = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value)) {
      invalid = true;
      continue;
    }
    target[key] = value;
  }
  if (invalid) target.invalid = true;
  if (Object.keys(target).length === 0) return { tab };
  return { tab, target };
}

/** One open chat of a workspace, as a link under its list row. */
export interface WorkspaceChat {
  id: string;
  label: string;
  /** What kind of chat it is; the link's tooltip. */
  hint: string;
  icon: LucideIcon;
  working: boolean;
}

/** One line of live state for a workspace row, such as the agent's status. */
export interface WorkspaceStatus {
  text: string;
  tone: Tone;
  wait?: "user" | "agent";
  /** The open chats in chat bar order, without older orchestrator chats. */
  chats?: readonly WorkspaceChat[];
}

/**
 * A React hook that returns a status line, and the open chats, per workspace id. It is called on every render of
 * the list, always, so it may use other hooks.
 */
export type UseWorkspaceStatus = (
  workspaces: readonly Workspace[],
) => ReadonlyMap<string, WorkspaceStatus>;

/** The "Start a workspace" form, for other modules that start workspaces, such as a kanban card. */
export interface CreateWorkspaceFormProps {
  projects: readonly Project[];
  /** The project chosen first. */
  projectId?: string | undefined;
  /** Only `projectId` can be chosen. */
  lockProject?: boolean;
  /** The first value of the name field. */
  name?: string;
  title?: string;
  /** Sends the request. Default: `POST /api/workspaces`. */
  submit?: (request: CreateWorkspaceRequest) => Promise<CreateWorkspaceResponse>;
  onCreated: (result: CreateWorkspaceResponse) => void;
  /** Extra fields shown after Where, such as the kanban model picker. */
  children?: ReactNode;
}

/** The list header's link to the landing page. */
export interface LandingButton {
  label: string;
  icon: ComponentType<{ className?: string }>;
}

export function projectAgentHref(projectId: string, chatId?: string): string {
  const base = `#/project-agents/${encodeURIComponent(projectId)}`;
  return chatId ? `${base}/chats/${encodeURIComponent(chatId)}` : base;
}

export interface ExternalAgent {
  assistantId: string;
  projectId: string;
  grantId: string;
  label: string;
}

export interface ExternalAgents {
  list(api: ApiClient): Promise<ExternalAgent[]>;
  Thread: ComponentType<{
    agent: ExternalAgent;
    project: string;
    onReady: () => void;
    onUnavailable: () => void;
  }>;
}

export interface WorkspaceMainProps {
  workspace: Workspace;
  chatId?: string;
  projectAgent?: { name: string; header: ReactNode; memoryHref(chatId?: string): string };
  /** Context links for the phone conversation sheet. */
  phoneDestinations?: ReactNode;
  /** Menu items and focus return for a phone workspace sheet. */
  phoneTools?: { items: ReactNode; trigger: RefObject<HTMLButtonElement | null> };
}

export interface ProjectAgentData {
  /** Projects ordered by browser visit recency, then directory order. Undefined while projects load. */
  projects: readonly Project[] | undefined;
  /** Workspaces from the live workspace registry subscription. Undefined before the first snapshot. */
  workspaces: readonly Workspace[] | undefined;
}

export type UseProjectAgentData = () => ProjectAgentData;

export interface NavigationLane {
  lane: Lane;
  workspace: Workspace | undefined;
  status: WorkspaceStatus;
  href: string;
}

export interface NavigationWorkspace {
  workspace: Workspace;
  status: WorkspaceStatus | undefined;
  run: Run | undefined;
  lanes: readonly NavigationLane[];
  href: string;
}

export interface NavigationProject {
  project: Project;
  status: WorkspaceStatus | undefined;
  workspaces: readonly NavigationWorkspace[];
  href: string;
}

export interface NavigationRuns {
  runs: readonly Run[] | undefined;
  states: Readonly<Record<Lane["state"], WorkspaceStatus>>;
}

export interface WorkspaceView {
  /** Adds a section to the right column. */
  addPanel(panel: WorkspacePanel): void;
  /** Adds a tab to the right column. */
  addTab(tab: WorkspaceTab): void;
  /**
   * Sets the chat for a workspace or Project Agent. Only one module may set it.
   */
  setMain(component: ComponentType<WorkspaceMainProps>): void;
  setMemory(component: ComponentType<{ project: Project }>): void;
  setExternalAgents(view: ExternalAgents): void;
  /**
   * Sets the landing page: `/workspaces` and `/workspaces/in/<project>` with no workspace open. `button` is the
   * list header's link to it, so the workspaces module needs no name or icon for it. Only one module may
   * set it.
   */
  setLanding(
    component: ComponentType<{ projectId?: string | undefined }>,
    button: LandingButton,
  ): void;
  /** Sets where the list gets its status lines and row chats. Only one module may set it. */
  setStatus(useStatus: UseWorkspaceStatus): void;
  setRuns(useRuns: () => NavigationRuns): void;
  /** Visit-ordered projects and active work. Undefined until the registries load. */
  useNavigation(): readonly NavigationProject[] | undefined;
  /** The form the workspace view shows to start a workspace. */
  CreateForm: ComponentType<CreateWorkspaceFormProps>;
  /** Read-only Project Agent data for other pages, such as Home. */
  useProjectAgentData: UseProjectAgentData;
}

export const WorkspaceViewKey = defineInterface<WorkspaceView>("workspaces", "view");
