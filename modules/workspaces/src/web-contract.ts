import { defineInterface } from "@pi-spore/module-api";
import type {
  CreateWorkspaceRequest,
  CreateWorkspaceResponse,
  Project,
  Workspace,
} from "@pi-spore/shared";
import type { Tone } from "@pi-spore/ui";
import type { LucideIcon } from "lucide-react";
import type { ComponentType, ReactNode } from "react";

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

/** Build a link to an existing workspace tab without adding a route or a new surface. */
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

/** Read the destination query without trusting its values. Unknown query keys are left alone. */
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
  const positiveInteger = (key: string): number | undefined => {
    if (!query.has(key)) return undefined;
    const raw = query.get(key) ?? "";
    if (!/^[1-9][0-9]*$/.test(raw)) {
      invalid = true;
      return undefined;
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) {
      invalid = true;
      return undefined;
    }
    return value;
  };
  if (query.has("finding")) {
    const finding = positiveInteger("finding");
    if (finding !== undefined) target.finding = finding;
  }
  if (query.has("round")) {
    const round = positiveInteger("round");
    if (round !== undefined) target.round = round;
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

export interface WorkspaceView {
  /** Adds a section to the right column. */
  addPanel(panel: WorkspacePanel): void;
  /** Adds a tab to the right column. */
  addTab(tab: WorkspaceTab): void;
  /**
   * Sets the middle pane for a selected workspace: the chat. `chatId` comes from `#/workspaces/<id>/chats/<chat>`.
   * Only one module may set it.
   */
  setMain(component: ComponentType<{ workspace: Workspace; chatId?: string }>): void;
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
  /** The form the workspace view shows to start a workspace. */
  CreateForm: ComponentType<CreateWorkspaceFormProps>;
}

export const WorkspaceViewKey = defineInterface<WorkspaceView>("workspaces", "view");
