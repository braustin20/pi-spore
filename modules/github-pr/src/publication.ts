import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { HomeItemsKey, type ProjectCall } from "@pi-spore/mod-attention/server";
import { PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { ProjectsKey, type PublishOps } from "@pi-spore/mod-projects/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import {
  ApiError,
  type BridgeCaller,
  type ReviewedPushOps,
  type ServerHost,
} from "@pi-spore/module-api";
import { PublicationInspection, type PullRequest, parse, type Workspace } from "@pi-spore/shared";
import type {
  CheckPublication,
  PublicationAssessment,
  PublicationTarget,
  PullRequests,
} from "./contract.js";
import type { Gh, PrView } from "./gh.js";
import { assessOpen, MergeEvidence } from "./readiness.js";

export const migration = `CREATE TABLE github_pr_publications (
  workspaceId TEXT PRIMARY KEY, reference TEXT NOT NULL UNIQUE,
  binding TEXT NOT NULL, intent TEXT NOT NULL, runId TEXT NOT NULL,
  phase TEXT NOT NULL, head TEXT, number INTEGER, url TEXT UNIQUE
);
CREATE TABLE github_pr_holds (workspaceId TEXT PRIMARY KEY);`;

interface Publication {
  workspaceId: string;
  reference: string;
  submittedAt: number;
  agentId: string | null;
  mergeSubmittedAt: number | null;
  mergeOid: string | null;
  binding: string;
  intent: string;
  runId: string;
  phase: "pushing" | "pushed" | "creating" | "confirmed" | "published";
  head: string | null;
  number: number | null;
  url: string | null;
}

export interface Delegated {
  caller: BridgeCaller;
  inspection: PublicationInspection;
  operation: "create" | "update";
  call: ProjectCall;
}

const digest = (...fields: string[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");
function matchesRevision(row: Publication, baseId: string) {
  const { head, binding, runId, intent } = row;
  return (
    head && ["create", "update"].some((op) => digest(binding, op, baseId, head, runId) === intent)
  );
}

const denied = () =>
  new ApiError(403, "publication_denied", "No live delegation for this publication");
const mismatch = () =>
  new ApiError(422, "idempotency_mismatch", "This tool call belongs to another publication");
const uncertain = () =>
  new ApiError(409, "publication_held", "Publication needs inspection on Home");

export function publications(
  host: ServerHost,
  gh: Gh,
  local: {
    stored(id: string): PrView | undefined;
    refusePending(id: string): void;
    changed(id: string): void;
    record(workspace: Workspace, view: PrView): void;
    merged(id: string, pr: PullRequest, mergeOid: string): void;
  },
) {
  const { store } = host;
  const home = host.use(HomeItemsKey);
  const pipelines = host.use(PipelinesKey);
  const projects = host.use(ProjectsKey);
  const workspaces = host.use(WorkspacesKey);
  let check: CheckPublication | undefined;
  let assigned: ((workspaceId: string) => string | undefined) | undefined;
  const busy = new Set<string>();
  const load = (id: string) =>
    store.get<Publication>("SELECT * FROM github_pr_publications WHERE workspaceId = ?", id);
  const held = (id: string) =>
    !!store.get("SELECT 1 FROM github_pr_holds WHERE workspaceId = ?", id);
  const hold = (id: string) => {
    if (store.run("INSERT OR IGNORE INTO github_pr_holds VALUES (?)", id).changes)
      local.changed(id);
  };
  // A process may have died after submission and before saving the receipt.
  store.run(`INSERT OR IGNORE INTO github_pr_holds SELECT workspaceId FROM github_pr_publications
    WHERE phase IN ('pushing', 'creating')`);

  function unreconciledPublications() {
    return store
      .all<Publication>(`SELECT * FROM github_pr_publications WHERE phase != 'published'
        OR (mergeSubmittedAt IS NOT NULL AND mergeOid IS NULL)`)
      .filter(({ workspaceId }) => !busy.has(workspaceId))
      .map(({ workspaceId, reference, submittedAt, mergeSubmittedAt, phase, number }) => ({
        workspaceId,
        reference,
        at: mergeSubmittedAt ?? submittedAt,
        detail:
          mergeSubmittedAt !== null
            ? `Merge submitted for PR #${number}. Verify it on GitHub before continuing. Do not retry.`
            : phase === "confirmed"
              ? `GitHub PR #${number} needs verification.`
              : phase === "pushed"
                ? "The branch was pushed. No PR was requested."
                : phase === "creating"
                  ? "PR creation was submitted but could not be confirmed."
                  : "The push was submitted but could not be confirmed.",
      }));
  }

  function ownsOpen(id: string) {
    const row = load(id);
    const pr = local.stored(id)?.pr;
    return !!row && pr?.state === "open" && row.number === pr.number && row.url === pr.url;
  }

  async function reviewedTarget(
    workspace: Workspace,
    {
      repository,
      line,
      headId,
      baseId,
    }: Pick<PublicationInspection, "repository" | "line" | "headId" | "baseId">,
    from: string,
    prior?: string,
  ) {
    const provider = projects.vcsFor(await projects.get(workspace.projectId));
    const publish: (PublishOps & Partial<ReviewedPushOps>) | undefined = provider.publish;
    if (!publish?.prepareReviewedPush)
      throw new ApiError(422, "not_supported", "This project cannot pin a reviewed push");
    return publish.prepareReviewedPush(workspace.path, {
      repository,
      line,
      headId,
      baseId,
      from,
      ...(prior && { expectedPriorHeadId: prior }),
    });
  }

  async function reviewRevision(
    caller: BridgeCaller,
    { base, line, headId }: Pick<PublicationInspection, "base" | "line" | "headId">,
  ) {
    const read = pipelines.reviewedPublication;
    if (!read) throw new ApiError(422, "not_supported", "No supervised review evidence provider");
    const revision = { base, line, headId };
    const review = await read(caller, revision);
    return {
      ...review,
      async verify() {
        const fresh = await read(caller, revision);
        if (fresh.runId !== review.runId || fresh.from !== review.from) throw uncertain();
      },
    };
  }

  async function inspect(
    target: PublicationTarget,
    launch?: () => void,
  ): Promise<PublicationAssessment> {
    const {
      workspaceId: id,
      agentId,
      reference,
      repository,
      line,
      base,
      nonblocking,
      routineBots,
    } = target;
    try {
      const row = load(id);
      if (
        row?.phase !== "published" ||
        !row.number ||
        !row.head ||
        row.reference !== reference ||
        row.agentId !== agentId
      )
        throw uncertain();
      const { number, url, head: headId, binding, runId } = row;
      if (url !== `https://${repository}/pull/${number}`) throw uncertain();
      const workspace = workspaces.get(id);
      const { projectId } = workspace;
      const project = await projects.get(projectId);
      const remote = async () => {
        const { pr, baseId } = await gh.verifyTarget(
          project.path,
          { repository, line, base, assess: true },
          headId,
          number,
        );
        if (
          !pr ||
          binding !==
            digest(projectId, id, agentId, reference, repository, line, base, pr.title, pr.body)
        )
          throw uncertain();
        return { pr, baseId };
      };
      const { pr, baseId } = await remote();

      function current() {
        const view = local.stored(id);
        if (!view) throw uncertain();
        const stored = view.pr;
        const now = workspaces.get(id);
        if (
          stored.url !== url ||
          stored.number !== number ||
          stored.line !== line ||
          stored.base !== base ||
          stored.headId !== headId ||
          now.projectId !== projectId ||
          now.line !== line ||
          !isDeepStrictEqual(load(id), row, { skipPrototype: true })
        )
          throw uncertain();
        return { ...view, workspace: now };
      }
      if (pr.state === "MERGED") {
        const {
          mergeCommit: { oid: mergeOid },
        } = parse(MergeEvidence, pr, "merge evidence");
        const stored = current();
        if (
          stored.pr.state === "closed" ||
          (stored.pr.state === "merged" && !stored.mergeOid) ||
          (stored.mergeOid && stored.mergeOid !== mergeOid) ||
          (row.mergeOid && row.mergeOid !== mergeOid)
        )
          throw uncertain();
        return { state: "merged", number, headId, mergeOid };
      }

      if (
        pr.state !== "OPEN" ||
        row.mergeSubmittedAt !== null ||
        row.mergeOid ||
        !matchesRevision(row, baseId)
      )
        throw uncertain();
      const result = assessOpen(pr, baseId, nonblocking, routineBots);
      const authority =
        launch && result.state === "ready"
          ? await check?.({ workspaceId: id, agentId }, { projectId, repository, base, line })
          : undefined;
      const review = await reviewRevision({ workspaceId: id, agentId }, { base, line, headId });
      if (review.runId !== runId) throw uncertain();
      await reviewedTarget(workspace, { repository, line, headId, baseId }, review.from);
      const recheck = () => {
        review.recheck();
        local.refusePending(id);
        const stored = current();
        if (
          held(id) ||
          busy.has(id) ||
          stored.pr.state !== "open" ||
          stored.mergeOid ||
          stored.workspace.state !== "active" ||
          stored.workspace.path !== workspace.path
        )
          throw uncertain();
      };
      recheck();
      if (!launch || result.state !== "ready") return result;
      if (!authority || authority.reference !== reference) throw denied();
      await review.verify();
      const fresh = await remote();
      if (fresh.pr.state !== "OPEN" || fresh.baseId !== baseId) throw uncertain();
      const final = assessOpen(fresh.pr, baseId, nonblocking, routineBots);
      if (final.state !== "ready") return final;
      let submitted = false;
      try {
        await gh
          .merge(project.path, number, headId, {
            repository,
            submit() {
              store.transaction(() => {
                recheck();
                authority.recheck();
                authority.requireRun(runId);
                launch();
                store.run(
                  "UPDATE github_pr_publications SET mergeSubmittedAt = ? WHERE workspaceId = ?",
                  host.now(),
                  id,
                );
              });
              submitted = true;
              busy.add(id);
            },
          })
          .catch(() => {
            if (!submitted) throw uncertain();
          });
        // Even a timeout may have merged. Only an exact read can settle this submission.
        return await reconcileMerge(id);
      } finally {
        if (submitted) {
          busy.delete(id);
          local.changed(id);
          home.changed();
        }
      }
    } catch {
      return {
        state: "hold",
        reason: "Cannot verify the owned PR, reviewed revision and GitHub evidence",
      };
    }
  }

  async function verifyMerged(id: string) {
    const row = load(id);
    const stored = local.stored(id);
    const pr = stored?.pr;
    if (row?.phase !== "published" || !pr || !row.url) throw uncertain();
    // Older receipts have no chat ID. They can prove an exact merge, never authorize a send.
    if (row.agentId === null) {
      const workspace = workspaces.get(id);
      const project = await projects.get(workspace.projectId);
      const fresh = await gh.view(project.path, row.url);
      const { number, headId } = pr;
      if (
        !fresh?.mergeOid ||
        fresh.pr.state !== "merged" ||
        pr.state === "closed" ||
        row.number !== number ||
        row.url !== pr.url ||
        row.head !== headId ||
        pr.line !== workspace.line ||
        pr.base !== workspace.base ||
        fresh.pr.url !== row.url ||
        fresh.pr.number !== number ||
        fresh.pr.headId !== headId ||
        fresh.pr.line !== pr.line ||
        fresh.pr.base !== pr.base ||
        (stored.mergeOid && stored.mergeOid !== fresh.mergeOid) ||
        (row.mergeOid && row.mergeOid !== fresh.mergeOid) ||
        !isDeepStrictEqual(row, load(id)) ||
        !isDeepStrictEqual(stored, local.stored(id))
      )
        throw uncertain();
      return { pr, result: { state: "merged" as const, number, headId, mergeOid: fresh.mergeOid } };
    }
    const result = await inspect({
      workspaceId: id,
      agentId: row.agentId,
      reference: row.reference,
      repository: row.url.slice("https://".length, row.url.lastIndexOf("/pull/")),
      line: pr.line,
      base: pr.base,
    });
    if (result.state !== "merged" || !isDeepStrictEqual(row, load(id))) throw uncertain();
    return { result, pr };
  }

  async function reconcileMerge(id: string): Promise<PublicationAssessment> {
    try {
      const { result, pr } = await verifyMerged(id);
      store.transaction(() => {
        const row = load(id);
        if (row?.mergeOid === result.mergeOid) return;
        if (
          row?.phase !== "published" ||
          row.head !== result.headId ||
          row.mergeOid ||
          !ownsOpen(id)
        )
          throw uncertain();
        store.run(
          "UPDATE github_pr_publications SET mergeOid = ? WHERE workspaceId = ?",
          result.mergeOid,
          id,
        );
        local.merged(id, pr, result.mergeOid);
      });
      return result;
    } catch {
      return { state: "hold", reason: "Verify the merge on GitHub. Do not retry the submission." };
    }
  }

  async function manualSend<T>(id: string, send: () => Promise<T>) {
    if (!load(id) && !assigned?.(id)) return send();
    if (busy.has(id) || load(id)?.mergeSubmittedAt != null) throw uncertain();
    busy.add(id);
    try {
      return await send();
    } finally {
      busy.delete(id);
      local.changed(id);
    }
  }

  async function prepare(caller: BridgeCaller, proposal: PublicationInspection, row?: Publication) {
    const { workspaceId } = caller;
    const { repository, base, line, headId } = proposal;
    const workspace = workspaces.get(workspaceId);
    const { projectId, path } = workspace;
    const authority = await check?.(caller, { projectId, repository, base, line });
    if (!authority || held(workspaceId) || load(workspaceId)?.mergeSubmittedAt != null)
      throw denied();
    const review = await reviewRevision(caller, proposal);
    const recheck = () => {
      local.refusePending(workspaceId);
      authority.recheck();
      authority.requireRun(review.runId);
      if (row?.phase === "published") authority.requireRun(row.runId);
      review.recheck();
    };
    recheck();
    const send = await reviewedTarget(workspace, proposal, review.from, row?.head ?? undefined);
    if (row?.phase === "published" && row.head !== headId) {
      const { update } = authority;
      if (!update || update.runId !== review.runId || !row.head || !row.number) throw uncertain();
      const { pr, baseId } = await gh.verifyTarget(
        path,
        { repository, line, base, assess: true },
        row.head,
        row.number,
      );
      if (
        pr?.state !== "OPEN" ||
        pr.title !== proposal.title ||
        pr.body !== proposal.body ||
        baseId !== proposal.baseId ||
        !matchesRevision(row, baseId)
      )
        throw uncertain();
      const fresh = assessOpen(pr, baseId, update.nonblocking, update.routineBots);
      if (fresh.state !== "routine" || fresh.digest !== update.digest) throw uncertain();
    } else {
      if (row?.phase === "pushed") await review.verify();
      await gh.verifyTarget(path, proposal, row?.head ?? undefined, row?.number ?? undefined);
    }
    recheck();
    return { authority, runId: review.runId, send, verify: review.verify, recheck, workspace };
  }

  const preflightPublication: PullRequests["preflightPublication"] = async (
    identity,
    inspection,
  ) => {
    const proposal = Object.freeze(
      parse(PublicationInspection, { ...inspection }, "publication inspection"),
    );
    const {
      authority: { reference, generation, ticket },
      runId,
    } = await prepare({ ...identity }, proposal);
    return { reference, generation, ticket, runId, proposal };
  };

  // The HTTP response cache can expire or miss a crash before the response was written.
  function receipt({ caller, operation, inspection, call }: Delegated) {
    const request = digest(caller.workspaceId, operation, call.hash);
    const prior = store.get<{ request: string; number: number | null }>(
      "SELECT request, number FROM github_pr_calls WHERE callKey = ?",
      call.key,
    );
    if (!prior) {
      store.run("INSERT INTO github_pr_calls (callKey, request) VALUES (?, ?)", call.key, request);
      return;
    }
    if (prior.request !== request) throw mismatch();
    if (prior.number)
      return {
        number: prior.number,
        url: `https://${inspection.repository}/pull/${prior.number}`,
        headId: inspection.headId,
      };
  }

  async function execute({ caller, operation, inspection, call }: Delegated): Promise<PullRequest> {
    const { workspaceId: id, agentId } = caller;
    if (caller.readOnly || !agentId || assigned?.(id) !== agentId) throw denied();
    if (held(id) || load(id)?.mergeSubmittedAt != null) throw uncertain();
    if (busy.has(id))
      throw new ApiError(409, "publication_busy", "Publication already in progress");
    const proposal = Object.freeze({ ...inspection });
    const { repository, line, base, baseId, headId, title, body } = proposal;
    let row = load(id);
    if ((row && row.agentId !== agentId) || (operation === "update" && !row?.number))
      throw denied();
    busy.add(id);
    try {
      const first = await prepare(caller, proposal, row);
      const {
        workspace,
        runId,
        authority: { reference },
      } = first;
      const binding = digest(
        workspace.projectId,
        id,
        agentId,
        reference,
        repository,
        line,
        base,
        title,
        body,
      );
      const intent = digest(binding, operation, baseId, headId, runId);
      if (
        !store.run(
          "UPDATE github_pr_calls SET intent = ? WHERE callKey = ? AND (intent IS NULL OR intent = ?)",
          intent,
          call.key,
          intent,
        ).changes
      )
        throw mismatch();
      const update = operation === "update" && row?.phase === "published" && row.head !== headId;
      if (
        row &&
        (row.binding !== binding ||
          row.reference !== reference ||
          (update ? row.runId === runId : row.intent !== intent) ||
          (row.phase === "published" && !ownsOpen(id)))
      )
        throw uncertain();

      function recheck() {
        first.recheck();
        if (held(id) || !isDeepStrictEqual(load(id), row, { skipPrototype: true }))
          throw uncertain();
      }
      function save(next: Publication) {
        store.run(
          `INSERT INTO github_pr_publications VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
          ON CONFLICT(workspaceId) DO UPDATE SET intent=excluded.intent, runId=excluded.runId,
          phase=excluded.phase, head=excluded.head, number=excluded.number, url=excluded.url,
          submittedAt=excluded.submittedAt`,
          id,
          reference,
          binding,
          next.intent,
          next.runId,
          next.phase,
          next.head,
          next.number,
          next.url,
          next.submittedAt,
          agentId,
        );
        row = next;
      }
      if (!row || update) {
        const pushing: Publication = {
          workspaceId: id,
          reference,
          agentId,
          mergeSubmittedAt: null,
          mergeOid: null,
          binding,
          intent,
          runId,
          phase: "pushing",
          submittedAt: host.now(),
          head: row?.head ?? null,
          number: row?.number ?? null,
          url: row?.url ?? null,
        };
        await first.send(first.verify, () =>
          store.transaction(() => {
            recheck();
            save(pushing);
          }),
        );
        save({ ...pushing, head: headId, phase: update ? "confirmed" : "pushed" });
      }
      recheck();
      if (!row || row.head !== headId) throw uncertain();
      if (row.phase === "pushed") {
        const ready = await prepare(caller, proposal, row);
        const creating = { ...row, phase: "creating", submittedAt: host.now() } as const;
        store.transaction(() => {
          recheck();
          ready.recheck();
          save(creating);
        });
        const created = await gh.create(workspace.path, {
          repository,
          line,
          base,
          title,
          body,
          draft: false,
        });
        save({ ...creating, ...created, phase: "confirmed" });
      }
      recheck();
      const { number, url } = row;
      if (!number || url !== `https://${repository}/pull/${number}`) throw uncertain();
      if (row.phase !== "published")
        await gh.verifyTarget(workspace.path, proposal, headId, number);
      const view = await gh.view(workspace.path, String(number), repository);
      if (!view) throw uncertain();
      const { pr } = view;
      if (
        pr.number !== number ||
        pr.url !== url ||
        pr.base !== base ||
        pr.line !== line ||
        pr.state !== "open" ||
        pr.headId !== headId ||
        pr.title !== title
      )
        throw uncertain();
      const published = { ...row, phase: "published" } as const;
      store.transaction(() => {
        recheck();
        save(published);
        store.run("UPDATE github_pr_calls SET number = ? WHERE callKey = ?", number, call.key);
        local.record(workspace, view);
      });
      return pr;
    } catch (error) {
      if (error instanceof ApiError && error.code === "idempotency_mismatch") throw error;
      if (
        error instanceof ApiError &&
        error.code === "supervision_denied" &&
        row?.phase !== "creating" &&
        row?.phase !== "pushing"
      )
        throw denied();
      hold(id);
      throw uncertain();
    } finally {
      busy.delete(id);
      if (row && row.phase !== "published") home.changed();
    }
  }
  return {
    receipt,
    execute,
    manualSend,
    assessPublication: (target: PublicationTarget) => inspect(target),
    mergePublication: inspect,
    reconcileMerge,
    verifyMerged,
    preflightPublication,
    async publicationRepository(projectId: string, bases: string[]) {
      const project = await projects.get(projectId);
      const publish: (PublishOps & Partial<ReviewedPushOps>) | undefined =
        projects.vcsFor(project).publish;
      if (!publish?.publicationRepository || !publish.prepareReviewedPush) return;
      try {
        const repository = await publish.publicationRepository(project.path);
        for (const base of bases)
          if (!(await gh.verifyBase(project.path, repository, base))) return;
        return repository;
      } catch {
        // Unverifiable targets cannot be offered; Git diagnostics may include credentials.
        return undefined;
      }
    },
    publicationHeld: held,
    publicationStatus(id: string) {
      const row = load(id);
      if (row)
        return {
          busy: busy.has(id),
          published: row.phase === "published",
          runId: row.runId,
          head: row.head,
          number: row.number,
          mergeSubmittedAt: row.mergeSubmittedAt,
          mergeOid:
            row.mergeOid ?? (row.agentId === null ? (local.stored(id)?.mergeOid ?? null) : null),
        };
    },
    unreconciledPublications,
    ownsOpen,
    bound: (id: string) => !!load(id) || held(id) || !!assigned?.(id),
    setPublicationAuthority(authority: CheckPublication, chat: NonNullable<typeof assigned>) {
      if (check) throw new Error("Publication authority already registered");
      check = authority;
      assigned = chat;
    },
    async publicationAuthority(...args: Parameters<CheckPublication>) {
      if (!check) throw new ApiError(422, "not_supported", "No publication authority registered");
      return check(...args);
    },
  };
}
