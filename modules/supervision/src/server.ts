import { createHash } from "node:crypto";
import { CardsKey } from "@pi-spore/mod-kanban/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  type Card,
  type Project,
  parse,
  SupervisionDraft,
  type SupervisionReview,
} from "@pi-spore/shared";
import Type from "typebox";
import { SupervisionKey } from "./contract.js";
import { independentWork } from "./graph.js";

export * from "./contract.js";

const MIGRATIONS = [
  `CREATE TABLE supervision_versions (
    sequence INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL,
    version_id TEXT NOT NULL UNIQUE,
    call_key TEXT NOT NULL UNIQUE,
    body_hash TEXT NOT NULL,
    snapshot TEXT NOT NULL
  )`,
  "CREATE INDEX supervision_latest ON supervision_versions (project_id, sequence)",
];

const Snapshot = Type.Object({
  draft: SupervisionDraft,
  targetHash: Type.String(),
  scopeHashes: Type.Record(Type.String(), Type.String()),
});
const read = (snapshot: string) => parse(Snapshot, JSON.parse(snapshot), "supervision version");
const digest = (values: string[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
const targetHash = (project: Omit<Project, "traits">) =>
  digest([project.id, project.vcs, project.path]);
const scopeHash = (card: Card) => digest([card.title, card.body]);

type Member = SupervisionDraft["members"][number];
type Facts = Member["facts"];

function factsFor(
  card: Card,
  result: Member["result"],
  members: Set<string>,
  canPublish: boolean,
): Facts {
  return {
    ...(card.model && { model: card.model }),
    column: card.column,
    archived: card.archivedAt !== undefined,
    ...(card.workspaceId && { workspaceId: card.workspaceId }),
    blocked: card.blocked,
    blockers: card.blockedBy.map((b) =>
      b.kind === "card"
        ? { kind: b.kind, id: b.id, member: members.has(b.id), status: b.column, open: b.open }
        : { kind: b.kind, id: b.id, status: b.state, open: b.open },
    ),
    unresolvedTarget: result.kind === "pr" && (result.base === null || !canPublish),
  };
}

function sameDependencies(before: Facts, now: Facts) {
  const refs = new Set(before.blockers.map((b) => `${b.kind}:${b.id}`));
  return (
    refs.size === now.blockers.length && now.blockers.every((b) => refs.has(`${b.kind}:${b.id}`))
  );
}

export const supervisionModule: ServerModule = {
  id: "supervision",
  requires: ["kanban", "projects"],
  core: false,
  setup(host) {
    const { store } = host;
    store.migrate("supervision", MIGRATIONS);
    const cards = host.use(CardsKey);
    const projects = host.use(ProjectsKey);

    function version(projectId: string, versionId?: string) {
      const row = store.get<{ snapshot: string }>(
        `SELECT snapshot FROM supervision_versions WHERE project_id = ?
         AND (? IS NULL OR version_id = ?) ORDER BY sequence DESC LIMIT 1`,
        projectId,
        versionId ?? null,
        versionId ?? null,
      );
      if (!row)
        throw new ApiError(404, "draft_not_found", "No such supervision draft in this project");
      return read(row.snapshot);
    }

    function member(projectId: string, id: string) {
      const card = cards.get(id);
      if (card.projectId !== projectId) throw new ApiError(404, "card_not_found", `No card ${id}`);
      return card;
    }

    host.provide(SupervisionKey, {
      propose(project, call, { selection, plans, activeLimit = 2 }) {
        return store.transaction(() => {
          const prior = store.get<{ project_id: string; body_hash: string; snapshot: string }>(
            "SELECT project_id, body_hash, snapshot FROM supervision_versions WHERE call_key = ?",
            call.key,
          );
          if (prior) {
            if (prior.project_id !== project.id || prior.body_hash !== call.hash)
              throw new ApiError(422, "idempotency_mismatch", "This tool call id was already used");
            return read(prior.snapshot).draft;
          }

          const selected =
            "label" in selection
              ? cards.list({ projectId: project.id, label: selection.label })
              : ("cardIds" in selection
                  ? selection.cardIds
                  : version(project.id, selection.revisionOf).draft.members.map((m) => m.cardId)
                ).map((id) => member(project.id, id));
          const ids = new Set(selected.map((card) => card.id));
          const byId = new Map(plans.map((plan) => [plan.cardId, plan]));
          if (
            !ids.size ||
            ids.size !== selected.length ||
            ids.size !== plans.length ||
            byId.size !== plans.length
          )
            throw new ApiError(
              422,
              "invalid_members",
              "Select distinct cards and give one plan per card",
            );

          const canPublish = !!projects.vcsFor(project).publish;
          const members = independentWork(
            selected.map((card) => {
              const plan = byId.get(card.id);
              if (!plan) throw new ApiError(422, "missing_plan", `No plan for card ${card.id}`);
              return { ...plan, facts: factsFor(card, plan.result, ids, canPublish) };
            }),
          );
          const draft: SupervisionDraft = {
            versionId: host.newId(),
            createdAt: host.now(),
            projectId: project.id,
            vcs: project.vcs,
            isolation: "new",
            selection,
            activeLimit,
            allowedPipelines: [
              ...new Set(plans.flatMap((plan) => plan.slices.map((s) => s.pipeline))),
            ],
            members,
          };
          const snapshot = {
            draft,
            targetHash: targetHash(project),
            scopeHashes: Object.fromEntries(selected.map((card) => [card.id, scopeHash(card)])),
          };
          store.run(
            `INSERT INTO supervision_versions (project_id, version_id, call_key, body_hash, snapshot)
             VALUES (?, ?, ?, ?, ?)`,
            project.id,
            draft.versionId,
            call.key,
            call.hash,
            JSON.stringify(snapshot),
          );
          return draft;
        });
      },
      superseded(projectId, versionId) {
        const versions = store.all<{ id: string; parent: string | null }>(
          `SELECT version_id AS id, json_extract(snapshot, '$.draft.selection.revisionOf') AS parent
           FROM supervision_versions WHERE project_id = ? ORDER BY sequence`,
          projectId,
        );
        const roots = new Map<string, string>();
        for (const { id, parent } of versions) {
          const root = parent ? (roots.get(parent) ?? parent) : id;
          if (roots.get(versionId) === root) return true;
          roots.set(id, root);
        }
        return false;
      },
      review(project, { versionId }) {
        const { draft, targetHash: savedTarget, scopeHashes } = version(project.id, versionId);
        const ids = new Set(draft.members.map((m) => m.cardId));
        const canPublish = !!projects.vcsFor(project).publish;
        const targetChanged = savedTarget !== targetHash(project);
        const current = draft.members.map(
          ({ cardId, result, facts: before }): SupervisionReview["current"][number] => {
            let card: Card;
            try {
              card = member(project.id, cardId);
            } catch (error) {
              if (error instanceof ApiError && error.code === "card_not_found")
                return { cardId, changes: ["missing"] };
              throw error;
            }
            const facts = factsFor(card, result, ids, canPublish);
            const changes: SupervisionReview["current"][number]["changes"] = [];
            if (scopeHashes[cardId] !== scopeHash(card)) changes.push("scope");
            if (targetChanged || facts.unresolvedTarget !== before.unresolvedTarget)
              changes.push("target");
            if (facts.model !== before.model) changes.push("model");
            if (!sameDependencies(before, facts)) changes.push("dependencies");
            if (
              facts.column !== before.column ||
              facts.workspaceId !== before.workspaceId ||
              facts.archived !== before.archived
            )
              changes.push("availability");
            return { cardId, facts, changes };
          },
        );
        return { draft, current };
      },
    });
  },
};
