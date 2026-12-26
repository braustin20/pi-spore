import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, assert, beforeEach, expect, it } from "vitest";
import {
  closeServer,
  editGh,
  expectOnlyAllowedCalls,
  git,
  openServer,
  pipelines,
  publish,
  scratch,
  server,
  setUp,
  until,
  worker,
} from "./testing.js";

beforeEach(openServer);
afterEach(closeServer);

async function conflict() {
  const { workspace, origin } = await setUp(false);
  const { path, id } = workspace;
  await publish(workspace);
  const headOid = git(path, "rev-parse", "HEAD").trim();
  const baseOid = git(origin, "commit-tree", "main^{tree}", "-p", "main", "-m", "advance").trim();
  git(origin, "update-ref", "refs/heads/main", baseOid);
  const change = (fields: Record<string, unknown>) =>
    editGh(({ prs }) => {
      prs[0] = { ...prs[0], ...fields };
    });
  const ref = {
    url: "https://api.github.com/repos/owner/repo/git/refs/heads/main",
    ref: "refs/heads/main",
    object: { type: "commit", sha: baseOid },
  };
  editGh((state) => {
    state.prs[0] = { ...state.prs[0], baseRefOid: baseOid, isCrossRepository: false };
    state.baseRef = ref;
  });
  const request = { number: 1, base: "main", headOid, baseOid };
  const brief = `PR-conflict: ${JSON.stringify(request)}\nRepair this PR.`;
  return {
    id,
    path,
    line: workspace.line,
    origin,
    request,
    brief,
    ref,
    change,
    verify: () => pipelines.verifyPrConflict(id, brief),
  };
}

function makeLegacy(path: string, id: string, extraBirth = 0) {
  const root = statSync(path, { bigint: true });
  const marker = statSync(join(path, ".git"), { bigint: true });
  const createdAt = Math.max(Number(root.birthtimeMs), Number(marker.birthtimeMs), extraBirth) + 1;
  server.store.run(
    "UPDATE workspaces_workspaces SET checkout_identity = NULL, created_at = ? WHERE id = ?",
    createdAt,
    id,
  );
  const migrationAt = createdAt + 1000;
  server.store.run(
    "UPDATE core_migrations SET applied_at = ? WHERE module = 'workspaces' AND version = 11",
    migrationAt,
  );
  return { createdAt, migrationAt };
}

it("offers one Home approval for a verified pre-migration ordinary checkout", async () => {
  const { id, path, brief, request } = await conflict();
  const askingAgentId = await worker(id);
  makeLegacy(path, id);

  const run = await pipelines.start(id, { pipeline: "light", brief, askingAgentId });

  expect(run.state).toBe("waiting_user");
  expect(run.workerAgentId).toBeUndefined();
  expect(() => git(path, "cat-file", "-t", request.baseOid)).toThrow();
  const response = await server.request("GET", "/api/attention/approvals?state=open");
  const { approvals } = (await response.json()) as {
    approvals: { id: string; kind: string; subject: unknown }[];
  };
  expect(approvals).toHaveLength(1);
  expect(approvals[0]).toMatchObject({
    kind: "pipeline-legacy-conflict",
    subject: { runId: run.id },
  });
  const approved = await server.request(
    "POST",
    `/api/attention/approvals/${approvals[0]?.id}/approve`,
    {},
  );
  expect(approved.status).toBe(200);
  expect(git(path, "cat-file", "-t", request.baseOid)).toBe("commit\n");
});

it("reports an inactive ordinary conflict before the generic start refusal", async () => {
  const { id, brief } = await conflict();
  const askingAgentId = await worker(id);
  server.store.run("UPDATE workspaces_workspaces SET state = 'parked' WHERE id = ?", id);

  await expect(
    pipelines.start(id, { pipeline: "light", brief, askingAgentId }),
  ).rejects.toMatchObject({
    status: 409,
    code: "conflict_inactive",
    message: "Expected the original active ordinary worktree: it is inactive.",
  });
  await expect(
    pipelines.start(id, { pipeline: "light", brief: "ordinary work", askingAgentId }),
  ).rejects.toMatchObject({ code: "workspace_not_active" });
  expect(server.services.jobs.list({ kind: "pipelines.stage", key: id })).toEqual([]);
});

it("refuses a pending Home approval after a real checkout marker replacement", async () => {
  const { id, path, brief } = await conflict();
  const askingAgentId = await worker(id);
  const marker = join(path, ".git");
  const markerText = readFileSync(marker, "utf8");
  const originalMarker = join(scratch, "original-git-marker");
  const replacementMarker = join(scratch, "replacement-git-marker");
  writeFileSync(replacementMarker, markerText);
  makeLegacy(path, id, Number(statSync(replacementMarker, { bigint: true }).birthtimeMs));
  const original = statSync(marker, { bigint: true });
  const run = await pipelines.start(id, { pipeline: "light", brief, askingAgentId });
  expect(run.state).toBe("waiting_user");
  const response = await server.request("GET", "/api/attention/approvals?state=open");
  const { approvals } = (await response.json()) as {
    approvals: { id: string; kind: string; subject: { runId: string } }[];
  };
  const approval = approvals.find(
    (entry) => entry.kind === "pipeline-legacy-conflict" && entry.subject.runId === run.id,
  );
  if (!approval) throw new Error("Missing legacy conflict approval");
  const registration = () =>
    server.store.get<{
      path: string;
      line: string | null;
      base: string | null;
      project_id: string;
      isolation: string;
      state: string;
      checkout_identity: string | null;
    }>(
      "SELECT path, line, base, project_id, isolation, state, checkout_identity FROM workspaces_workspaces WHERE id = ?",
      id,
    );
  const before = registration();
  if (!before) throw new Error("Missing workspace registration");
  expect(before).toMatchObject({ path, state: "active", checkout_identity: null });
  expect(git(path, "status", "--porcelain").trim()).toBe("");

  renameSync(marker, originalMarker);
  renameSync(replacementMarker, marker);
  expect(statSync(marker, { bigint: true }).ino).not.toBe(original.ino);
  expect(readFileSync(marker, "utf8")).toBe(markerText);
  expect(registration()).toEqual(before);
  expect(git(path, "status", "--porcelain").trim()).toBe("");

  const refused = await server.request(
    "POST",
    `/api/attention/approvals/${approval.id}/approve`,
    {},
  );
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: "conflict_changed" } });
  expect((await pipelines.get(run.id)).state).toBe("stopped");
  expect((await pipelines.get(run.id)).workerAgentId).toBeUndefined();
  expect(server.services.jobs.list({ kind: "pipelines.stage", key: id })).toEqual([]);
  expect(registration()?.checkout_identity).toBeNull();
  expect(git(path, "status", "--porcelain").trim()).toBe("");

  unlinkSync(marker);
  renameSync(originalMarker, marker);
  expect(statSync(marker, { bigint: true }).ino).toBe(original.ino);
  expect(registration()).toEqual(before);
  expect(git(path, "status", "--porcelain").trim()).toBe("");
  const replay = await server.request(
    "POST",
    `/api/attention/approvals/${approval.id}/approve`,
    {},
  );
  expect(replay.status).toBe(409);
  expect((await pipelines.get(run.id)).state).toBe("stopped");
  expect(server.services.jobs.list({ kind: "pipelines.stage", key: id })).toEqual([]);
  expect(registration()?.checkout_identity).toBeNull();
});

it("declines a legacy attempt once without dispatch or adoption", async () => {
  const { id, path, origin, brief, request } = await conflict();
  const askingAgentId = await worker(id);
  makeLegacy(path, id);
  const run = await pipelines.start(id, { pipeline: "light", brief, askingAgentId });
  const response = await server.request("GET", "/api/attention/approvals?state=open");
  const { approvals } = (await response.json()) as { approvals: { id: string }[] };
  const approval = approvals[0];
  if (!approval) throw new Error("Missing legacy conflict approval");

  git(origin, "update-ref", "refs/heads/main", request.headOid);
  const stale = await server.request("POST", `/api/attention/approvals/${approval.id}/approve`, {});
  expect(stale.status).toBe(409);
  expect((await pipelines.get(run.id)).state).toBe("stopped");
  const declined = await server.request(
    "POST",
    `/api/attention/approvals/${approval.id}/decline`,
    {},
  );
  expect(declined.status).toBe(200);
  expect((await pipelines.get(run.id)).state).toBe("stopped");
  expect((await pipelines.get(run.id)).workerAgentId).toBeUndefined();
  expect(server.services.jobs.list({ kind: "pipelines.stage", key: id })).toHaveLength(0);
  expect(
    (await server.request("POST", `/api/attention/approvals/${approval.id}/approve`, {})).status,
  ).toBe(409);
  expect(
    (await server.request("POST", `/api/attention/approvals/${approval.id}/decline`, {})).status,
  ).toBe(409);
  git(origin, "update-ref", "refs/heads/main", request.baseOid);
  const second = await pipelines.start(id, { pipeline: "light", brief, askingAgentId });
  expect(second.state).toBe("waiting_user");
  const open = await server.request("GET", "/api/attention/approvals?state=open");
  const { approvals: pending } = (await open.json()) as {
    approvals: { id: string; subject: { runId: string } }[];
  };
  const secondApproval = pending.find(
    (entry) => entry.id !== approval.id && entry.subject.runId === second.id,
  );
  if (!secondApproval) throw new Error("Missing second attempt approval");
  expect(
    (await server.request("POST", `/api/attention/approvals/${secondApproval.id}/decline`, {}))
      .status,
  ).toBe(200);
  git(origin, "update-ref", "refs/heads/main", request.headOid);
  await expect(
    pipelines.start(id, { pipeline: "light", brief: "ordinary work", askingAgentId }),
  ).rejects.toMatchObject({ code: "conflict_checkout" });
  git(origin, "update-ref", "refs/heads/main", request.baseOid);
  expect(() => git(path, "cat-file", "-t", request.baseOid)).toThrow();
  expect(
    server.store.get<{ checkout_identity: string | null }>(
      "SELECT checkout_identity FROM workspaces_workspaces WHERE id = ?",
      id,
    )?.checkout_identity,
  ).toBeNull();
  await expect(pipelines.verifyPrConflict(id, brief)).rejects.toMatchObject({
    code: "conflict_missing",
  });
});

it("fails closed on inconsistent legacy evidence and a moved remote", async () => {
  const { id, path, origin, brief, request } = await conflict();
  const askingAgentId = await worker(id);
  const evidence = makeLegacy(path, id);
  const start = () => pipelines.start(id, { pipeline: "light", brief, askingAgentId });

  server.store.run(
    "UPDATE workspaces_workspaces SET created_at = ? WHERE id = ?",
    evidence.migrationAt,
    id,
  );
  await expect(start()).rejects.toMatchObject({ code: "conflict_missing" });
  server.store.run(
    "UPDATE workspaces_workspaces SET created_at = ? WHERE id = ?",
    evidence.createdAt,
    id,
  );
  server.store.run(
    "UPDATE workspaces_workspaces SET checkout_identity = 'replacement' WHERE id = ?",
    id,
  );
  await expect(start()).rejects.toMatchObject({ code: "conflict_mismatch" });
  server.store.run("UPDATE workspaces_workspaces SET checkout_identity = NULL WHERE id = ?", id);
  server.store.run(
    "UPDATE workspaces_workspaces SET created_at = ? WHERE id = ?",
    evidence.migrationAt + 1,
    id,
  );
  await expect(start()).rejects.toMatchObject({ code: "conflict_missing" });
  server.store.run(
    "UPDATE workspaces_workspaces SET created_at = ? WHERE id = ?",
    evidence.createdAt,
    id,
  );
  const marker = join(path, ".git");
  renameSync(marker, `${marker}.away`);
  await expect(start()).rejects.toMatchObject({ code: "checkout_unavailable" });
  renameSync(`${marker}.away`, marker);
  const admin = git(path, "rev-parse", "--absolute-git-dir").trim();
  const backlink = join(admin, "gitdir");
  const backlinkText = readFileSync(backlink, "utf8");
  writeFileSync(backlink, "wrong\n");
  await expect(start()).rejects.toMatchObject({ code: "conflict_checkout" });
  writeFileSync(backlink, backlinkText);
  git(origin, "update-ref", "refs/heads/main", request.headOid);
  await expect(start()).rejects.toMatchObject({ code: "conflict_checkout" });
  git(origin, "update-ref", "refs/heads/main", request.baseOid);

  const runs = await server.request("GET", `/api/pipelines/workspaces/${id}/runs`);
  expect(((await runs.json()) as { runs: unknown[] }).runs).toEqual([]);
  const approvals = await server.request("GET", "/api/attention/approvals?state=open");
  expect(((await approvals.json()) as { approvals: unknown[] }).approvals).toEqual([]);
});

it("stops a legacy attempt terminally when the remote moves after consent", async () => {
  const { id, path, origin, brief, request } = await conflict();
  const askingAgentId = await worker(id);
  makeLegacy(path, id);
  const run = await pipelines.start(id, { pipeline: "light", brief, askingAgentId });
  const response = await server.request("GET", "/api/attention/approvals?state=open");
  const { approvals } = (await response.json()) as { approvals: { id: string }[] };
  const approval = approvals[0];
  if (!approval) throw new Error("Missing legacy conflict approval");
  const approved = await server.request(
    "POST",
    `/api/attention/approvals/${approval.id}/approve`,
    {},
  );
  expect(approved.status).toBe(200);
  await until(async () => !!(await pipelines.get(run.id)).workerAgentId);
  const [turn] = (await pipelines.get(run.id)).turns;
  if (!turn) throw new Error("Missing worker");
  writeFileSync(join(path, "a.txt"), "two + base edit\n");
  git(path, "add", "a.txt");
  const tree = git(path, "write-tree").trim();
  const merge = git(
    path,
    "commit-tree",
    tree,
    "-p",
    request.headOid,
    "-p",
    request.baseOid,
    "-m",
    "resolution",
  ).trim();
  git(path, "reset", "--hard", merge);
  git(origin, "update-ref", "refs/heads/main", request.headOid);

  await pipelines.report(
    { agentId: turn.agentId, workspaceId: id },
    { turn: turn.id, summary: "Resolved" },
  );
  await until(async () => (await pipelines.get(run.id)).state !== "running");
  expect((await pipelines.get(run.id)).state).toBe("failed");
  expect((await pipelines.get(run.id)).turns.filter((entry) => entry.kind === "task")).toHaveLength(
    1,
  );
  expect(
    server.store.get<{ ended_at: number | null }>(
      "SELECT ended_at FROM pipelines_conflict_recovery WHERE run_id = ?",
      run.id,
    )?.ended_at,
  ).not.toBeNull();
});

it("obtains only the pinned base and rechecks a later local revision against the original PR", async () => {
  const { id, path, brief, request, change, verify } = await conflict();
  const main = git(path, "rev-parse", "main");
  change({ baseRefOid: main.trim() });
  git(path, "config", "remote.origin.fetch", "+refs/heads/main:refs/heads/main");
  const target = await verify();
  assert(target);
  expect(target).toMatchObject({ ...request, ownerId: id, workspaceId: id });
  expect(git(path, "rev-parse", "main")).toBe(main);
  expect(git(path, "cat-file", "-t", request.baseOid)).toBe("commit\n");
  git(path, "commit", "-q", "--allow-empty", "-m", "reviewed");
  await expect(verify()).rejects.toMatchObject({ code: "conflict_checkout" });
  const revision = git(path, "rev-parse", "HEAD").trim();
  await expect(pipelines.verifyPrConflict(id, brief, { target, revision })).resolves.toEqual(
    target,
  );
  await expect(
    pipelines.verifyPrConflict(id, brief, { target: { ...target, ownerId: "other" }, revision }),
  ).rejects.toMatchObject({ code: "conflict_changed" });
  expectOnlyAllowedCalls();
});

it("refuses pending operations, untracked and staged files, and another branch at the same tip", async () => {
  const { path, request, verify } = await conflict();
  const check = () => expect(verify()).rejects.toMatchObject({ code: "conflict_checkout" });
  git(path, "switch", "-q", "-c", "borrowed");
  await check();
  git(path, "switch", "-q", "-");
  const pending = join(git(path, "rev-parse", "--absolute-git-dir").trim(), "MERGE_HEAD");
  writeFileSync(pending, `${request.headOid}\n`);
  await check();
  unlinkSync(pending);
  git(path, "config", "status.showUntrackedFiles", "no");
  writeFileSync(join(path, "local"), "edit");
  await check();
  git(path, "add", "local");
  await check();
  expect(git(path, "diff", "--cached", "--name-only")).toBe("local\n");
});

it("requires a strict first line, fresh same-repository evidence and both matching remote refs", async () => {
  const { id, line, origin, brief, request, change, verify } = await conflict();
  expect(await pipelines.verifyPrConflict(id, `Fix conflicts\n${brief}`)).toBeUndefined();
  await expect(
    pipelines.verifyPrConflict(id, brief.replace(request.headOid, "abc")),
  ).rejects.toThrow();
  change({ isCrossRepository: true });
  await expect(verify()).rejects.toMatchObject({ code: "gh_failed" });
  change({ isCrossRepository: false, headRefName: "other" });
  await expect(verify()).rejects.toMatchObject({ code: "conflict_changed" });
  change({ headRefName: line });
  git(origin, "update-ref", "refs/heads/main", request.headOid);
  await expect(verify()).rejects.toMatchObject({ code: "conflict_checkout" });
  git(origin, "update-ref", "refs/heads/main", request.baseOid);
  for (const drift of [{ baseRefName: "other" }, { headRefOid: request.baseOid }]) {
    change({ baseRefName: request.base, headRefOid: request.headOid });
    editGh((state) => {
      state.changeOnRef = drift;
    });
    await expect(verify()).rejects.toMatchObject({ code: "conflict_changed" });
  }
});

it("rejects missing, ambiguous or misdirected GitHub base refs", async () => {
  const { ref, verify } = await conflict();
  for (const response of [
    undefined,
    [ref],
    { ...ref, url: ref.url.replace("api.github.com", "other.example") },
    { ...ref, url: ref.url.replace("owner/repo", "owner/other") },
    { ...ref, url: `${ref.url}/other` },
    { ...ref, ref: "refs/heads/other" },
    { ...ref, object: { ...ref.object, type: "tag" } },
    { ...ref, object: { ...ref.object, sha: "abc" } },
  ]) {
    editGh((state) => {
      state.baseRef = response;
    });
    await expect(verify()).rejects.toMatchObject({ code: "gh_failed" });
  }
});

it("requires independent GitHub and Git tips on recheck and refuses an old pin", async () => {
  const { id, path, origin, brief, request, ref, change, verify } = await conflict();
  const target = await verify();
  assert(target);
  const recheck = () =>
    pipelines.verifyPrConflict(id, brief, { target, revision: request.headOid });
  const old = git(path, "rev-parse", "main").trim();
  editGh((state) => {
    state.baseRef = { ...ref, object: { ...ref.object, sha: old } };
  });
  await expect(recheck()).rejects.toMatchObject({ code: "conflict_changed" });
  editGh((state) => {
    state.baseRef = ref;
  });
  git(origin, "update-ref", "refs/heads/main", old);
  await expect(recheck()).rejects.toMatchObject({ code: "conflict_checkout" });
  change({ baseRefOid: old });
  const oldBrief = brief.replace(request.baseOid, old);
  await expect(pipelines.verifyPrConflict(id, oldBrief)).rejects.toMatchObject({
    code: "conflict_changed",
  });
  git(origin, "update-ref", "refs/heads/main", request.baseOid);
  git(origin, "update-ref", `refs/heads/${target.line}`, old);
  await expect(recheck()).rejects.toMatchObject({ code: "conflict_checkout" });
  git(origin, "update-ref", `refs/heads/${target.line}`, request.headOid);
  git(path, "config", "--add", "remote.origin.url", origin);
  await expect(recheck()).rejects.toMatchObject({ code: "conflict_checkout" });
});
