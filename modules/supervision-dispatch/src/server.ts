import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AgentsKey, DeliveryAdmissionKey } from "@pi-spore/mod-agents/server";
import { QuestionsKey } from "@pi-spore/mod-attention/server";
import { BridgeKey } from "@pi-spore/mod-bridge/server";
import { PullRequestsKey } from "@pi-spore/mod-github-pr/server";
import { CardsKey, IsolatedStartKey } from "@pi-spore/mod-kanban/server";
import { PipelineAdmissionKey, PipelineReturnsKey } from "@pi-spore/mod-pipelines/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { SupervisionKey } from "@pi-spore/mod-supervision/server";
import { SupervisionEvidenceKey } from "@pi-spore/mod-supervision-evidence/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import { type Project, parse, parseJsonBody } from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import { type DispatchResult, SupervisionDispatchKey } from "./contract.js";
import { Control, MIGRATIONS, planSlots } from "./slots.js";

export * from "./contract.js";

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
    activeLimit: positive,
    bindings: Type.Array(
      Type.Union([
        Type.Object({ ...member, workspaceId: id }, strict),
        Type.Object({ ...member, reference: id }, strict),
      ]),
    ),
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

type Authorization = Static<typeof Authorization>;
type Setup = Static<typeof Setup>;
const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");
const denied = (reason: string) => new ApiError(403, "supervision_denied", reason);

interface Claim {
  reference: string;
  cardId: string;
  versionId: string;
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
    "agents",
    "attention",
    "bridge",
    "github-pr",
    "kanban",
    "pipelines",
    "projects",
    "supervision",
    "supervision-evidence",
    "workspaces",
  ],
  setup(host) {
    const { store } = host;
    store.migrate("supervision-dispatch", MIGRATIONS);
    const agents = host.use(AgentsKey);
    const cards = host.use(CardsKey);
    const prs = host.use(PullRequestsKey);
    const startIsolated = host.use(IsolatedStartKey);
    const questions = host.use(QuestionsKey);
    const projects = host.use(ProjectsKey);
    const supervision = host.use(SupervisionKey);
    const evidence = host.use(SupervisionEvidenceKey);
    const workspaces = host.use(WorkspacesKey);

    const slots = planSlots(store);
    host.routes.post("/plans/control", async (c) => {
      const request = parseJsonBody(Control, await c.req.text(), "supervision plan control");
      return c.json(slots.control(request));
    });

    const claim = (reference: string) =>
      store.get<Claim>("SELECT * FROM supervision_dispatch_claims WHERE reference = ?", reference);

    function authorization(reference: string) {
      const read = () =>
        store.get<{ authorization: string; versionId: string; cardId: string; grantHash: string }>(
          `SELECT authorization, versionId, cardId, grantHash FROM supervision_dispatch_grants
           JOIN supervision_dispatch_members USING (reference) WHERE reference = ? AND active = 1`,
          reference,
        );
      const row = read();
      const plan = row && slots.plan(row.versionId);
      if (!row || plan?.state !== "active") throw denied("No active supervision authorization");
      const grant = parse(
        Authorization,
        JSON.parse(row.authorization),
        "supervision authorization",
      );
      if (
        digest(row.authorization) !== row.grantHash ||
        grant.cardId !== row.cardId ||
        grant.versionId !== plan.versionId ||
        grant.projectId !== plan.projectId ||
        grant.activeLimit !== plan.activeLimit
      )
        throw denied("The authorization does not match the approved plan");
      const bindings = grant.bindings.map((binding) => {
        const { projectId, versionId, cardId } = binding;
        const source = store.get<{ reference: string; workspaceId: string | null }>(
          `SELECT reference, CASE WHEN chatId IS NOT NULL AND deliveryId IS NOT NULL THEN workspaceId END AS workspaceId
           FROM supervision_dispatch_members
           LEFT JOIN supervision_dispatch_claims USING (versionId, cardId, reference, grantHash)
           WHERE versionId = ? AND cardId = ?`,
          plan.versionId,
          cardId,
        );
        if (!source && "workspaceId" in binding) return binding;
        if (
          !("reference" in binding) ||
          binding.reference !== source?.reference ||
          projectId !== plan.projectId ||
          versionId !== plan.versionId ||
          !source.workspaceId
        )
          throw denied("Need the agreed predecessor's dispatch receipt");
        return { projectId, versionId, cardId, workspaceId: source.workspaceId };
      });
      return {
        grant,
        plan,
        hash: row.grantHash,
        path: { ...grant, bindings, exact: true },
        recheck() {
          if (
            !isDeepStrictEqual(row, read()) ||
            !isDeepStrictEqual(plan, slots.plan(plan.versionId))
          )
            throw denied("Supervision authorization changed");
        },
      };
    }

    function receipt({ workspaceId, chatId, deliveryId }: Claim): DispatchResult {
      if (!chatId || !deliveryId) throw new Error("Incomplete start receipt");
      return { status: "started", workspaceId, chatId, deliveryId };
    }

    function checkMember(project: Project, grant: Authorization, workspaceId?: string) {
      const { projectId, versionId, cardId, model, base } = grant;
      const { draft, current } = supervision.review(project, { versionId });
      const plan = draft.members.find((m) => m.cardId === cardId);
      const live = current.find((m) => m.cardId === cardId);
      if (!plan || !live?.facts || live.changes.some((c) => c !== "availability" || !workspaceId))
        throw denied(`Review the changed card: ${live?.changes.join(", ") || "missing member"}`);
      const { facts } = live;
      const pr =
        workspaceId && facts.column === "review" && plan.result.kind === "pr"
          ? prs.storedOpen(workspaceId)
          : undefined;
      if (
        facts.archived ||
        facts.blocked ||
        facts.workspaceId !== workspaceId ||
        (workspaceId
          ? facts.column !== "in-progress" &&
            !(pr && pr.base === base && pr.line === workspaces.get(workspaceId).line)
          : !["backlog", "ready"].includes(facts.column))
      )
        throw denied("The card is not available for this work");
      if (facts.unresolvedTarget || (plan.result.kind === "pr" && plan.result.base !== base))
        throw denied("The authorized base does not match a resolved target");
      if (
        (facts.model && facts.model !== model) ||
        plan.slices.some((s) => !draft.allowedPipelines.includes(s.pipeline))
      )
        throw denied("The member needs a different model or pipeline");
      const places = workspaces.list({ projectId });
      if (
        plan.openDecisions.length ||
        questions.openDecisions(new Set(places.map((w) => w.id))).length
      )
        throw denied("Resolve open project decisions first");
      if (draft.projectId !== projectId || draft.versionId !== versionId)
        throw denied("The authorization does not match the plan");
      return plan;
    }

    function checkWorkspace(workspaceId: string, grant: Authorization, setup: Setup) {
      const copy = workspaces.get(workspaceId);
      if (
        copy.projectId !== grant.projectId ||
        copy.isolation !== "new" ||
        copy.planner ||
        copy.state !== "active" ||
        copy.updatedAt !== setup.updatedAt ||
        copy.base !== grant.base ||
        copy.line !== setup.line ||
        workspaces.archiving().has(workspaceId)
      )
        throw denied("The reserved workspace changed or is unavailable");
      return copy;
    }

    async function verifyTarget(
      project: Project,
      workspaceId: string,
      grant: Authorization,
      setup: Setup,
    ) {
      const workspace = checkWorkspace(workspaceId, grant, setup);
      const provider = projects.vcsFor(project);
      const lines = await provider.lines?.list({ ...project, path: workspace.path });
      if (
        !lines?.lines.includes(grant.base) ||
        lines.current !== setup.line ||
        !provider.verifyCheckout
      )
        throw denied("The checkout no longer matches the reserved branch and base");
      const proof = await provider.verifyCheckout(workspace, [setup.head], setup.warnings);
      if (!proof.ok) throw denied(proof.reason);
    }

    async function prepareCoverage(
      workspaceId: string,
      agentId: string | undefined,
      returning = false,
    ) {
      const reserved = store.get<Claim>(
        "SELECT * FROM supervision_dispatch_claims WHERE workspaceId = ? OR chatId = ?",
        workspaceId,
        agentId ?? null,
      );
      if (!reserved) return;
      const { reference, grantHash, chatId, deliveryId } = reserved;
      if (
        !reserved.setup ||
        !deliveryId ||
        !chatId ||
        chatId !== agentId ||
        reserved.workspaceId !== workspaceId
      )
        throw denied("This is not the dispatched chat");
      const slot = slots.slot(reference);
      if (slot?.state !== (returning ? "queued" : "active"))
        throw denied("The workspace does not hold the required slot");
      const auth = authorization(reference);
      const { grant } = auth;
      const { projectId, versionId, cardId, model } = grant;
      if (reserved.cardId !== cardId || reserved.versionId !== versionId || grantHash !== auth.hash)
        throw denied("The reservation does not match the authorization");
      const setup = parse(Setup, JSON.parse(reserved.setup), "workspace setup");
      const project = await projects.get(projectId);
      const check = () => {
        auth.recheck();
        if (
          !isDeepStrictEqual(slot, slots.slot(reference)) ||
          !isDeepStrictEqual(reserved, claim(reference))
        )
          throw denied("Supervision changed during admission");
        const chat = agents.get(chatId);
        if (
          chat.workspaceId !== workspaceId ||
          chat.kind !== "worker" ||
          chat.role !== "orchestrator" ||
          !chat.active ||
          agents.isClosed(chat.id) ||
          agents.liveState(chat.id).model !== model
        )
          throw denied("The dispatched chat or its model changed");
        checkWorkspace(workspaceId, grant, setup);
        const linked = cards.forWorkspace(workspaceId);
        if (linked.length !== 1 || linked[0]?.id !== cardId)
          throw denied("The workspace card link changed");
        const { outcome, scope, slices, checks, result } = checkMember(project, grant, workspaceId);
        const allowedPipelines = [...new Set(slices.map((s) => s.pipeline))];
        return { versionId, cardId, outcome, scope, slices, checks, result, allowedPipelines };
      };
      const plan = check();
      const evidenceNow = await evidence.verifyCreated(auth.path, {
        workspace: workspaces.get(workspaceId),
        warnings: setup.warnings,
      });
      if ("reason" in evidenceNow) throw denied(evidenceNow.reason);
      await verifyTarget(project, workspaceId, grant, setup);
      return {
        plan,
        grantHash,
        model,
        reference,
        lifecycle: auth.plan,
        ticket: slot.ticket,
        recheck() {
          check();
          if (evidenceNow.status === "verified") evidenceNow.assertBindings();
        },
      };
    }

    const reservedFor = (workspaceId: string) =>
      store.get<Claim>(
        "SELECT * FROM supervision_dispatch_claims WHERE workspaceId = ?",
        workspaceId,
      );
    const manual = (reference: string) =>
      store.get<{ deliveries: string; intent: string | null }>(
        "SELECT deliveries, intent FROM supervision_dispatch_manual WHERE reference = ?",
        reference,
      );
    const takenOver = (workspaceId: string, agentId?: string) => {
      const row = reservedFor(workspaceId);
      return row && row.chatId === agentId && manual(row.reference);
    };
    const queued = (workspaceId: string) => {
      const row = reservedFor(workspaceId);
      if (row && !slots.slot(row.reference)) slots.queueReturn(row.reference, true);
    };
    const supervised = (runId: string) =>
      store.get<{ grantHash: string }>(
        "SELECT grantHash FROM supervision_dispatch_runs WHERE runId = ?",
        runId,
      );
    async function prepareReturn(
      workspaceId: string,
      chatId: string,
      runId?: string,
      intent?: string,
      deliveryId?: string,
    ) {
      const row = reservedFor(workspaceId);
      if (
        !row ||
        row.chatId !== chatId ||
        (runId && supervised(runId)?.grantHash !== row.grantHash)
      )
        return false;
      const { reference } = row;
      if (slots.plan(row.versionId)?.state === "ended") {
        const manualCheck = () => {
          const released = manual(reference);
          return (
            !!released &&
            agents.get(chatId).active &&
            workspaces.get(workspaceId).state === "active" &&
            ((!!intent && intent === released.intent) ||
              (!!deliveryId && JSON.parse(released.deliveries).includes(deliveryId)))
          );
        };
        return manualCheck;
      }
      queued(workspaceId);
      try {
        const coverage = await prepareCoverage(workspaceId, chatId);
        if (!coverage) return false;
        return () => {
          try {
            coverage.recheck();
            return true;
          } catch {
            return false;
          }
        };
      } catch {
        return false;
      }
    }
    const pipelines = host.use(PipelineReturnsKey)({
      governed: (id) => !!supervised(id),
      pendingDelivery: (id): boolean => deliveries.state(id).pending.length > 0,
      queued,
      prepare: prepareReturn,
    });
    const deliveries = host.use(DeliveryAdmissionKey)({
      durable: (agent) =>
        agent.kind === "worker"
          ? reservedFor(agent.workspaceId)?.chatId === agent.id
          : agent.kind === "stage" &&
            !!reservedFor(agent.workspaceId) &&
            !!pipelines.stage(agent.id),
      queued(agent, deliveryId) {
        const row = reservedFor(agent.workspaceId);
        if (!row) return;
        if (agent.kind === "worker" && row.chatId === agent.id) queued(agent.workspaceId);
        if (agent.kind === "stage") pipelines.bindStage(agent.id, deliveryId);
      },
      prepare(agent, deliveryId) {
        const { workspaceId } = agent;
        const row = reservedFor(workspaceId);
        if (!row) return;
        if (agent.kind === "worker" && row.chatId === agent.id)
          return prepareReturn(workspaceId, agent.id, undefined, undefined, deliveryId);
        if (agent.kind === "stage") {
          const stage = pipelines.stage(agent.id, deliveryId);
          if (stage === "unresolved") {
            if (!row.chatId || slots.plan(row.versionId)?.state !== "ended")
              return Promise.resolve(false);
            return prepareReturn(workspaceId, row.chatId, undefined, undefined, deliveryId);
          }
          if (stage && !stage.local)
            return prepareReturn(workspaceId, stage.chatId, stage.runId, stage.intent, deliveryId);
        }
      },
    });
    function work(row: Claim) {
      if (!row.chatId || !row.deliveryId) return;
      const pipeline = pipelines.pending(row.workspaceId);
      const stages = new Set(pipeline?.stages);
      const { busy, pending } = deliveries.state(row.chatId);
      for (const { agentId, deliveryId } of deliveries.pendingStages(row.workspaceId)) {
        if (!pipelines.stage(agentId, deliveryId)) continue;
        stages.add(agentId);
        pending.push(deliveryId);
      }
      return {
        ids: [row.chatId, ...stages],
        busy: busy || !!pipeline?.running || [...stages].some((id) => deliveries.state(id).busy),
        pending,
        intent: pipeline?.intent,
      };
    }
    function wake(reference: string) {
      const row = claim(reference);
      const current = row && work(row);
      if (!current || !row) return;
      for (const id of current.ids) deliveries.wake(id);
      if (current.intent) pipelines.wake(row.workspaceId);
    }
    host.routes.post("/plans/continue", async (c) => {
      const { workspaceId } = parseJsonBody(
        Type.Object({ workspaceId: id }, strict),
        await c.req.text(),
        "manual continuation",
      );
      return c.json(
        store.transaction(() => {
          const row = reservedFor(workspaceId);
          if (!row?.chatId || !row.deliveryId || slots.plan(row.versionId)?.state !== "ended")
            throw new ApiError(
              409,
              "not_ended",
              "Only a completed workspace of an ended plan can continue manually",
            );
          const current = work(row);
          if (!current || (!current.intent && !current.pending.length))
            throw new ApiError(409, "nothing_pending", "No pending work to continue");
          store.run(
            "INSERT OR REPLACE INTO supervision_dispatch_manual VALUES (?, ?, ?)",
            row.reference,
            JSON.stringify(current.pending),
            current.intent ?? null,
          );
          wake(row.reference);
          return { workspaceId };
        }),
      );
    });

    host.use(BridgeKey).setCoverageReader(async ({ workspaceId, agentId }) => {
      if (takenOver(workspaceId, agentId)) return null;
      const coverage = await prepareCoverage(workspaceId, agentId);
      coverage?.recheck();
      return coverage?.plan ?? null;
    });

    host.use(PipelineAdmissionKey)(async (workspaceId, request, cutOf) => {
      const coverage = await prepareCoverage(workspaceId, request.askingAgentId);
      if (!coverage) return;
      const { plan, grantHash, model } = coverage;
      if (
        request.workerModel !== undefined ||
        (!cutOf &&
          (!plan.allowedPipelines.includes(request.pipeline) ||
            request.previousRunId !== undefined ||
            request.cuts !== undefined ||
            request.testsFrom !== undefined))
      )
        throw denied("This run is outside the approved member pipelines");
      return (runId, workerModel) => {
        coverage.recheck();
        if (workerModel !== model) throw denied("The pipeline worker needs the approved model");
        if (cutOf && supervised(cutOf)?.grantHash !== grantHash)
          throw denied("The passed run was not admitted under this plan");
        store.run("INSERT INTO supervision_dispatch_runs VALUES (?, ?)", runId, grantHash);
      };
    });

    async function dispatch(reference: string): Promise<DispatchResult> {
      const prior = claim(reference);
      if (prior?.chatId || prior?.deliveryId) return receipt(prior);
      const auth = authorization(reference);
      const { grant, hash, path } = auth;
      const { projectId, cardId, versionId, base, model } = grant;
      let slot = slots.slot(reference);
      if (
        prior &&
        (prior.grantHash !== hash ||
          prior.cardId !== cardId ||
          prior.versionId !== versionId ||
          slot?.state !== "active")
      )
        throw denied("Authorization or slot changed after reservation");
      if (prior && !prior.setup)
        throw new Error(
          "Setup failed or was interrupted. Inspect the reservation before proceeding.",
        );
      const workspaceId = prior?.workspaceId ?? host.newId();
      let project: Project;
      let initialHead: string | undefined;
      let checkEvidence: (() => void) | undefined;
      let setup = prior?.setup
        ? parse(Setup, JSON.parse(prior.setup), "workspace setup")
        : undefined;

      function check() {
        auth.recheck();
        if (!isDeepStrictEqual(slot, slots.slot(reference)))
          throw denied("The active slot changed");
        checkEvidence?.();
        checkMember(project, grant);
        if (setup) {
          checkWorkspace(workspaceId, grant, setup);
          if (cards.forWorkspace(workspaceId).length)
            throw new Error("The reserved workspace is in use");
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
          check();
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
          if (!setup) {
            store.transaction(() => {
              check();
              store.run(
                `INSERT INTO supervision_dispatch_claims (reference, grantHash, cardId, versionId, workspaceId)
                 VALUES (?, ?, ?, ?, ?)`,
                reference,
                hash,
                cardId,
                versionId,
                workspaceId,
              );
              slots.acquire(auth.plan, reference);
              slot = slots.slot(reference);
            });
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
            // Preserve proof of completed local work even when authority to proceed was revoked.
            store.run(
              `UPDATE supervision_dispatch_claims SET setup = ?
               WHERE reference = ? AND workspaceId = ? AND grantHash = ? AND setup IS NULL`,
              JSON.stringify(setup),
              reference,
              workspaceId,
              hash,
            );
          }
          check();
          const workspace = workspaces.get(workspaceId);
          const after = await evidence.verifyCreated(path, { workspace, warnings: setup.warnings });
          if ("reason" in after) throw new Error(after.reason);
          if ((before.status === "empty") !== (after.status === "empty"))
            throw new Error("The prerequisite path changed during setup");
          await verifyTarget(project, workspaceId, grant, setup);
          if ((await provider.changes.head(workspace)) !== setup.head)
            throw new Error("The checkout no longer matches the reserved head");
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

    async function reacquire(reference: string): Promise<DispatchResult> {
      const prior = claim(reference);
      if (!prior?.chatId) throw denied("Missing dispatch receipt");
      const coverage = await prepareCoverage(prior.workspaceId, prior.chatId, true);
      if (!coverage) throw denied("Missing dispatch claim");
      return store.transaction(() => {
        coverage.recheck();
        slots.acquire(coverage.lifecycle, reference, coverage.ticket);
        return receipt(prior);
      });
    }

    const attempt =
      (start: typeof dispatch) =>
      async (reference: string): Promise<DispatchResult> => {
        try {
          return await start(reference);
        } catch (error) {
          return { status: "held", reason: (error as Error).message };
        }
      };

    host.provide(SupervisionDispatchKey, {
      dispatch: attempt(dispatch),
      plan: slots.plan,
      slot: slots.slot,
      release: slots.release,
      queueReturn: slots.queueReturn,
      reacquire: attempt(reacquire),
      work(reference) {
        const row = claim(reference);
        const current = row && work(row);
        if (current)
          return { busy: current.busy, pending: !!current.intent || current.pending.length > 0 };
      },
      wake,
      async authority(workspaceId, chatId) {
        const coverage = await prepareCoverage(workspaceId, chatId);
        if (!coverage) return;
        coverage.recheck();
        const { reference, lifecycle, ticket, recheck, plan } = coverage;
        return {
          reference,
          versionId: plan.versionId,
          cardId: plan.cardId,
          generation: lifecycle.generation,
          ticket,
          recheck,
        };
      },
    });
  },
};
