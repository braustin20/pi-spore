import { defineInterface, type SettingsOverride } from "@pi-spore/module-api";
import type {
  AgentModel,
  ChangeComparison,
  ChangedFile,
  ChangeRecord,
  ChangeScope,
  ChangeScopeKind,
  FileDiff,
  FindWorkspaceFiles,
  FoundWorkspaceFiles,
  Isolation,
  Project,
  ProjectConfigView,
  ProjectTrait,
  ReadWorkspaceFile,
  SettingEntry,
  Workspace,
  WorkspaceFile,
} from "@pi-spore/shared";

/** Where a workspace's copy lives, as a provider made it. */
export interface WorkspaceLocation {
  path: string;
  /** Git: the branch. */
  line?: string;
  /** For a new line: what it started from (Git: the branch, or the commit when nothing was checked out). */
  base?: string;
}

export interface CreateCopyRequest {
  isolation: Exclude<Isolation, "in-place">;
  /** Folder the copy goes into. It does not exist yet. */
  path: string;
  /** For `new`: the line to create. For `existing`: the line to check out. */
  line: string;
  /** For `new`: the line to start from. */
  base?: string;
}

/** Bounds on one file's diff. A file over either one gets the note `too_large` instead of its lines. */
export interface DiffLimits {
  maxLines: number;
  maxBytes: number;
}

/** Reading a workspace's changes. Scopes and records are in neutral words. */
export interface ChangeOps {
  scopes: readonly ChangeScopeKind[];
  /** The line most work starts from, for workspaces without a recorded base (Git: the remote's default branch). */
  defaultBase(project: Project): Promise<string | undefined>;
  /** The current record of the working copy, or undefined when it has none yet. */
  head(location: WorkspaceLocation): Promise<string | undefined>;
  /** Records on the line since `base`, newest first, at most `limit`. Without a base: the last `limit`. */
  records(
    location: WorkspaceLocation,
    base: string | undefined,
    limit: number,
  ): Promise<ChangeRecord[]>;
  /** Changed files in a scope, at most `limit` (`truncated` says there were more). */
  files(
    location: WorkspaceLocation,
    scope: ChangeScope,
    limit: number,
  ): Promise<{ files: ChangedFile[]; truncated: boolean }>;
  /** The full line inventory and fixed endpoints for reviewing its files. */
  comparison?(location: WorkspaceLocation, base: string): Promise<ChangeComparison>;
  /** One file from the same scope or pinned comparison. */
  diff(
    location: WorkspaceLocation,
    scope: ChangeScope | ChangeComparison,
    file: ChangedFile,
    limits: DiffLimits,
  ): Promise<FileDiff>;
  /**
   * The bytes of one side of a file; `file` comes from `files` for the same scope. A side that does not
   * exist is ApiError 404 `side_missing`; a side over `maxBytes` is 413 `file_too_large`.
   */
  content?(
    location: WorkspaceLocation,
    scope: ChangeScope,
    file: ChangedFile,
    side: "old" | "new",
    maxBytes: number,
  ): Promise<Buffer>;
}

/** Sending a line to where others see it (Git: push). Never rewrites what is there. */
export interface PublishOps {
  /** Publishes the line and remembers where it went. Throws ApiError 409 when it cannot, with the reason. */
  push(
    location: WorkspaceLocation,
    line: string,
    pinnedHeadId?: string,
  ): Promise<{ remote: string }>;
}

/**
 * Joining lines in a run's copy. Every operation on a copy refuses one whose line is not
 * `run/...`, so pi-spore never merges into a base line.
 */
export interface IntegrateOps {
  /** Creates `line` at `base` without checking it out. Throws ApiError 409 when it cannot (Git: it exists). */
  createLine(project: Project, line: string, base: string): Promise<void>;
  /** Merges `line` into the copy's line and leaves the merge uncommitted. On a conflict, it undoes the merge and
   * returns the conflicted paths. */
  merge(location: WorkspaceLocation, line: string): Promise<{ conflicts: string[] }>;
  /** Commits the merge in progress and returns the new record. */
  commit(location: WorkspaceLocation, message: string): Promise<string>;
  /** Undoes the merge in progress. Does nothing when there is none. */
  abort(location: WorkspaceLocation): Promise<void>;
  /** What `line` adds since it left the copy's line, as a patch. */
  diff(location: WorkspaceLocation, line: string): Promise<string>;
}

export interface CheckoutProtection {
  identity: string | null;
  copied: string[];
  patterns: string[];
}

/**
 * A version control provider. Nothing outside a provider branches on `kind`. Optional capabilities are
 * detected by presence.
 */
export interface LegacyConflictEvidence {
  createdAt: number;
  migrationAt: number;
  fingerprint: string;
}

export interface ConflictVerificationOptions {
  legacy?: LegacyConflictEvidence;
  /** False for the read-only offer; an authorized later check may fetch only the pinned base object. */
  allowFetch?: boolean;
}

export interface VcsProvider {
  kind: string;
  /** Higher runs first. The folder provider is the fallback at 0. */
  priority: number;
  detect(path: string): Promise<boolean>;
  /** The project root that contains `path`, as an absolute real path. */
  root(path: string): Promise<string>;
  isolationModes: readonly Isolation[];
  createCopy(
    project: Project,
    request: CreateCopyRequest,
  ): Promise<WorkspaceLocation & { warnings?: string[] }>;
  /** Why removing this copy without `force` would lose work, as a message for the user; undefined when it holds
   * none. `removeCopy` refuses on exactly this, so a caller that must not pay for a refusal asks here first. */
  lostWork(project: Project, location: WorkspaceLocation): Promise<string | undefined>;
  /** Removes a copy made by `createCopy`. Throws an ApiError 409 if it holds work that would be lost, unless
   * `force`. */
  removeCopy(
    project: Project,
    location: WorkspaceLocation,
    options: { force: boolean },
  ): Promise<void>;
  lines?: {
    list(project: Project): Promise<{ lines: string[]; current?: string }>;
  };
  changes?: ChangeOps;
  evidence?: {
    identity(path: string): string;
    inspect(
      project: Project,
      workspace: Workspace,
      protection: CheckoutProtection,
      input: FindWorkspaceFiles | ReadWorkspaceFile,
    ): Promise<
      | Omit<FoundWorkspaceFiles, "workspace">
      | Omit<WorkspaceFile, "workspace" | "offset" | "total" | "nextOffset">
    >;
  };
  /** Checks a clean owned copy. On the PR owner, also verify both published tips and obtain the base. */
  verifyConflict?(
    project: Project,
    workspace: Workspace,
    revision: string,
    published?: { base: string; baseOid: string; headOid: string },
    result?:
      | { kind: "resolution"; headOid: string; baseOid: string; ancestor?: string }
      | { kind: "prepare" | "pending" | "integrated"; headOid: string; laneOid: string },
    options?: ConflictVerificationOptions,
  ): Promise<void>;
  publish?: PublishOps;
  integrate?: IntegrateOps;
}

export interface WorkerEditor {
  command: string;
  args: string[];
  check(): Promise<void>;
  close(): Promise<void>;
}

/** A project trait that a module detects and acts on, such as Unity. */
export interface TraitDefinition {
  id: string;
  /** Returns the trait if the project has it. */
  detect(projectPath: string): Promise<ProjectTrait | undefined>;
  /** Gitignored files and folders a new copy needs, as patterns relative to the project root. */
  worktreeCopy?: readonly string[];
  /** Warnings to show before copying from the main copy, for example "Unity has it open". */
  copyWarnings?(projectPath: string): Promise<string[]>;
  /** Fixes up a new copy after its gitignored files landed, before the workspace exists. */
  afterCopy?(copyPath: string): Promise<void>;
  openWorkerEditor?(
    workspaceId: string,
    signal: AbortSignal,
    current: () => void,
  ): Promise<WorkerEditor>;
}

export interface ResolvedProjectConfig extends ProjectConfigView {
  /** Every declared setting, resolved. */
  entries: SettingEntry[];
  /** The project's own settings, with their schema and default: the two worktree keys. */
  settings: SettingEntry[];
  /** Warnings from traits about copying from the main copy now. */
  copyWarnings(): Promise<string[]>;
  /** Runs the traits' fix-ups on a new copy. Only for a copy, never for the main checkout. */
  afterCopy(copyPath: string): Promise<void>;
}

/** Throws an ApiError to stop a project from being removed. */
export type RemovalGuard = (project: Project) => void;

export interface Projects {
  registerModels(list: () => Promise<AgentModel[]>, checkSelection?: (ref: string) => void): void;
  registerVcs(provider: VcsProvider): void;
  registerTrait(trait: TraitDefinition): void;
  workerEditor(trait: string): TraitDefinition["openWorkerEditor"];
  addRemovalGuard(guard: RemovalGuard): void;
  /** Throws ApiError 404 if there is no such project. */
  get(id: string): Promise<Project>;
  list(): Promise<Project[]>;
  registrations(): Pick<Project, "id" | "name">[];
  vcsFor(project: Pick<Project, "vcs">): VcsProvider;
  /** `override` is a workspace's or run's settings, the last layer. A bad one answers 422 `bad_override`. */
  config(project: Project, override?: SettingsOverride): Promise<ResolvedProjectConfig>;
  /** `retention.days` from the settings. A bad settings file answers 422 `bad_settings`. */
  retentionDays(): Promise<number>;
}

export const ProjectsKey = defineInterface<Projects>("projects", "projects");
