import { isDeepStrictEqual } from "node:util";
import type { LegacyConflictEvidence, Projects } from "@pi-spore/mod-projects/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import { ApiError } from "@pi-spore/module-api";
import { ChangeComparison, parseJsonBody, type Workspace } from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import { type LegacyConflictBinding, legacyConflictTarget } from "./conflict-recovery.js";
import type { Pipelines, PrConflictTarget } from "./contract.js";

export const conflictPrompt = (target: PrConflictTarget) =>
  [
    `Server-verified PR conflict task: ${target.url}. Only this implementation turn may merge ${target.baseOid} into your own branch ${target.workerLine} at ${target.headOid}.`,
    `Immediately before merging recheck the owned worktree, branch, clean status including untracked files, no pending operation, HEAD, and fresh open same-repository PR and remote tips (${target.line} and ${target.base}).`,
    `Use git merge --no-ff --no-commit ${target.baseOid}. Preserve both histories and both edits' intent. Commit the resolution and only necessary linear fixes.`,
    "Stop and ask for drift, ambiguity, unrelated edits or product judgment. Never rewrite, push, merge to base, merge a PR or open a replacement.",
    "",
  ].join("\n");

const ConflictRequest = Type.Object(
  {
    number: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    base: Type.String({ minLength: 1, pattern: "^[^\\s:]+$" }),
    baseOid: ChangeComparison.properties.from,
    headOid: ChangeComparison.properties.from,
  },
  { additionalProperties: false },
);
export type ConflictRequest = Static<typeof ConflictRequest>;

interface Readers {
  projects: Projects;
  workspaces: Workspaces;
  laneLookup: Parameters<Pipelines["setLaneLookup"]>[0] | undefined;
  readConflict: Parameters<Pipelines["setPrConflictReader"]>[0] | undefined;
}

export interface ConflictRecoveryVerification {
  /** A private start may offer a legacy checkout; a binding is required for every later check. */
  allow?: boolean;
  binding?: LegacyConflictBinding;
  allowFetch?: boolean;
}

export interface VerifiedPrConflict {
  target: PrConflictTarget;
  legacy?: LegacyConflictEvidence;
}

type PreviousConflict = Parameters<Pipelines["verifyPrConflict"]>[2];

const ownershipRefusal = (role: string, reason: string, code: string) =>
  new ApiError(409, code, `Expected the original active ${role} worktree: ${reason}.`);
const ownershipUnavailable = (role: string) =>
  new ApiError(503, "checkout_unavailable", `Cannot verify the original active ${role} worktree.`);

export function refuseInactiveConflict(
  {
    workspaces,
    laneLookup,
  }: {
    workspaces: Workspaces;
    laneLookup: Parameters<Pipelines["setLaneLookup"]>[0] | undefined;
  },
  workspaceId: string,
  brief: string,
): void {
  const first = brief.split("\n", 1)[0] ?? "";
  if (!/^PR-conflict\b/.test(first)) return;
  const workspace = workspaces.get(workspaceId);
  if (workspace.state === "active") return;
  const role = laneLookup?.(workspaceId) ? "lane" : "ordinary";
  throw ownershipRefusal(role, "it is inactive", "conflict_inactive");
}

const safeRecoveryErrors = new Set([
  "checkout_unavailable",
  "conflict_bound",
  "conflict_changed",
  "conflict_checkout",
  "conflict_inactive",
  "conflict_missing",
  "conflict_mismatch",
  "conflict_owner",
  "conflict_recovery_closed",
  "conflict_recovery_failed",
  "conflict_recovery_invalid",
]);

async function verifyPrConflictWithEvidenceInner(
  { projects, workspaces, laneLookup, readConflict }: Readers,
  workspaceId: string,
  brief: string,
  previous?: PreviousConflict,
  recovery?: ConflictRecoveryVerification,
): Promise<VerifiedPrConflict | undefined> {
  const first = brief.split("\n", 1)[0] ?? "";
  if (!previous && !/^PR-conflict\b/.test(first)) return undefined;
  const prefix = "PR-conflict: ";
  if (!first.startsWith(prefix))
    throw new ApiError(400, "bad_conflict", "Expected PR-conflict: followed by a JSON object");
  const json = first.slice(prefix.length);
  const request = parseJsonBody(ConflictRequest, json, "PR-conflict");
  // No field can contain a colon. JSON.parse alone would silently take the last duplicate.
  if (json.split(":").length !== 5)
    throw new ApiError(400, "bad_conflict", "Duplicate PR-conflict field");
  if (!laneLookup || !readConflict)
    throw new ApiError(422, "not_supported", "Verifying a PR conflict needs runs and github-pr");

  const binding = recovery?.binding;
  const recoveryRequested = recovery?.allow === true || binding !== undefined;
  if (recovery?.allow === true && previous)
    throw new ApiError(409, "conflict_changed", "A legacy offer cannot replace an existing target");
  if (binding && !previous)
    throw new ApiError(409, "conflict_changed", "A legacy binding needs its original target");

  const worker = workspaces.get(workspaceId);
  const lane = laneLookup(workspaceId);
  const owner = lane ? workspaces.get(lane.runWorkspaceId) : worker;
  const run = lane?.conflictRun;
  if (
    worker.isolation !== "new" ||
    !worker.line ||
    worker.line === request.base ||
    !owner.line ||
    owner.base !== request.base ||
    owner.line === request.base ||
    (lane &&
      (!run ||
        (!previous && !run.fresh) ||
        owner.isolation !== "existing" ||
        run.projectId !== worker.projectId ||
        owner.projectId !== worker.projectId ||
        run.line !== owner.line ||
        run.base !== request.base ||
        worker.base !== run.line ||
        worker.line === run.line)) ||
    (binding &&
      (lane ||
        binding.brief !== brief ||
        binding.workspaceId !== worker.id ||
        binding.branch !== worker.line ||
        binding.base !== request.base ||
        binding.prNumber !== request.number ||
        binding.headOid !== request.headOid ||
        binding.baseOid !== request.baseOid))
  )
    throw new ApiError(
      409,
      "conflict_owner",
      binding
        ? "Expected the original ordinary legacy worktree and its exact binding"
        : "Expected the isolated PR branch or a fresh lane of its finished run",
    );

  const project = await projects.get(worker.projectId);
  if (binding && binding.projectId !== project.id)
    throw new ApiError(409, "conflict_changed", "The legacy project binding changed");
  const provider = projects.vcsFor(project);
  const verify = provider.verifyConflict;
  if (!verify) throw new ApiError(422, "not_supported", "The provider cannot verify a PR conflict");

  const specs: { workspace: Workspace; role: string }[] = lane
    ? [
        { workspace: worker, role: "lane" },
        { workspace: owner, role: "integration owner" },
      ]
    : [{ workspace: worker, role: "ordinary" }];
  let legacyMode: boolean | undefined;
  let legacy: LegacyConflictEvidence | undefined;

  const checkOwnership = () => {
    let currentLegacy = false;
    for (const { workspace, role } of specs) {
      const current = workspaces.get(workspace.id);
      if (current.state !== "active")
        throw ownershipRefusal(role, "it is inactive", "conflict_inactive");
      if (
        current.path !== workspace.path ||
        current.line !== workspace.line ||
        current.base !== workspace.base ||
        current.projectId !== workspace.projectId ||
        current.isolation !== workspace.isolation
      )
        throw ownershipRefusal(role, "its registration changed", "conflict_mismatch");
      const record = workspaces.conflictOwnership(current.id);
      if (recoveryRequested && role === "ordinary" && record.runOwner && record.identity === null)
        throw ownershipRefusal(role, "run owners cannot use legacy recovery", "conflict_owner");
      let identity: string | undefined;
      try {
        identity = provider.evidence?.identity(current.path);
      } catch {
        throw ownershipUnavailable(role);
      }
      if (!identity) throw ownershipUnavailable(role);
      if (record.identity === null) {
        const cutoff = record.identityMigrationAt;
        const eligible =
          recoveryRequested &&
          role === "ordinary" &&
          !lane &&
          cutoff !== undefined &&
          Number.isSafeInteger(record.createdAt) &&
          Number.isSafeInteger(cutoff) &&
          record.createdAt > 0 &&
          record.createdAt < cutoff;
        if (!eligible)
          throw ownershipRefusal(
            role,
            "its legacy ownership record is missing",
            "conflict_missing",
          );
        if (
          binding &&
          (record.createdAt !== binding.workspaceCreatedAt ||
            cutoff !== binding.identityMigrationAt ||
            identity !== binding.fingerprint)
        )
          throw ownershipRefusal(role, "its legacy evidence changed", "conflict_mismatch");
        currentLegacy = true;
        legacy = {
          createdAt: record.createdAt,
          migrationAt: cutoff,
          fingerprint: identity,
        };
      } else {
        if (binding)
          throw ownershipRefusal(
            role,
            "its legacy ownership record was replaced",
            "conflict_mismatch",
          );
        if (identity !== record.identity)
          throw ownershipRefusal(
            role,
            "its ownership fingerprint does not match",
            "conflict_mismatch",
          );
      }
    }
    if (legacyMode === undefined) legacyMode = currentLegacy;
    else if (legacyMode !== currentLegacy)
      throw new ApiError(409, "conflict_changed", "The checkout ownership evidence changed");
    if (!currentLegacy) legacy = undefined;
    if (lane && !laneLookup(workspaceId)?.conflictRun)
      throw new ApiError(409, "conflict_owner", "The lane is no longer eligible");
  };

  checkOwnership();
  const boundTarget = binding ? legacyConflictTarget(binding) : undefined;
  const target = {
    ...request,
    url: await readConflict(owner, request),
    line: owner.line,
    ownerId: owner.id,
    workspaceId,
    workerLine: worker.line,
    ...(lane && { laneId: lane.laneId }),
  };
  if (boundTarget && !isDeepStrictEqual(target, boundTarget))
    throw new ApiError(409, "conflict_changed", "The legacy PR binding changed");
  if (previous && !isDeepStrictEqual(target, previous.target))
    throw new ApiError(409, "conflict_changed", "The verified PR conflict target changed");
  if (binding && previous && previous.revision !== request.headOid && !previous.phase)
    throw new ApiError(409, "conflict_changed", "An unreviewed legacy revision was requested");

  const revision = previous?.revision ?? request.headOid;
  const phase = previous?.phase;
  const resolution = phase && {
    kind: "resolution" as const,
    headOid: request.headOid,
    baseOid: request.baseOid,
    ...(previous.ancestor && { ancestor: previous.ancestor }),
  };
  const options = legacy ? { legacy, allowFetch: recovery?.allowFetch === true } : undefined;
  const verifyOne = (
    workspace: Workspace,
    at: string,
    published: typeof request | undefined,
    phaseResult?: Parameters<NonNullable<typeof verify>>[4],
  ) =>
    options
      ? verify(project, workspace, at, published, phaseResult, options)
      : verify(project, workspace, at, published, phaseResult);
  await verifyOne(
    owner,
    lane ? request.headOid : revision,
    request,
    !lane
      ? resolution
      : phase && phase !== "resolution"
        ? { kind: phase, headOid: request.headOid, laneOid: revision }
        : undefined,
  );
  if (lane) await verifyOne(worker, revision, undefined, resolution);
  checkOwnership();
  return { target, ...(legacy && { legacy }) };
}

export async function verifyPrConflictWithEvidence(
  readers: Readers,
  workspaceId: string,
  brief: string,
  previous?: PreviousConflict,
  recovery?: ConflictRecoveryVerification,
): Promise<VerifiedPrConflict | undefined> {
  try {
    return await verifyPrConflictWithEvidenceInner(readers, workspaceId, brief, previous, recovery);
  } catch (error) {
    if (!recovery?.allow && !recovery?.binding) throw error;
    if (error instanceof ApiError) {
      if (error.status === 400)
        throw new ApiError(400, "bad_conflict", "Invalid PR conflict target");
      if (error.status === 404 && error.code === "workspace_not_found") throw error;
      if (error.code === "not_supported")
        throw new ApiError(422, "not_supported", "The provider cannot verify this conflict");
      if (safeRecoveryErrors.has(error.code)) throw error;
    }
    throw new ApiError(
      409,
      "conflict_recovery_failed",
      "The legacy conflict target could not be verified",
    );
  }
}

export async function verifyPrConflict(
  readers: Readers,
  ...[workspaceId, brief, previous]: Parameters<Pipelines["verifyPrConflict"]>
): Promise<PrConflictTarget | undefined> {
  return (await verifyPrConflictWithEvidence(readers, workspaceId, brief, previous))?.target;
}
