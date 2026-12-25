import { isDeepStrictEqual } from "node:util";
import type { Projects } from "@pi-spore/mod-projects/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import { ApiError } from "@pi-spore/module-api";
import { ChangeComparison, parseJsonBody } from "@pi-spore/shared";
import Type, { type Static } from "typebox";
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

export async function verifyPrConflict(
  { projects, workspaces, laneLookup, readConflict }: Readers,
  ...[workspaceId, brief, previous]: Parameters<Pipelines["verifyPrConflict"]>
): Promise<PrConflictTarget | undefined> {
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
        worker.line === run.line))
  )
    throw new ApiError(
      409,
      "conflict_owner",
      "Expected the isolated PR branch or a fresh lane of its finished run",
    );

  const project = await projects.get(worker.projectId);
  const provider = projects.vcsFor(project);
  const verify = provider.verifyConflict;
  if (!verify) throw new ApiError(422, "not_supported", "The provider cannot verify a PR conflict");
  const checkouts = await Promise.all(
    (lane ? [worker, owner] : [worker]).map(async (workspace) => ({
      workspace,
      identity: (await workspaces.checkoutProtection(project, workspace.id)).identity,
    })),
  );
  const requireOwnership = () => {
    for (const { workspace, identity } of checkouts) {
      if (
        workspaces.get(workspace.id).state !== "active" ||
        !identity ||
        provider.evidence?.identity(workspace.path) !== identity
      )
        throw new ApiError(409, "conflict_owner", "Expected the original active worktree");
    }
    if (lane && !laneLookup(workspaceId)?.conflictRun)
      throw new ApiError(409, "conflict_owner", "The lane is no longer eligible");
  };
  requireOwnership();
  const target = {
    ...request,
    url: await readConflict(owner, request),
    line: owner.line,
    ownerId: owner.id,
    workspaceId,
    workerLine: worker.line,
    ...(lane && { laneId: lane.laneId }),
  };
  if (previous && !isDeepStrictEqual(target, previous.target))
    throw new ApiError(409, "conflict_changed", "The verified PR conflict target changed");
  const revision = previous?.revision ?? request.headOid;
  const phase = previous?.phase;
  const resolution = phase && {
    kind: "resolution" as const,
    headOid: request.headOid,
    baseOid: request.baseOid,
    ...(previous.ancestor && { ancestor: previous.ancestor }),
  };
  await verify(
    project,
    owner,
    lane ? request.headOid : revision,
    request,
    !lane
      ? resolution
      : phase && phase !== "resolution"
        ? { kind: phase, headOid: request.headOid, laneOid: revision }
        : undefined,
  );
  if (lane) await verify(project, worker, revision, undefined, resolution);
  requireOwnership();
  return target;
}
