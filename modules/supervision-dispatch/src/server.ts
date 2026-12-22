import { createHash } from "node:crypto";
import { QuestionsKey } from "@pi-spore/mod-attention/server";
import { CardsKey, IsolatedStartKey } from "@pi-spore/mod-kanban/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { SupervisionKey } from "@pi-spore/mod-supervision/server";
import { SupervisionEvidenceKey } from "@pi-spore/mod-supervision-evidence/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import type { ServerModule } from "@pi-spore/module-api";
import { type Project, parse } from "@pi-spore/shared";
import Type from "typebox";
import { type DispatchResult, SupervisionDispatchKey } from "./contract.js";

export * from "./contract.js";

const MIGRATIONS = [
  `CREATE TABLE supervision_dispatch_grants (
    reference TEXT PRIMARY KEY,
    active INTEGER NOT NULL,
    authorization TEXT NOT NULL
  )`,
  `CREATE TABLE supervision_dispatch_claims (
    reference TEXT PRIMARY KEY,
    grantHash TEXT NOT NULL,
    cardId TEXT NOT NULL UNIQUE,
    versionId TEXT NOT NULL,
    slot INTEGER NOT NULL,
    workspaceId TEXT NOT NULL UNIQUE,
    setup TEXT,
    chatId TEXT,
    deliveryId TEXT,
    UNIQUE (versionId, slot)
  )`,
];

const strict = { additionalProperties: false };
const id = Type.String({ pattern: "^\\S+$" });
const positive = Type.Integer({ minimum: 1 });
const member = { projectId: id, versionId: id, cardId: id };
const Authorization = Type.Object(
  {
    ...member,
    permission: Type.Literal("start-and-plan"),
    isolation: Type.Literal("new"),
    base: Type.String({ pattern: "^(?![-./~])[^\\s:\\\\]+$" }),
    model: Type.Literal("spore/auto"),
    slot: positive,
    activeLimit: positive,
    bindings: Type.Array(Type.Object({ ...member, workspaceId: id }, strict)),
    publishedWorkspaces: Type.Optional(Type.Array(id, { uniqueItems: true })),
  },
  strict,
);
const Setup = Type.Object(
  {
    updatedAt: Type.Integer(),
    line: id,
    head: id,
    warnings: Type.Array(Type.String()),
  },
  strict,
);

interface Claim {
  grantHash: string;
  workspaceId: string;
  setup: string | null;
  chatId: string | null;
  deliveryId: string | null;
}

export const supervisionDispatchModule: ServerModule = {
  id: "supervision-dispatch",
  core: false,
  requires: [
    "attention",
    "kanban",
    "projects",
    "supervision",
    "supervision-evidence",
    "workspaces",
  ],
  setup(host) {
    const { store } = host;
    store.migrate("supervision-dispatch", MIGRATIONS);
    const cards = host.use(CardsKey);
    const startIsolated = host.use(IsolatedStartKey);
    const questions = host.use(QuestionsKey);
    const projects = host.use(ProjectsKey);
    const supervision = host.use(SupervisionKey);
    const evidence = host.use(SupervisionEvidenceKey);
    const workspaces = host.use(WorkspacesKey);

    function authorization(reference: string) {
      const row = store.get<{ authorization: string }>(
        "SELECT authorization FROM supervision_dispatch_grants WHERE reference = ? AND active = 1",
        reference,
      );
      if (!row) throw new Error("No active supervision authorization");
      return row.authorization;
    }

    const claim = (reference: string) =>
      store.get<Claim>("SELECT * FROM supervision_dispatch_claims WHERE reference = ?", reference);

    function receipt({ workspaceId, chatId, deliveryId }: Claim): DispatchResult {
      if (!chatId || !deliveryId) throw new Error("Incomplete start receipt");
      return { status: "started", workspaceId, chatId, deliveryId };
    }

    async function dispatch(reference: string): Promise<DispatchResult> {
      const prior = claim(reference);
      if (prior?.chatId || prior?.deliveryId) return receipt(prior);
      const raw = authorization(reference);
      const grant = parse(Authorization, JSON.parse(raw), "supervision authorization");
      const hash = createHash("sha256").update(raw).digest("hex");
      if (prior && prior.grantHash !== hash)
        throw new Error("Authorization changed after reservation");
      if (prior && !prior.setup)
        throw new Error(
          "Setup failed or was interrupted. Inspect the reservation before proceeding.",
        );
      const { projectId, cardId, versionId, base, model, slot, activeLimit } = grant;
      const workspaceId = prior?.workspaceId ?? host.newId();
      const path = { ...grant, exact: true };
      let project: Project;
      let initialHead: string | undefined;
      let checkEvidence: (() => void) | undefined;
      let setup = prior?.setup
        ? parse(Setup, JSON.parse(prior.setup), "workspace setup")
        : undefined;

      function check() {
        if (authorization(reference) !== raw) throw new Error("Supervision authorization changed");
        checkEvidence?.();
        const { draft, current } = supervision.review(project, { versionId });
        const plan = draft.members.find((m) => m.cardId === cardId);
        const live = current.find((m) => m.cardId === cardId);
        if (!plan || !live?.facts || live.changes.length)
          throw new Error(
            `Review the changed card: ${live?.changes.join(", ") || "missing member"}`,
          );
        const { facts } = live;
        if (
          facts.archived ||
          facts.workspaceId ||
          facts.blocked ||
          !["backlog", "ready"].includes(facts.column)
        )
          throw new Error("The card is not available for a new start");
        if (facts.unresolvedTarget || (plan.result.kind === "pr" && plan.result.base !== base))
          throw new Error("The authorized base does not match a resolved target");
        if (
          (facts.model && facts.model !== model) ||
          plan.slices.some((s) => s.pipeline !== "default")
        )
          throw new Error("The member needs a different model or pipeline");
        const places = workspaces.list({ projectId });
        if (
          plan.openDecisions.length ||
          questions.openDecisions(new Set(places.map((w) => w.id))).length
        )
          throw new Error("Resolve open project decisions first");
        if (
          activeLimit !== draft.activeLimit ||
          slot > activeLimit ||
          store.get(
            `SELECT 1 FROM supervision_dispatch_claims WHERE reference != ?
           AND (cardId = ? OR (versionId = ? AND slot = ?))`,
            reference,
            cardId,
            versionId,
            slot,
          )
        )
          throw new Error("The card or active slot is unavailable");
        if (setup) {
          const copy = workspaces.get(workspaceId);
          if (
            copy.projectId !== projectId ||
            copy.isolation !== "new" ||
            copy.state !== "active" ||
            copy.updatedAt !== setup.updatedAt ||
            copy.base !== base ||
            copy.line !== setup.line ||
            workspaces.archiving().has(workspaceId) ||
            cards.forWorkspace(workspaceId).length
          )
            throw new Error("The reserved workspace changed or is in use");
        }
      }

      await startIsolated(cardId, {
        projectId,
        workspaceId,
        model,
        base,
        origin: `Supervision plan reference: ${versionId}.`,
        check,
        async beforeSetup(workspace) {
          initialHead = await projects.vcsFor(project).changes?.head(workspace);
          if (!initialHead) throw new Error("Cannot identify the new checkout before setup");
        },
        async prepare(create) {
          project = await projects.get(projectId);
          check();
          const provider = projects.vcsFor(project);
          if (!provider.lines || !provider.changes || !provider.verifyCheckout)
            throw new Error("The provider cannot verify an isolated checkout");
          if (!(await provider.lines.list(project)).lines.includes(base))
            throw new Error("The authorized base is not available");
          const before = await evidence.preflight(path);
          if ("reason" in before) throw new Error(before.reason);
          check();
          if (!setup) {
            store.run(
              `INSERT INTO supervision_dispatch_claims (reference, grantHash, cardId, versionId, slot, workspaceId)
               VALUES (?, ?, ?, ?, ?, ?)`,
              reference,
              hash,
              cardId,
              versionId,
              slot,
              workspaceId,
            );
            const { workspace, steps, warnings } = await create();
            if (steps.some((step) => !step.ok))
              throw new Error("Workspace setup failed. Inspect the reserved copy.");
            if (!initialHead || !workspace.line || workspace.id !== workspaceId)
              throw new Error("Cannot identify the reserved checkout");
            setup = {
              updatedAt: workspace.updatedAt,
              line: workspace.line,
              head: initialHead,
              warnings,
            };
            store.run(
              "UPDATE supervision_dispatch_claims SET setup = ? WHERE reference = ?",
              JSON.stringify(setup),
              reference,
            );
          }
          check();
          const workspace = workspaces.get(workspaceId);
          const after = await evidence.verifyCreated(path, { workspace, warnings: setup.warnings });
          if ("reason" in after) throw new Error(after.reason);
          if ((before.status === "empty") !== (after.status === "empty"))
            throw new Error("The prerequisite path changed during setup");
          const lines = await provider.lines.list({ ...project, path: workspace.path });
          if (
            !lines.lines.includes(base) ||
            lines.current !== setup.line ||
            (await provider.changes.head(workspace)) !== setup.head
          )
            throw new Error("The checkout no longer matches the reserved branch and base");
          const proof = await provider.verifyCheckout(workspace, [setup.head], setup.warnings);
          if (!proof.ok) throw new Error(proof.reason);
          if (after.status === "verified") {
            await after.assertCurrent();
            checkEvidence = after.assertBindings;
          }
          return workspace;
        },
        complete(chatId, deliveryId) {
          const { changes } = store.run(
            `UPDATE supervision_dispatch_claims SET chatId = ?, deliveryId = ?
             WHERE reference = ? AND workspaceId = ? AND grantHash = ? AND setup IS NOT NULL AND deliveryId IS NULL`,
            chatId,
            deliveryId,
            reference,
            workspaceId,
            hash,
          );
          if (!changes) throw new Error("The reservation changed before delivery");
        },
      });
      const completed = claim(reference);
      if (!completed) throw new Error("Missing start receipt");
      return receipt(completed);
    }

    host.provide(SupervisionDispatchKey, {
      async dispatch(reference) {
        try {
          return await dispatch(reference);
        } catch (error) {
          return { status: "held", reason: (error as Error).message };
        }
      },
    });
  },
};
