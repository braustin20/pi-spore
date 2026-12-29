import type { CheckoutProtection } from "@pi-spore/mod-projects/server";
import { defineInterface } from "@pi-spore/module-api";
import type {
  ArchiveWorkspaceResponse,
  CreateWorkspaceRequest,
  CreateWorkspaceResponse,
  Project,
  ProjectStatus,
  StepReport,
  Workspace,
  WorkspaceState,
} from "@pi-spore/shared";

/** Runs before a workspace stops being active, so work in it can stop first. A throw cancels the change. */
export type LeaveListener = (workspace: Workspace, next: "parked" | "archived") => Promise<void>;

/**
 * Runs after a new copy is made and its copy list is done, with the workspace already stored. The report is
 * shown in the create response; a failed step keeps the workspace.
 */
export type CopyCreatedListener = (workspace: Workspace) => Promise<StepReport | undefined>;

/**
 * Runs on archive before the copy is removed. A failed report stops the archive unless it is forced. A throw stops
 * it even when forced.
 */
export type RemoveCopyListener = (
  workspace: Workspace,
  options: { force: boolean },
) => Promise<StepReport | undefined>;

/**
 * Runs before an archive stops anything, with no side effects. It refuses by throwing ApiError, and runs even when
 * the archive is forced.
 */
export type RemoveCopyCheck = (workspace: Workspace) => Promise<void>;

/** Runs after a parked workspace is active again, so work that waited for it can go on. */
export type ResumeListener = (workspace: Workspace) => void;

/**
 * Runs after a workspace moved to another state (park, resume, archive), with the stored workspace. The change is
 * done by then: a throw is logged and does not undo it.
 */
export type StateChangeListener = (workspace: Workspace, previous: WorkspaceState) => void;

/**
 * Runs in each retention sweep, with the cutoff time in ms. A module deletes its own data older than the cutoff that
 * is not tied to an archived workspace. A throw is logged and the other listeners still run.
 */
export type RetentionListener = (cutoff: number) => Promise<void>;

/**
 * Runs before an archived workspace past the retention limit is deleted. A module deletes what it holds for that
 * workspace. It must be safe to run again: a throw is logged, the workspace keeps its row, and the next sweep tries
 * again.
 */
export type DeleteListener = (workspace: Workspace) => Promise<void>;

export interface ConflictOwnership {
  identity: string | null;
  createdAt: number;
  identityMigrationAt: number | undefined;
  runOwner: boolean;
}

export interface Workspaces {
  /** Throws ApiError 404 if there is no such workspace. */
  get(id: string): Workspace;
  /** The store evidence used only to verify conflict ownership. */
  conflictOwnership(id: string): ConflictOwnership;
  checkoutProtection(project: Project, id: string): Promise<CheckoutProtection>;
  list(filter?: { projectId?: string; state?: WorkspaceState }): Workspace[];
  /**
   * Creates a workspace as `POST /api/workspaces` does. Throws ApiError on a bad request. The settings in the
   * request count as source `workspace`, or `run` when `overrideSource` says so.
   */
  create(
    request: CreateWorkspaceRequest,
    options?: { overrideSource?: "run" },
  ): Promise<CreateWorkspaceResponse>;
  /**
   * The project's planner workspace, as `POST /api/workspaces/planner` gives it: found, or made in place on the first
   * call. Throws ApiError as `create` does.
   */
  planner(projectId: string, requireCurrent?: () => void): Promise<Workspace>;
  /** The bridge supplies the read model, but only user routes may accept a project id. */
  setProjectStatusReader(read: (projectId: string) => Promise<ProjectStatus>): void;
  projectStatus(projectId: string): Promise<ProjectStatus> | undefined;
  /**
   * Archives a workspace as `POST /api/workspaces/:id/archive` does, with the same errors: 404, 409 for the planner,
   * 409 `bad_state` when it is archived already, and 409 `<step>_failed` when a step fails and `force` is false.
   */
  archive(id: string, options: { force: boolean }): Promise<ArchiveWorkspaceResponse>;
  /** The workspaces whose copy an archive is removing right now. It matters to a reader of the worktree: a removal
   * empties the folder before the folder is gone, so git stops working there first. */
  archiving(): ReadonlySet<string>;
  /** Whether the workspace archives when its PR merges: its own value, else the setting. Throws ApiError 404. */
  archiveOnMerge(id: string): Promise<boolean>;
  beforeLeaveActive(listener: LeaveListener): void;
  afterCopyCreated(listener: CopyCreatedListener): void;
  beforeRemoveCopy(listener: RemoveCopyListener): void;
  checkRemoveCopy(check: RemoveCopyCheck): void;
  afterResume(listener: ResumeListener): void;
  afterStateChange(listener: StateChangeListener): void;
  onRetention(listener: RetentionListener): void;
  beforeDeleteWorkspace(listener: DeleteListener): void;
}

export const WorkspacesKey = defineInterface<Workspaces>("workspaces", "workspaces");
