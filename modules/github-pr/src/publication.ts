import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { HomeItemsKey } from "@pi-spore/mod-attention/server";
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
import type { CheckPublication, PullRequests } from "./contract.js";
import type { Gh, PrView } from "./gh.js";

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
}

const digest = (...fields: string[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const denied = () =>
  new ApiError(403, "publication_denied", "No live delegation for this publication");
const uncertain = () =>
  new ApiError(409, "publication_held", "Publication needs inspection on Home");

export function publications(
  host: ServerHost,
  gh: Gh,
  local: {
    stored(id: string): PullRequest | undefined;
    refusePending(id: string): void;
    changed(id: string): void;
    record(workspace: Workspace, view: PrView): void;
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
      .all<Publication>("SELECT * FROM github_pr_publications WHERE phase != 'published'")
      .filter(({ workspaceId }) => !busy.has(workspaceId))
      .map(({ workspaceId, reference, submittedAt: at, phase, number }) => ({
        workspaceId,
        reference,
        at,
        detail:
          phase === "confirmed"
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
    const pr = local.stored(id);
    return !!row && pr?.state === "open" && row.number === pr.number && row.url === pr.url;
  }

  async function prepare(caller: BridgeCaller, proposal: PublicationInspection, row?: Publication) {
    const { workspaceId } = caller;
    const { repository, base, line, headId, baseId } = proposal;
    const workspace = workspaces.get(workspaceId);
    const { projectId, path } = workspace;
    const authority = await check?.(caller, { projectId, repository, base, line });
    if (!authority || held(workspaceId)) throw denied();
    if (!pipelines.reviewedPublication)
      throw new ApiError(422, "not_supported", "No supervised review evidence provider");
    const review = await pipelines.reviewedPublication(caller, { base, line, headId });
    const recheck = () => {
      local.refusePending(workspaceId);
      authority.recheck();
      authority.requireRun(review.runId);
      review.recheck();
    };
    recheck();
    const provider = projects.vcsFor(await projects.get(projectId));
    const publish: (PublishOps & Partial<ReviewedPushOps>) | undefined = provider.publish;
    if (!publish?.prepareReviewedPush)
      throw new ApiError(422, "not_supported", "This project cannot pin a reviewed push");
    const send = await publish.prepareReviewedPush(path, {
      repository,
      line,
      headId,
      baseId,
      from: review.from,
      ...(row?.head && { expectedPriorHeadId: row.head }),
    });
    await gh.verifyTarget(path, proposal, row?.head ?? undefined, row?.number ?? undefined);
    recheck();
    return { authority, runId: review.runId, send, recheck, workspace };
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

  async function execute({ caller, operation, inspection }: Delegated): Promise<PullRequest> {
    const { workspaceId: id, agentId } = caller;
    if (caller.readOnly || !agentId || assigned?.(id) !== agentId) throw denied();
    if (held(id)) throw uncertain();
    if (busy.has(id))
      throw new ApiError(409, "publication_busy", "Publication already in progress");
    const proposal = Object.freeze({ ...inspection });
    const { repository, line, base, baseId, headId, title, body } = proposal;
    let row = load(id);
    if (operation === "update" && !row?.number) throw denied();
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
          `INSERT INTO github_pr_publications VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        );
        row = next;
      }
      if (!row || update) {
        const pushing: Publication = {
          workspaceId: id,
          reference,
          binding,
          intent,
          runId,
          phase: "pushing",
          submittedAt: host.now(),
          head: row?.head ?? null,
          number: row?.number ?? null,
          url: row?.url ?? null,
        };
        await first.send(() =>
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
        local.record(workspace, view);
      });
      return pr;
    } catch (error) {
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
    execute,
    preflightPublication,
    publicationHeld: held,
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
