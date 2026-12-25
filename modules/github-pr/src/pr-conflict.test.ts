import { unlinkSync, writeFileSync } from "node:fs";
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
  setUp,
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
  change({ baseRefOid: baseOid, isCrossRepository: false });
  const request = { number: 1, base: "main", headOid, baseOid };
  const brief = `PR-conflict: ${JSON.stringify(request)}\nRepair this PR.`;
  return {
    id,
    path,
    line: workspace.line,
    origin,
    request,
    brief,
    change,
    verify: () => pipelines.verifyPrConflict(id, brief),
  };
}

it("obtains only the pinned base and rechecks a later local revision against the original PR", async () => {
  const { id, path, brief, request, verify } = await conflict();
  const main = git(path, "rev-parse", "main");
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
});
