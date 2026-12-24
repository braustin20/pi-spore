import { isDeepStrictEqual } from "node:util";
import { AgentsKey, DeliveryAdmissionKey } from "@pi-spore/mod-agents/server";
import {
  type ExceptionCause,
  HomeItemsKey,
  ProjectQuestionsKey,
  QuestionsKey,
  RECHECK_PUBLICATION,
} from "@pi-spore/mod-attention/server";
import { BridgeKey } from "@pi-spore/mod-bridge/server";
import { PullRequestsKey } from "@pi-spore/mod-github-pr/server";
import { BoardChangesKey, CardsKey, IsolatedStartKey } from "@pi-spore/mod-kanban/server";
import {
  LatestPipelineKey,
  PipelineAdmissionKey,
  PipelineReturnsKey,
  PipelinesKey,
} from "@pi-spore/mod-pipelines/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { SupervisionKey } from "@pi-spore/mod-supervision/server";
import { SupervisionEvidenceKey } from "@pi-spore/mod-supervision-evidence/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  type Project,
  parse,
  parseJsonBody,
  SUPERVISION_APPROVAL,
  type SupervisionPlans,
} from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import { registerConsent } from "./consent.js";
import {
  type DispatchPlan,
  type DispatchResult,
  type MemberProgress,
  SupervisionDispatchKey,
} from "./contract.js";
import { publicationFeedback } from "./feedback.js";
import { Authorization, digest } from "./grants.js";
import { scheduler } from "./scheduler.js";
import { Control, MIGRATIONS, planSlots } from "./slots.js";

export * from "./contract.js";

const strict = { additionalProperties: false };
const id = Type.String({ pattern: "^\\S+$" });
const Setup = Type.Object(
  {
    updatedAt: Type.Integer(),
    line: id,
    head: id,
    warnings: Type.Array(Type.String()),
  },
  strict,
);

type Setup = Static<typeof Setup>;
const denied = (reason: string) => new ApiError(403, "supervision_denied", reason);
class Waiting extends ApiError {
  constructor(reason: string) {
    super(403, "supervision_denied", reason);
  }
}
type Review =
  | "probe"
  | { consultation?: string; resolution?: string; recheckRunId?: string; evidenceIssue?: string };
const clarification = "supervision-dispatch.clarify";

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
    const home = host.use(HomeItemsKey);
    const questions = host.use(QuestionsKey);
    const exchanges = host.use(ProjectQuestionsKey);
    const projects = host.use(ProjectsKey);
    const supervision = host.use(SupervisionKey);
    const evidence = host.use(SupervisionEvidenceKey);
    const workspaces = host.use(WorkspacesKey);
    const latest = host.use(LatestPipelineKey);

    const slots = planSlots(store);
    const feedback = publicationFeedback(host, () => schedule.changed(false));
    host.routes.get("/projects/:projectId/plans", async (c) => {
      const projectId = parse(id, c.req.param("projectId"), "project id");
      projects.registration(projectId);
      const versions = store.all<{ versionId: string }>(
        `SELECT versionId FROM supervision_dispatch_plans WHERE projectId = ?
         ORDER BY state = 'ended', rowid DESC`,
        projectId,
      );
      if (!versions.length) return c.json([]);
      const plans = await Promise.all(
        versions.map(({ versionId }) => schedule.currentWork(versionId)),
      );
      const titles = new Map(cards.list({ projectId }).map((card) => [card.id, card.title]));
      const places = new Set(workspaces.list({ projectId }).map((w) => w.id));
      const open = new Set(questions.openDecisions(places).map((d) => d.id));
      const notices = new Map(prs.unreconciledPublications().map((p) => [p.workspaceId, p.detail]));
      const result: SupervisionPlans = [];
      for (const plan of plans) {
        if (!plan) continue;
        const grants = store.all<{ reference: string; authorization: string; grantHash: string }>(
          `SELECT reference, authorization, grantHash FROM supervision_dispatch_members
           JOIN supervision_dispatch_grants USING (reference) WHERE versionId = ? ORDER BY position`,
          plan.versionId,
        );
        const members = plan.members.map(({ workspaceId, decisionId, ...row }, index) => {
          const entry = grants[index];
          const grant =
            entry && digest(entry.authorization) === entry.grantHash
              ? parse(Authorization, JSON.parse(entry.authorization), "approved member")
              : undefined;
          const receipt = workspaceId ? prs.publicationStatus(workspaceId) : undefined;
          const watch = entry && feedback.read(entry.reference);
          const notice = workspaceId && notices.get(workspaceId);
          return {
            ...row,
            ...(grant?.publication &&
              grant.cardId === row.cardId && {
                publication: {
                  ...grant.publication,
                  base: grant.base,
                  ...(receipt?.number && { number: receipt.number }),
                  ...(receipt?.head && { head: receipt.head }),
                  ...(watch?.checks &&
                    receipt?.published &&
                    receipt.head === watch.head && { checks: watch.checks }),
                  ...(notice && { notice }),
                },
              }),
            title: titles.get(row.cardId) ?? row.cardId,
            ...(workspaceId && places.has(workspaceId) && { workspaceId }),
            ...(decisionId && open.has(decisionId) && { decisionId }),
          };
        });
        result.push({ ...plan, members });
      }
      return c.json(result);
    });
    host.routes.post("/plans/control", async (c) => {
      const request = parseJsonBody(Control, await c.req.text(), "supervision plan control");
      const plan = slots.control(request);
      if (plan?.state !== "active")
        for (const { reference } of slots.members(request.versionId)) {
          feedback.cancel(reference, plan?.state === "ended");
          const delivery = publicationReturn(reference);
          if (delivery && plan?.state === "ended") agents.cancelDelivery(delivery.deliveryId);
        }
      exchanges.reconcile();
      schedule.control(request.versionId);
      home.changed();
      if (plan) schedule.notify(plan.projectId);
      return c.json(plan);
    });

    const claim = (reference: string) =>
      store.get<Claim>("SELECT * FROM supervision_dispatch_claims WHERE reference = ?", reference);

    const publicationIssue = (id: string) =>
      prs.publicationHold(id)?.issueId ?? `publication:${id}`;
    home.register("supervision-dispatch", () =>
      prs.unreconciledPublications().flatMap(({ workspaceId, at, detail }) => {
        const reserved = reservedFor(workspaceId);
        if (!reserved) return [];
        const { versionId, cardId } = reserved;
        const plan = slots.plan(versionId);
        if (!plan) return [];
        const decision = exchanges.decision({
          projectId: plan.projectId,
          versionId,
          cardId,
          issueId: publicationIssue(workspaceId),
        });
        if (decision && (decision.state === "open" || !prs.publicationHeld(workspaceId))) return [];
        return [
          {
            id: workspaceId,
            at,
            title:
              plan.state === "active"
                ? "Check the supervised publication"
                : `Check GitHub after supervision ${plan.state}`,
            detail,
            href: `#/workspaces/${workspaceId}`,
          },
        ];
      }),
    );

    function authorization(reference: string, reading = false) {
      const read = () =>
        store.get<{ authorization: string; versionId: string; cardId: string; grantHash: string }>(
          `SELECT authorization, versionId, cardId, grantHash FROM supervision_dispatch_grants
           JOIN supervision_dispatch_members USING (reference) WHERE reference = ? AND active = 1`,
          reference,
        );
      const row = read();
      const plan = row && slots.plan(row.versionId);
      if (!row || !plan || (!reading && plan.state !== "active"))
        throw denied("No active supervision authorization");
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
      const resolveBindings = () =>
        grant.bindings.map((binding) => {
          const { projectId, versionId, cardId } = binding;
          const source = store.get<{
            reference: string;
            workspaceId: string | null;
            grantHash: string;
            authorization: string;
          }>(
            `SELECT reference, grantHash, authorization,
              CASE WHEN active = 1 AND chatId IS NOT NULL AND deliveryId IS NOT NULL THEN workspaceId END AS workspaceId
           FROM supervision_dispatch_members JOIN supervision_dispatch_grants USING (reference)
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
            digest(source.authorization) !== source.grantHash
          )
            throw denied("Need the agreed predecessor's dispatch receipt");
          if (!source.workspaceId)
            throw new Waiting("Need the agreed predecessor's dispatch receipt");
          return { projectId, versionId, cardId, workspaceId: source.workspaceId };
        });
      const bindings = resolveBindings();
      return {
        grant,
        plan,
        hash: row.grantHash,
        path: { ...grant, bindings, exact: true },
        recheck() {
          if (
            !isDeepStrictEqual(row, read()) ||
            !isDeepStrictEqual(plan, slots.plan(plan.versionId)) ||
            !isDeepStrictEqual(bindings, resolveBindings())
          )
            throw denied("Supervision authorization changed");
        },
      };
    }

    function receipt({ workspaceId, chatId, deliveryId }: Claim): DispatchResult {
      if (!chatId || !deliveryId) throw new Error("Incomplete start receipt");
      return { status: "started", workspaceId, chatId, deliveryId };
    }

    type Path = ReturnType<typeof authorization>["path"];
    function decision(path: Path, probing = false) {
      const places = workspaces.list({ projectId: path.projectId });
      const open = questions.openDecisions(new Set(places.map((w) => w.id)));
      return open.find(({ workspaceId, approvalKind, supervised }) => {
        if (supervised)
          return (
            supervised.versionId === path.versionId &&
            !(probing && supervised.cardId === path.cardId) &&
            (supervised.affected.includes(path.cardId) ||
              path.bindings.some((b) => supervised.affected.includes(b.cardId)))
          );
        if (approvalKind === SUPERVISION_APPROVAL) return false;
        const links = cards.forWorkspace(workspaceId);
        const [owner] = links;
        if (
          !owner ||
          links.length !== 1 ||
          workspaces.get(workspaceId).planner ||
          (approvalKind &&
            ![
              "workspace-pr",
              "non-code-result",
              "pipeline-round-limit",
              "pipeline-local-implementer",
            ].includes(approvalKind))
        )
          return true;
        return (
          owner.id === path.cardId ||
          path.bindings.some((b) => b.cardId === owner.id || b.workspaceId === workspaceId) ||
          path.publishedWorkspaces?.includes(workspaceId)
        );
      });
    }

    function intervention(workspaceId: string, run = latest(workspaceId), recheckRunId?: string) {
      if (prs.waitingForUser(workspaceId)) return "PR feedback needs intervention";
      if (
        run?.state === "failed" ||
        (run?.blocked &&
          run.id !== recheckRunId &&
          !run.paused &&
          !pipelines.pending(workspaceId)?.intent)
      )
        return "Pipeline needs intervention";
    }

    function checkMember(
      project: Project,
      path: Path,
      workspaceId?: string,
      resultOnly = false,
      review?: Review,
    ) {
      const { projectId, versionId, cardId, model, base } = path;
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
      if (facts.blocked) throw new Waiting("The card has open blockers");
      if (
        facts.workspaceId !== workspaceId ||
        (!resultOnly &&
          (facts.archived ||
            (workspaceId
              ? facts.column !== "in-progress" &&
                !(pr && pr.base === base && pr.line === workspaces.get(workspaceId).line)
              : !["backlog", "ready"].includes(facts.column))))
      )
        throw denied("The card is not available for this work");
      if (facts.unresolvedTarget || plan.result.base !== base)
        throw denied("The authorized base does not match a resolved target");
      if (
        (facts.model && facts.model !== model) ||
        plan.slices.some((s) => !draft.allowedPipelines.includes(s.pipeline))
      )
        throw denied("The member needs a different model or pipeline");
      if (plan.openDecisions.length) throw denied("Resolve open decisions first");
      if (decision(path, review === "probe")) throw new Waiting("Resolve open decisions first");
      const holds = slots.exceptions(versionId, cardId);
      if (
        holds.some(
          (issue) =>
            issue.cardId !== cardId ||
            (review !== "probe" &&
              review?.evidenceIssue !== issue.issueId &&
              (issue.observed || review?.resolution !== issue.issueId)),
        )
      )
        throw new Waiting("Resolve the supervised exception first");
      for (const member of slots.members(versionId)) {
        if (
          member.cardId === cardId
            ? review === "probe"
            : !path.bindings.some((b) => b.cardId === member.cardId)
        )
          continue;
        const pending = exchanges.consultation(member.reference);
        if (
          pending &&
          (!pending.requestId || review === "probe" || pending.requestId !== review?.consultation)
        )
          throw new Waiting("Waiting for a supervised decision");
      }
      for (const id of [
        ...path.bindings.map((b) => b.workspaceId),
        ...(path.publishedWorkspaces ?? []),
      ]) {
        const run = latest(id);
        if (
          (run && run.state !== "passed") ||
          agents
            .inWorkspace(id)
            .some(
              (a) => a.kind === "worker" && a.active && (a.status === "failed" || a.deliveryError),
            )
        )
          throw new Waiting("Prerequisite work has not finished successfully");
      }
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
      allowEvidence = false,
    ) {
      const reserved = store.get<Claim>(
        "SELECT * FROM supervision_dispatch_claims WHERE workspaceId = ? OR chatId = ?",
        workspaceId,
        agentId ?? null,
      );
      if (!reserved) return;
      if (!agentId || reserved.chatId !== agentId || reserved.workspaceId !== workspaceId)
        throw denied("This is not the dispatched chat");
      return slotCoverage(reserved, agentId, { allowEvidence });
    }

    async function slotCoverage(
      reserved: Claim,
      agentId: string,
      {
        returning,
        resolution,
        allowEvidence,
      }: { returning?: boolean; resolution?: string; allowEvidence?: boolean } = {},
    ) {
      const { reference } = reserved;
      const slot = slots.lease(reference);
      if (slot?.state !== (returning ? "queued" : "active"))
        throw denied("The workspace does not hold the required slot");
      const recovery =
        allowEvidence && agentId === reserved.chatId ? evidenceReturn(reserved) : undefined;
      const checked = await checkCoverage(
        reserved,
        agentId,
        recovery ? { evidenceIssue: recovery.issueId } : resolution ? { resolution } : undefined,
      );
      return {
        ...checked,
        recovery,
        ticket: slot.ticket,
        recheck() {
          if (recovery && !isDeepStrictEqual(recovery, evidenceReturn(reserved)))
            throw denied("The publication review assignment changed");
          if (!isDeepStrictEqual(slot, slots.lease(reference)))
            throw denied("The active slot changed");
          checked.recheck();
        },
      };
    }

    function assignmentFor(reserved: Claim, reading = false) {
      const auth = authorization(reserved.reference, reading);
      if (auth.plan.state === "ended") throw denied("Supervision ended");
      const { cardId, versionId } = auth.grant;
      if (
        reserved.cardId !== cardId ||
        reserved.versionId !== versionId ||
        reserved.grantHash !== auth.hash
      )
        throw denied("The reservation does not match the authorization");
      if (!reserved.setup || !reserved.chatId || !reserved.deliveryId)
        throw denied("Missing dispatch receipt");
      const setup = parse(Setup, JSON.parse(reserved.setup), "workspace setup");
      const check = () => {
        checkWorkspace(reserved.workspaceId, auth.grant, setup);
        const linked = cards.forWorkspace(reserved.workspaceId);
        if (linked.length !== 1 || linked[0]?.id !== cardId)
          throw denied("The workspace card link changed");
      };
      return { auth, setup, check };
    }

    async function checkCoverage(reserved: Claim, chatId: string, review?: Review) {
      const { reference, workspaceId, grantHash } = reserved;
      const { auth, setup, check: checkCopy } = assignmentFor(reserved);
      const { grant } = auth;
      const { projectId, versionId, cardId, model } = grant;
      const project = await projects.get(projectId);
      const check = () => {
        auth.recheck();
        if (!isDeepStrictEqual(reserved, claim(reference)))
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
        checkCopy();
        const failure = intervention(
          workspaceId,
          latest(workspaceId),
          review === "probe" ? undefined : review?.recheckRunId,
        );
        if (failure) throw denied(failure);
        if (review !== "probe" && !review?.evidenceIssue && prs.publicationHeld(workspaceId))
          throw denied("Review the held publication on Home");
        if (grant.publication && review !== "probe" && feedback.read(reference)?.state === "hold")
          throw denied("Review the held PR on Home");
        if (work(reserved)?.failed) throw denied("Delivery failed or needs inspection");
        const pr = prs.storedOpen(workspaceId);
        if (pr && (pr.base !== grant.base || pr.line !== setup.line))
          throw denied("PR target changed");
        const { outcome, scope, slices, checks, result } = checkMember(
          project,
          auth.path,
          workspaceId,
          false,
          review,
        );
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
        publication: grant.publication,
        line: setup.line,
        recheck() {
          check();
          if (evidenceNow.status === "verified") evidenceNow.assertBindings();
        },
      };
    }

    function feedbackTarget(
      workspaceId: string,
      agentId: string,
      coverage: Awaited<ReturnType<typeof checkCoverage>>,
    ) {
      const { publication, plan, reference, line, lifecycle, recheck } = coverage;
      if (!publication || plan.result.kind !== "pr" || !plan.result.base)
        throw denied("No assigned PR feedback");
      return {
        workspaceId,
        agentId,
        reference,
        line,
        base: plan.result.base,
        repository: publication.repository,
        generation: lifecycle.generation,
        recheck() {
          recheck();
          const status = prs.publicationStatus(workspaceId);
          if (
            !status?.published ||
            supervised(status.runId)?.grantHash !== coverage.grantHash ||
            !prs.ownsOpen(workspaceId) ||
            prs.declined(workspaceId)
          )
            throw denied("Cannot verify the original supervised PR");
        },
      };
    }

    const reservedFor = (workspaceId: string) =>
      store.get<Claim>(
        "SELECT * FROM supervision_dispatch_claims WHERE workspaceId = ?",
        workspaceId,
      );
    exchanges.setAssignments({
      publicationDetail: (id) => prs.publicationHold(id)?.detail,
      hold({ projectId, versionId, cardId, issueId }, affected, fact) {
        store.run(
          `INSERT INTO supervision_dispatch_exceptions (reference, issueId, affected, cause, observed)
           SELECT reference, ?, ?, ?, ? FROM supervision_dispatch_members JOIN supervision_dispatch_plans USING (versionId)
           WHERE projectId = ? AND versionId = ? AND cardId = ? AND state != 'ended'
           ON CONFLICT (reference, issueId) DO NOTHING`,
          issueId,
          JSON.stringify(affected),
          fact?.cause ?? null,
          Number(!!fact?.observed),
          projectId,
          versionId,
          cardId,
        );
      },
      async impact({ projectId, versionId, cardId }) {
        const plan = slots.plan(versionId);
        const members = slots.members(versionId);
        const root = members.find((m) => m.cardId === cardId);
        if (!root || plan?.projectId !== projectId || plan.state === "ended")
          throw denied("No matching supervised member");
        const project = await projects.get(projectId);
        return () => {
          if (
            !isDeepStrictEqual(plan, slots.plan(versionId)) ||
            !isDeepStrictEqual(members, slots.members(versionId))
          )
            throw denied("The supervised plan changed");
          const { draft, current } = supervision.review(project, { versionId });
          const live = new Map(current.map((m) => [m.cardId, m.facts]));
          if (!live.has(cardId)) throw denied("The member does not belong to this version");
          const affected = new Set([cardId]);
          // Include both the agreed edges and any new board dependencies.
          for (const parent of affected) {
            for (const member of draft.members) {
              const blockers = [
                ...member.facts.blockers,
                ...(live.get(member.cardId)?.blockers ?? []),
              ];
              if (
                member.after.some((edge) => edge.cardId === parent) ||
                blockers.some(
                  (b) => b.id === (b.kind === "card" ? parent : live.get(parent)?.workspaceId),
                )
              )
                affected.add(member.cardId);
            }
          }
          const link = (id: string) => ({
            id,
            title: live.get(id) ? cards.get(id).title : "Missing card",
          });
          // Only new questions need this list. A planner gate being linked still blocks the whole plan here.
          const continuing = () =>
            members.flatMap(({ reference, cardId }) => {
              if (affected.has(cardId)) return [];
              try {
                const { path } = authorization(reference);
                const reserved = claim(reference);
                if (reserved && (!reserved.deliveryId || activity(reference)?.failed)) return [];
                checkMember(project, path, reserved?.workspaceId);
                const run = reserved && latest(reserved.workspaceId);
                if (
                  run &&
                  (run.paused ||
                    run.blocked ||
                    ["failed", "stopped", "waiting_user"].includes(run.state))
                )
                  return [];
                return [link(cardId)];
              } catch (error) {
                if (error instanceof ApiError) return [];
                throw error;
              }
            });
          const workspaceId = claim(root.reference)?.workspaceId;
          return { ...(workspaceId && { workspaceId }), held: [...affected].map(link), continuing };
        };
      },
      ended: (versionId) => slots.plan(versionId)?.state === "ended",
      reserved: (workspaceId) => !!reservedFor(workspaceId),
      resolve(projectId, target) {
        if ("versionId" in target && slots.plan(target.versionId)?.projectId !== projectId)
          throw denied("Not an assigned card in this project");
        const row =
          "workspaceId" in target
            ? reservedFor(target.workspaceId)
            : store.get<Claim>(
                "SELECT * FROM supervision_dispatch_claims WHERE versionId = ? AND cardId = ?",
                target.versionId,
                target.cardId,
              );
        if (!row) return;
        const { reference, grantHash, workspaceId, cardId, versionId } = row;
        let assignment: ReturnType<typeof assignmentFor>;
        try {
          assignment = assignmentFor(row, true);
        } catch (error) {
          // A former claim is not a binding for a new ask. Never downgrade an existing exchange.
          if (
            "newAsk" in target &&
            target.newAsk &&
            error instanceof ApiError &&
            error.code === "supervision_denied"
          )
            return;
          throw error;
        }
        const { auth, check } = assignment;
        if (auth.grant.projectId !== projectId)
          throw denied("Not an assigned card in this project");
        check();
        const active = agents.inWorkspace(workspaceId).find((a) => a.active && a.kind === "worker");
        if (!active || agents.liveState(active.id).model !== auth.grant.model)
          throw denied("No orchestrator with the approved model");
        return { reference, grantHash, workspaceId, cardId, versionId };
      },
      async verify(assignment, agentId, sendingToWorker, consultation) {
        const row = claim(assignment.reference);
        if (
          !row ||
          row.workspaceId !== assignment.workspaceId ||
          row.grantHash !== assignment.grantHash
        )
          throw denied("The assignment changed");
        const coverage = sendingToWorker
          ? await slotCoverage(row, agentId)
          : await checkCoverage(row, agentId, consultation ? { consultation } : undefined);
        return coverage.recheck;
      },
    });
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
      if (!row || slots.plan(row.versionId)?.state === "ended") return;
      const slot = slots.slot(row.reference);
      if (!slot || slot.state === "waiting") {
        slots.queueReturn(row.reference, true);
        schedule.changed(false);
      }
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
      stageId?: string,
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
      const currentSource = (): boolean => {
        if (!runId) return true;
        const source = stageId
          ? pipelines.stage(stageId, deliveryId)
          : pipelines.pending(workspaceId);
        return (
          !!source &&
          source !== "unresolved" &&
          source.runId === runId &&
          source.chatId === chatId &&
          source.intent === intent &&
          supervised(runId)?.grantHash === row.grantHash
        );
      };
      if (!currentSource()) return false;
      queued(workspaceId);
      try {
        const coverage = await prepareCoverage(workspaceId, chatId, true);
        if (!coverage || (coverage.recovery && runId && coverage.recovery.runId !== runId))
          return false;
        return () => {
          try {
            coverage.recheck();
            return currentSource();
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
      async prepareRecheck(workspaceId, chatId, runId, pipeline, requesting) {
        const receipt = supervised(runId);
        if (!receipt) return;
        const row = reservedFor(workspaceId);
        if (!row || row.chatId !== chatId || receipt.grantHash !== row.grantHash)
          throw denied("This run was not admitted under this plan");
        // Intent can queue for capacity. Dispatch and acceptance need the active lease.
        const coverage = requesting
          ? await checkCoverage(row, chatId, { recheckRunId: runId })
          : await prepareCoverage(workspaceId, chatId);
        if (!coverage?.plan.allowedPipelines.includes(pipeline))
          throw denied("This pipeline is outside the approved member pipelines");
        return () => {
          coverage.recheck();
          if (supervised(runId)?.grantHash !== coverage.grantHash)
            throw denied("The pipeline admission changed");
        };
      },
      pendingDelivery: (id): boolean => deliveries.state(id).pending.length > 0,
      queued,
      prepare: prepareReturn,
    });
    const publicationReturn = (reference: string) =>
      store.get<{
        deliveryId: string;
        issueId: string | null;
        sourceRunId: string | null;
        runId: string | null;
      }>("SELECT * FROM supervision_dispatch_publication_returns WHERE reference = ?", reference);
    function evidenceReturn(row: Claim) {
      const entry = publicationReturn(row.reference);
      if (!entry?.issueId || !entry.sourceRunId) return;
      const hold = prs.publicationHold(row.workspaceId);
      if (
        hold?.unsentOpening &&
        hold.issueId === entry.issueId &&
        latest(row.workspaceId)?.id === (entry.runId ?? entry.sourceRunId) &&
        slots
          .exceptions(row.versionId, row.cardId)
          .some(
            (issue) =>
              issue.reference === row.reference &&
              issue.issueId === entry.issueId &&
              issue.observed &&
              issue.cause === "publication",
          )
      )
        return { ...entry, issueId: entry.issueId, sourceRunId: entry.sourceRunId };
    }
    const deliveries = host.use(DeliveryAdmissionKey)({
      durable: (agent) =>
        agent.kind === "worker"
          ? reservedFor(agent.workspaceId)?.chatId === agent.id
          : agent.kind === "stage" &&
            !!reservedFor(agent.workspaceId) &&
            !!pipelines.stage(agent.id),
      queued(agent, deliveryId, assigned) {
        const row = reservedFor(agent.workspaceId);
        if (!row) return;
        if (agent.kind === "worker" && (assigned || row.chatId === agent.id))
          queued(agent.workspaceId);
        if (agent.kind === "stage") {
          pipelines.bindStage(agent.id, deliveryId);
          if (pipelines.stage(agent.id, deliveryId)) queued(agent.workspaceId);
        }
      },
      prepare(agent, deliveryId, assigned) {
        const { workspaceId } = agent;
        const row = reservedFor(workspaceId);
        if (assigned) {
          if (row && publicationReturn(row.reference)?.deliveryId === deliveryId) {
            if (row.chatId !== agent.id || slots.plan(row.versionId)?.state !== "active")
              return Promise.resolve(false as const);
            return prepareReturn(workspaceId, agent.id);
          }
          if (row && feedback.read(row.reference)?.deliveryId === deliveryId) {
            if (agent.id !== row.chatId) return Promise.resolve(false as const);
            return slotCoverage(row, agent.id)
              .then((coverage) =>
                feedback.delivery(feedbackTarget(workspaceId, agent.id, coverage), deliveryId),
              )
              .catch(() => false as const);
          }
          return exchanges.prepareDelivery(deliveryId, agent.id);
        }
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
          if (stage?.local)
            return Promise.resolve(() => {
              const live = pipelines.stage(agent.id, deliveryId);
              return !!live && live !== "unresolved" && live.local && live.runId === stage.runId;
            });
          if (stage)
            return prepareReturn(
              workspaceId,
              stage.chatId,
              stage.runId,
              stage.intent,
              deliveryId,
              agent.id,
            );
        }
      },
    });
    // Stopping a run ends its jobs, not an agent turn already in progress.
    const stageBusy = (workspaceId: string) =>
      agents
        .inWorkspace(workspaceId)
        .some((agent) => agent.kind === "stage" && deliveries.state(agent.id).busy);

    function resolution(row: Claim) {
      const { versionId, cardId, reference } = row;
      const plan = slots.plan(versionId);
      if (plan?.state !== "active" || exchanges.consultation(reference)) return;
      const holds = slots.exceptions(versionId, cardId);
      const [issue] = holds;
      if (holds.length !== 1 || !issue || issue.reference !== reference || issue.observed) return;
      const report = exchanges.resolution({ projectId: plan.projectId, versionId, ...issue });
      if (report) return { ...report, issueId: issue.issueId };
    }
    const clarifying = (reference: string) =>
      host.jobs.list({ kind: clarification, key: reference, states: ["running"] }).length > 0;

    function work(row: Claim) {
      if (!row.chatId || !row.deliveryId) return;
      const pipeline = pipelines.pending(row.workspaceId);
      const stages = new Set(pipeline?.stages);
      const chats = agents.inWorkspace(row.workspaceId);
      const original = chats.find((a) => a.id === row.chatId);
      const state = original && deliveries.state(original.id);
      const pending = state?.pending ?? [];
      let busy = !!state?.busy;
      let replacement: string | undefined;
      // A held delivery can still belong to the previous chat until handover verifies.
      for (const chat of chats) {
        if (chat.kind !== "worker" || chat.id === row.chatId) continue;
        const assigned = deliveries.state(chat.id, true);
        busy ||= assigned.busy;
        if (assigned.pending.length) replacement = chat.id;
        pending.push(...assigned.pending);
      }
      let unresolved = false;
      for (const { agentId, deliveryId } of deliveries.pendingStages(row.workspaceId)) {
        const stage = pipelines.stage(agentId, deliveryId);
        if (!stage) continue;
        if (
          stage === "unresolved" ||
          stage.chatId !== row.chatId ||
          supervised(stage.runId)?.grantHash !== row.grantHash
        )
          unresolved = true;
        stages.add(agentId);
        pending.push(deliveryId);
      }
      const ids = [...stages];
      if (original) ids.push(original.id);
      if (replacement) ids.push(replacement);
      return {
        replacement,
        ids,
        unresolved,
        failed: pending.some((id) => agents.deliveryState(id) === "failed"),
        busy:
          busy ||
          !!pipeline?.running ||
          stageBusy(row.workspaceId) ||
          clarifying(row.reference) ||
          !!prs.publicationStatus(row.workspaceId)?.busy,
        pending,
        intent: pipeline?.intent,
      };
    }
    function wake(reference: string, scheduled = false) {
      const row = claim(reference);
      const current = row && work(row);
      if (!current || !row) return;
      const report = scheduled && resolution(row);
      if (report && report.state === "needed") {
        if (!current.busy && slots.slot(reference)?.state === "active")
          host.jobs.start(
            clarification,
            { reference, deliveryId: report.deliveryId },
            { key: reference },
          );
        return;
      }
      for (const id of current.ids) deliveries.wake(id);
      if (current.intent) pipelines.wake(row.workspaceId);
    }
    host.jobs.define<{ reference: string; deliveryId: string }, never>(clarification, [
      {
        name: "clarify",
        async run({ id, subject: { reference, deliveryId } }) {
          const row = claim(reference);
          const report = row && resolution(row);
          if (!row || report?.state !== "needed" || report.deliveryId !== deliveryId)
            return { next: null };
          const coverage = await slotCoverage(row, report.agentId, {
            resolution: report.issueId,
          }).catch(() => undefined);
          if (!coverage) return { next: null };
          const recheck = () => {
            coverage.recheck();
            if (resolution(row)?.deliveryId !== deliveryId)
              throw denied("The consultation changed");
          };
          const message = `Prompt ID: ${id}\nConsultation: ${report.issueId}\nApproved member: ${JSON.stringify(coverage.plan)}\n${report.message}`;
          const reply = await agents
            .clarify(report.agentId, message, recheck)
            .catch(() => undefined);
          return {
            next: null,
            commit() {
              try {
                recheck();
              } catch {
                return;
              }
              report.record(id, reply);
            },
          };
        },
      },
    ]);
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
      const coverage = await prepareCoverage(workspaceId, agentId, true);
      coverage?.recheck();
      if (!coverage) return null;
      if (coverage.recovery) return coverage.plan;
      const { plan, publication, line } = coverage;
      return publication ? { ...plan, publication: { ...publication, line } } : plan;
    });

    host.use(BridgeKey).setFeedbackReviewer(async ({ workspaceId, agentId }, request, key) => {
      const reserved = reservedFor(workspaceId);
      if (reserved?.chatId !== agentId) throw denied("This is not the assigned reviewer");
      if (feedback.replay(reserved.reference, key, request)) return;
      const coverage = await slotCoverage(reserved, agentId);
      await feedback.review(feedbackTarget(workspaceId, agentId, coverage), request, key);
    });

    // Routing follows the permanent claim, even after revocation or manual takeover.
    function publicationChat(workspaceId: string) {
      const reserved = reservedFor(workspaceId);
      if (!reserved) return;
      const row = store.get<{ authorization: string }>(
        "SELECT authorization FROM supervision_dispatch_grants WHERE reference = ?",
        reserved.reference,
      );
      if (!row || digest(row.authorization) !== reserved.grantHash)
        throw denied("Cannot verify the assigned publication policy");
      const grant = parse(
        Authorization,
        JSON.parse(row.authorization),
        "supervision authorization",
      );
      if (!grant.publication) return;
      if (!reserved.chatId) throw denied("Missing publication assignment");
      return reserved.chatId;
    }

    prs.setPublicationAuthority(async ({ workspaceId, agentId, readOnly }, target) => {
      if (readOnly) throw denied("Publication requires the assigned orchestrator");
      // Checkout evidence can include Git diagnostics with private remote URLs.
      const coverage = await prepareCoverage(workspaceId, agentId).catch(() => {
        throw denied("Cannot verify the live publication assignment and checkout");
      });
      if (!coverage) return;
      const { publication, lifecycle, line, plan, reference, ticket } = coverage;
      if (plan.result.kind !== "pr") throw denied("This member requires a non-code result");
      if (!publication) {
        coverage.recheck();
        return;
      }
      const watch = feedback.read(reference);
      const recheck = () => {
        coverage.recheck();
        if (!isDeepStrictEqual(watch, feedback.read(reference)))
          throw denied("PR feedback changed");
        if (
          target.projectId !== lifecycle.projectId ||
          target.repository !== publication.repository ||
          target.base !== plan.result.base ||
          target.line !== line
        )
          throw denied("The publication target does not match the approved assignment");
        if (
          (prs.storedState(workspaceId) && !prs.ownsOpen(workspaceId)) ||
          prs.declined(workspaceId)
        )
          throw new ApiError(
            409,
            "publication_conflict",
            "Publication cannot use an unrelated PR or prior decision",
          );
      };
      recheck();
      return {
        reference,
        generation: lifecycle.generation,
        ticket,
        ...(watch?.state === "routine" &&
          watch.digest &&
          watch.runId && {
            update: { ...watch, digest: watch.digest, runId: watch.runId },
          }),
        recheck,
        requireRun(runId) {
          if (supervised(runId)?.grantHash !== coverage.grantHash)
            throw new ApiError(
              409,
              "publication_evidence",
              "The reviewed run was not admitted under this assignment",
            );
        },
      };
    }, publicationChat);

    host.use(BridgeKey).setResultSubmitter(({ workspaceId, agentId }, path, key) => {
      const reserved = reservedFor(workspaceId);
      if (reserved?.chatId !== agentId) throw denied("This is not the dispatched chat");
      const { versionId, cardId } = reserved;
      const { projectId } = workspaces.get(workspaceId);
      const binding = { projectId, versionId, cardId, workspaceId };
      return evidence.submit(binding, path, key, async () => {
        const coverage = await slotCoverage(reserved, agentId);
        if (coverage.plan.result.kind !== "non-code")
          throw denied("This member requires a pull request");
        return coverage.recheck;
      });
    });

    host.use(PipelineAdmissionKey)(async (workspaceId, request, cutOf) => {
      const coverage = await prepareCoverage(workspaceId, request.askingAgentId, true);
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
      const { recovery } = coverage;
      let admitReview: ((id: string) => void) | undefined;
      if (recovery) {
        const source = runs.get(recovery.sourceRunId);
        if (
          cutOf ||
          recovery.runId ||
          agents.deliveryState(recovery.deliveryId) !== "done" ||
          request.pipeline !== source.pipelineId ||
          request.brief !== source.brief ||
          !!request.bugFix !== !!source.bugFix
        )
          throw denied("Only one fresh run of the original publication brief is allowed");
        const target = feedbackTarget(workspaceId, source.askingAgentId, coverage);
        const check = await prs
          .recheckOpening(target, recovery.issueId, recovery.sourceRunId)
          .catch(() => undefined);
        if (!check || !("recheck" in check))
          throw denied("Cannot verify the held publication target");
        admitReview = (id) => {
          check.recheck();
          store.run(
            "UPDATE supervision_dispatch_publication_returns SET runId = ? WHERE reference = ?",
            id,
            coverage.reference,
          );
        };
      }
      const published = coverage.publication && prs.publicationStatus(workspaceId);
      if (published && (!request.askingAgentId || cutOf))
        throw denied("Only a fresh routine fix pipeline can update a supervised PR");
      const fix =
        published && request.askingAgentId
          ? await feedback.prepareFix(feedbackTarget(workspaceId, request.askingAgentId, coverage))
          : undefined;
      return (runId, workerModel) => {
        coverage.recheck();
        if (workerModel !== model) throw denied("The pipeline worker needs the approved model");
        if (cutOf && supervised(cutOf)?.grantHash !== grantHash)
          throw denied("The passed run was not admitted under this plan");
        if (
          coverage.publication &&
          !isDeepStrictEqual(published, prs.publicationStatus(workspaceId))
        )
          throw denied("Only a fresh routine fix pipeline can update a supervised PR");
        admitReview?.(runId);
        fix?.(runId);
        store.run("INSERT INTO supervision_dispatch_runs VALUES (?, ?)", runId, grantHash);
        if (coverage.publication && plan.result.kind === "pr" && plan.result.base && !cutOf)
          return {
            line: coverage.line,
            base: plan.result.base,
            supervised: coverage.publication.policy ?? true,
          };
      };
    });

    const settingUp = new Set<string>();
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
        checkMember(project, path);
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
            settingUp.add(reference);
            const { workspace, steps, warnings } = await create().finally(() => {
              settingUp.delete(reference);
              schedule.changed(false);
            });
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

    async function reacquire(reference: string, scheduled = false): Promise<DispatchResult> {
      const prior = claim(reference);
      if (!prior?.chatId) throw denied("Missing dispatch receipt");
      const replacement = scheduled ? work(prior)?.replacement : undefined;
      const report = scheduled ? resolution(prior) : undefined;
      const coverage = await slotCoverage(prior, replacement ?? prior.chatId, {
        returning: true,
        ...(report?.state === "needed" && { resolution: report.issueId }),
        allowEvidence: scheduled && !replacement,
      });
      return store.transaction(() => {
        coverage.recheck();
        if (scheduled) {
          const current = activity(reference);
          if (!current?.pending || current.failed || current.replacement !== replacement)
            throw denied("The pending work changed");
        }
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

    function activity(reference: string) {
      const row = claim(reference);
      if (!row?.chatId || !row.deliveryId) return;
      try {
        const current = work(row);
        if (current) {
          const pending = !!current.intent || current.pending.length > 0;
          const status = prs.publicationStatus(row.workspaceId);
          const merge =
            !pending &&
            status?.published &&
            !status.mergeOid &&
            status.mergeSubmittedAt === null &&
            feedback.read(reference)?.state === "ready";
          return {
            busy: current.busy,
            replacement: current.replacement,
            merge,
            pending: pending || !!merge,
            failed: current.failed || current.unresolved,
          };
        }
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "agent_not_found")) throw error;
        return {
          busy: !!pipelines.pending(row.workspaceId)?.running || stageBusy(row.workspaceId),
          merge: false,
          pending: false,
          replacement: undefined,
          failed: true,
        };
      }
    }

    type Member = { reference: string; cardId: string };
    type Observation = MemberProgress & { cause?: ExceptionCause; verified?: boolean };

    function awaitingResult(path: Path) {
      return path.bindings.some((binding) => {
        const id = binding.workspaceId;
        if (workspaces.archiving().has(id) || prs.storedOpen(id)) return true;
        const submission = evidence.submission(binding);
        if (submission) return submission.returned;
        return !prs.storedState(id) && cards.get(binding.cardId).column !== "done";
      });
    }

    async function observe(
      plan: DispatchPlan,
      { reference, cardId }: Member,
      poll?: () => boolean,
      rechecking = false,
      reviewing = false,
    ): Promise<Observation> {
      const reserved = claim(reference);
      const lease = slots.lease(reference);
      const slot = slots.slot(reference);
      const workspaceId = reserved?.workspaceId;
      const chat =
        workspaceId && reserved?.chatId
          ? agents.inWorkspace(workspaceId).find((a) => a.active && a.kind === "worker")
          : undefined;
      const chatId = chat?.id;
      const info: Omit<MemberProgress, "state" | "reason"> = {
        cardId,
        ...(workspaceId && { workspaceId }),
        ...(chatId && { chatId }),
        ...(slot && { slot }),
      };
      const show = (state: MemberProgress["state"], reason: string, verified = false) => ({
        ...info,
        state,
        reason,
        verified,
      });
      const blocked = (reason: string, cause: ExceptionCause) => ({
        ...show("blocked", reason),
        cause,
      });
      let hold = "Missing or changed authorization or predecessor receipt";
      let cause: ExceptionCause = "authority";
      try {
        if (settingUp.has(reference)) return show("waiting", "Preparing workspace");
        if (reserved && !reserved.setup)
          return blocked("Inspect interrupted workspace setup", "failure");
        const auth = authorization(reference, true);
        const { grant, path } = auth;
        if (
          reserved &&
          (reserved.grantHash !== auth.hash ||
            reserved.cardId !== cardId ||
            reserved.versionId !== plan.versionId)
        )
          return blocked("Reservation changed", "authority");
        if (workspaceId && !reviewing && prs.publicationHeld(workspaceId))
          return blocked(
            rechecking ? "Recheck has not verified recovery" : "Publication on hold",
            "publication",
          );
        const current = activity(reference);
        const run = workspaceId ? latest(workspaceId) : undefined;
        if (run) info.runId = run.id;
        const pr = workspaceId ? prs.storedOpen(workspaceId) : undefined;
        if (pr) info.prNumber = pr.number;
        const open = decision(path);
        if (open) {
          info.decisionId = open.id;
          if (open.supervised?.cardId !== cardId || open.kind === "approval") {
            if (current?.busy && slot?.state === "active")
              return show("active", "Finishing local work with an open decision");
            return show("waiting", "Open decision");
          }
        }
        if (exchanges.consultation(reference)?.failed)
          return blocked("Consultation could not reach the Project Agent", "delivery");
        if (current?.failed) return blocked("Delivery failed or needs inspection", "delivery");
        cause = "scope";
        hold = "Card, blockers, dependencies or target changed";
        const project = await projects.get(plan.projectId);
        auth.recheck();
        if (!reserved || !workspaceId || !current) {
          if (plan.state !== "active") return show("waiting", `Plan ${plan.state}`);
          checkMember(project, path, undefined, false, "probe");
          cause = "evidence";
          hold = "Base or checkout verification unavailable";
          const vcs = projects.vcsFor(project);
          if (
            !vcs.verifyCheckout ||
            !vcs.changes ||
            !(await vcs.lines?.list(project))?.lines.includes(grant.base)
          )
            return blocked(hold, cause);
          hold = "Waiting for verified prerequisites";
          if ("reason" in (await evidence.preflight(path)))
            return awaitingResult(path) ? show("waiting", hold) : blocked(hold, cause);
          if (reserved?.setup && workspaceId) {
            const setup = parse(Setup, JSON.parse(reserved.setup), "workspace setup");
            const workspace = checkWorkspace(workspaceId, grant, setup);
            await verifyTarget(project, workspaceId, grant, setup);
            if (
              cards.forWorkspace(workspaceId).length ||
              (await vcs.changes.head(workspace)) !== setup.head ||
              "reason" in
                (await evidence.verifyCreated(path, { workspace, warnings: setup.warnings }))
            )
              return blocked("Inspect reserved checkout before delivery", cause);
          }
          auth.recheck();
          checkMember(project, path, undefined, false, "probe");
          return show("ready", "Eligible to start", true);
        }
        const member = checkMember(project, path, workspaceId, true, "probe");
        const copy = workspaces.get(workspaceId);
        const setup = parse(Setup, JSON.parse(reserved.setup as string), "workspace setup");
        if (
          cards.forWorkspace(workspaceId).length !== 1 ||
          copy.projectId !== plan.projectId ||
          copy.base !== grant.base ||
          copy.line !== setup.line
        )
          return blocked("Workspace binding changed", "scope");
        if (pr && (pr.base !== grant.base || pr.line !== copy.line))
          return blocked("PR target changed", "scope");
        const status = grant.publication && prs.publicationStatus(workspaceId);
        if (status && (status.mergeOid || status.mergeSubmittedAt !== null)) {
          cause = "publication";
          if (status.busy) return show("active", "Verifying submitted merge");
          if (!status.mergeOid && poll?.()) await prs.reconcileMerge(workspaceId);
          const proof = await prs.verifyMerge({
            projectId: plan.projectId,
            workspaceId,
            base: grant.base,
          });
          if (!proof.ok || supervised(status.runId)?.grantHash !== reserved.grantHash)
            return blocked("Verify the merge on GitHub. Do not retry the submission.", cause);
          info.prNumber = proof.number;
          return show("complete", "Verified merge", true);
        }
        const failure = intervention(workspaceId, run);
        if (failure) return blocked(failure, "failure");
        if (run?.paused || run?.state === "waiting_user")
          return show("waiting", "Pipeline waiting for input");
        if (
          !chat ||
          !chatId ||
          chat.role !== "orchestrator" ||
          agents.liveState(chatId).model !== grant.model
        )
          return blocked("No active orchestrator with the approved model", "authority");
        if (chat.status === "failed" && !current.pending)
          return blocked("Orchestrator failed", "failure");
        cause = "evidence";
        if (current.busy && !current.pending) return show("active", "Work in progress");
        if (run?.state === "stopped" && !current.pending)
          return grant.publication && pr
            ? blocked("The supervised fix stopped", "publication")
            : show("blocked", "Work stopped");
        hold = "Waiting for verified prerequisites";
        if ("reason" in (await evidence.preflight(path, workspaceId)))
          return awaitingResult(path) ? show("waiting", hold) : blocked(hold, cause);
        const binding = {
          projectId: plan.projectId,
          versionId: plan.versionId,
          cardId,
          workspaceId,
        };
        if (member.result.kind === "non-code") {
          const submission = evidence.submission(binding);
          if (submission) info.approvalId = submission.approvalId;
          if (submission && !submission.returned) {
            const proof = await evidence.verifyAcceptance(binding);
            if (!proof.ok) return blocked("Unverified submission", "evidence");
            if (!current.pending) return show("complete", "Accepted result", true);
          }
        } else if (
          grant.publication &&
          (prs.storedState(workspaceId) || prs.publicationStatus(workspaceId)?.published) &&
          !prs.ownsOpen(workspaceId)
        ) {
          return blocked("Cannot verify the original open PR", "publication");
        } else if (!pr && prs.storedState(workspaceId)) {
          const proof = await prs.verifyMerge({
            projectId: plan.projectId,
            workspaceId,
            base: grant.base,
          });
          if (!proof.ok) return blocked("Merge not verified", "evidence");
          info.prNumber = proof.number;
          return show("complete", "Verified merge", true);
        }
        if (plan.state !== "active") {
          const watch = grant.publication && feedback.read(reference);
          if (watch?.state === "hold") return blocked(watch.reason, "publication");
          if (info.prNumber) return show("waiting", "Open PR");
          return show(slot?.state === "active" ? "active" : "waiting", `Plan ${plan.state}`);
        }
        if (grant.publication && pr && chatId !== reserved.chatId)
          return blocked("The assigned PR chat changed", "publication");
        if (current.pending && chatId !== (current.replacement ?? reserved.chatId))
          return show("waiting", "Waiting for the assigned chat");
        hold = "Check workspace, coverage and checkout";
        const coverage = await checkCoverage(reserved, chatId, "probe");
        coverage.recheck();
        if (grant.publication && pr) {
          if (rechecking && (current.busy || !poll?.()))
            return show("waiting", "Waiting for fresh PR evidence");
          cause = "publication";
          hold = "Cannot verify the supervised PR";
          const launch =
            current.merge && lease?.state === "active"
              ? () => {
                  const live = activity(reference);
                  if (
                    !live?.merge ||
                    live.busy ||
                    live.failed ||
                    !isDeepStrictEqual(lease, slots.lease(reference))
                  )
                    throw denied("The merge assignment or lease changed");
                }
              : undefined;
          const watch =
            !current.busy && (!current.pending || rechecking || launch) && poll?.()
              ? await feedback.poll(
                  feedbackTarget(workspaceId, chatId, coverage),
                  poll,
                  rechecking,
                  launch,
                )
              : feedback.read(reference);
          if (watch?.state === "hold") return blocked(watch.reason, cause);
          if (
            !poll &&
            watch &&
            (watch.head !== status?.head || watch.generation !== plan.generation)
          )
            return show("waiting", "Waiting for fresh PR evidence");
          if (watch && (!current.pending || rechecking || launch)) {
            const answering = watch.state === "triage" || watch.state === "routine";
            return show(
              answering && slot?.state === "active" ? "active" : "waiting",
              watch.reason,
              true,
            );
          }
          if (rechecking) return show("waiting", "Waiting for fresh PR evidence");
        }
        if (current.pending)
          return slot?.state === "active"
            ? show("returning", "Pending input", true)
            : show("queued", "Waiting for capacity", true);
        if (info.prNumber) return show("waiting", "Open PR", true);
        return slot?.state === "active"
          ? show("active", "Awaiting result", true)
          : show("waiting", "Awaiting input", true);
      } catch (error) {
        if (error instanceof Waiting) return show("waiting", error.message);
        return blocked(hold, cause);
      }
    }

    async function returnOpening(reference: string, issueId: string, current: () => boolean) {
      const row = claim(reference);
      if (!row?.chatId) return;
      const { workspaceId, chatId } = row;
      const hold = prs.publicationHold(workspaceId);
      if (!hold?.unsentOpening || hold.issueId !== issueId) return;
      const latestRun = latest(workspaceId);
      if (latestRun?.state !== "passed") return;
      const previous = publicationReturn(reference);
      if (previous?.issueId === issueId && previous.runId !== latestRun.id) return;
      const receipt = supervised(latestRun.id);
      if (receipt && receipt.grantHash !== row.grantHash) return;
      const needsReview = !receipt || runs.passedWithoutPublicationEvidence?.(workspaceId);
      if (needsReview && previous?.issueId === issueId) return;
      const canReturn = () => {
        const work = activity(reference);
        if (!work || work.busy || work.failed || work.replacement) return false;
        // A queued run-end message needs the same lease as the evidence request.
        return (
          !work.pending ||
          (needsReview &&
            !pipelines.pending(workspaceId) &&
            !deliveries.pendingStages(workspaceId).length &&
            !deliveries.state(chatId, true).pending.length)
        );
      };
      if (!canReturn()) return;
      try {
        const coverage = await checkCoverage(row, chatId, "probe");
        const target = feedbackTarget(workspaceId, chatId, coverage);
        const opening = await prs.recheckOpening(
          target,
          issueId,
          needsReview ? latestRun.id : undefined,
        );
        if (!opening || !current() || !canReturn()) return;
        coverage.recheck();
        if (
          prs.declined(workspaceId) ||
          prs.storedState(workspaceId) ||
          latest(workspaceId)?.id !== latestRun.id
        )
          return;
        const source = runs.get(latestRun.id);
        if (
          source.askingAgentId !== chatId ||
          !coverage.plan.allowedPipelines.includes(source.pipelineId)
        )
          return;
        store.transaction(() => {
          const reviewing = "recheck" in opening;
          if (reviewing) opening.recheck();
          else {
            if (opening.runId !== source.id || supervised(source.id)?.grantHash !== row.grantHash)
              return;
            opening.release();
            store.run(
              "DELETE FROM supervision_dispatch_exceptions WHERE reference = ? AND issueId = ?",
              reference,
              issueId,
            );
          }
          const delivery = agents.deliverAssigned(
            chatId,
            reviewing
              ? "Supervised publication evidence. Publication remains on hold. Check plan_coverage and run the same approved pipeline once with the original brief and bug-fix setting on the unchanged revision. Stop after the run. Do not publish."
              : "Supervised publication recheck. The opening was rejected before dispatch. Check plan_coverage and the exact reviewed revision again. Inspect the diff, PR text and images for scope and privacy before a fresh open_supervised_pr call. Stop if anything changed. This message grants no permission.",
          );
          store.run(
            `INSERT OR REPLACE INTO supervision_dispatch_publication_returns (reference, deliveryId, issueId, sourceRunId)
             VALUES (?, ?, ?, ?)`,
            reference,
            delivery,
            reviewing ? issueId : null,
            reviewing ? source.id : null,
          );
        });
      } catch {
        // No recovery without fresh evidence. Never surface checkout diagnostics.
      }
    }

    async function inspect(
      plan: DispatchPlan,
      member: Member,
      current?: () => boolean,
    ): Promise<MemberProgress> {
      const { versionId, projectId } = plan;
      const { reference, cardId } = member;
      const prior = slots.exceptions(versionId, cardId);
      const decisions = prior.map((issue) =>
        exchanges.decision({ projectId, versionId, ...issue }),
      );
      const publicationHold = prior.some((issue) => issue.cause === "publication");
      const rechecking =
        prior.length === 1 &&
        prior[0]?.reference === reference &&
        publicationHold &&
        decisions[0]?.state === "answered" &&
        decisions[0].answer === RECHECK_PUBLICATION;
      if (rechecking && prior[0]?.observed && plan.state === "active" && current?.())
        await returnOpening(reference, prior[0].issueId, current);
      const reserved = rechecking && claim(reference);
      const recovery = reserved && evidenceReturn(reserved);
      const work = recovery ? activity(reference) : undefined;
      const reviewing =
        !!recovery &&
        recovery.issueId === prior[0]?.issueId &&
        (!recovery.runId || !!work?.busy || !!work?.pending);
      const {
        cause: observed,
        verified,
        ...view
      } = await observe(
        plan,
        member,
        !prior.length || rechecking ? current : undefined,
        rechecking,
        reviewing,
      );
      if (reviewing) return view;
      const cause =
        observed && view.workspaceId && prs.publicationStatus(view.workspaceId)?.published
          ? "publication"
          : observed;
      const held = (decisionId?: string): MemberProgress => ({
        ...view,
        state: "blocked",
        reason: cause ? view.reason : "Waiting for a decision and verified recovery",
        ...(decisionId && { decisionId }),
      });
      if (prior.length) {
        if (publicationHold && !rechecking) return held(decisions[0]?.id);
        // An untyped gate cannot borrow a later incident as evidence of recovery.
        if (cause && current?.()) {
          for (const [index, issue] of prior.entries()) {
            if (issue.reference !== reference || issue.observed) continue;
            store.run(
              `UPDATE supervision_dispatch_exceptions SET cause = ?, observed = 1
               WHERE reference = ? AND issueId = ? AND (cause = ? OR (cause IS NULL AND ?))`,
              cause,
              reference,
              issue.issueId,
              cause,
              Number(decisions[index]?.state === "open"),
            );
          }
        }
        if (view.decisionId || clarifying(reference))
          return held(view.decisionId ?? decisions[0]?.id);
        const open = decisions.find((decision) => decision?.state === "open");
        const row =
          verified && current?.() && (view.state === "queued" || view.state === "returning")
            ? claim(reference)
            : undefined;
        const report = row && resolution(row);
        if (report?.state === "needed" && decisions[0])
          return {
            ...view,
            decisionId: decisions[0].id,
            reason: "Waiting for a resolution report",
          };
        if (
          open ||
          !verified ||
          !current?.() ||
          prior.some(
            (issue, index) =>
              issue.reference !== reference ||
              (!issue.observed &&
                decisions[index]?.id !== view.approvalId &&
                report?.state !== "reported"),
          ) ||
          decisions.some((decision) => !decision || decision.state === "closed")
        )
          return held(open?.id ?? decisions[0]?.id);
        store.run("DELETE FROM supervision_dispatch_exceptions WHERE reference = ?", reference);
        refresh();
      }
      const request = exchanges.consultation(reference);
      if (request && !cause)
        return { ...view, state: "waiting", reason: "Waiting for a supervised decision" };
      if (!cause || plan.state !== "active" || !current?.()) return view;
      const issueId =
        request?.requestId ??
        (view.workspaceId &&
        (prs.publicationHeld(view.workspaceId) ||
          prs.publicationStatus(view.workspaceId)?.mergeSubmittedAt != null)
          ? publicationIssue(view.workspaceId)
          : host.newId());
      const issue = { projectId, versionId, cardId, issueId };
      try {
        const receipt =
          cause === "publication" && view.workspaceId
            ? prs.publicationStatus(view.workspaceId)
            : undefined;
        const detail =
          (view.workspaceId && prs.publicationHold(view.workspaceId)?.detail) ??
          (receipt?.number && receipt.head
            ? `PR #${receipt.number} · ${receipt.head}. Merge held: ${view.reason}. Review on GitHub.`
            : view.reason);
        const result = await exchanges.ensureDecision(issue, { cause, detail }, () => {
          if (!current()) throw denied("The exception changed during review");
        });
        return held(result.id);
      } catch (error) {
        if (!current() || (error instanceof ApiError && error.code === "question_changed"))
          return held();
        throw error;
      }
    }

    const schedule = scheduler(host, {
      slots,
      inspect,
      work: activity,
      wake: (reference) => {
        if (activity(reference)?.merge) schedule.changed(false);
        else wake(reference, true);
      },
      dispatch: attempt(dispatch),
      reacquire: attempt((reference) => reacquire(reference, true)),
    });
    function refresh() {
      exchanges.reconcile();
      schedule.changed();
    }
    host.use(BoardChangesKey)(refresh);
    questions.onDecisionChange(refresh);
    workspaces.onChange(refresh);
    prs.onChange((workspaceId) => {
      refresh();
      const reserved = reservedFor(workspaceId);
      const plan = reserved && slots.plan(reserved.versionId);
      if (plan?.state === "ended") schedule.notify(plan.projectId);
    });
    const runs = host.use(PipelinesKey);
    runs.afterRunEnded(() => schedule.changed());
    runs.onChange(() => schedule.changed(false));
    agents.onChange((_id, change) => {
      if (change !== "activity" && change !== "children" && change !== "working")
        schedule.changed(change === "chat" || change === "model");
    });
    deliveries.onSettled(() => schedule.changed(false));
    host.jobs.onChange(({ kind, state }) => {
      if (kind === clarification && state === "done") schedule.changed();
    });

    const requestApproval = registerConsent(host, (projectId, blocker) => {
      const row = store.get<Claim>(
        `SELECT * FROM supervision_dispatch_claims WHERE ${blocker.kind === "card" ? "cardId" : "workspaceId"} = ?`,
        blocker.id,
      );
      if (!row?.chatId || !row.deliveryId) return;
      const { grant, hash, path } = authorization(row.reference, true);
      if (
        row.grantHash !== hash ||
        grant.projectId !== projectId ||
        grant.cardId !== row.cardId ||
        grant.versionId !== row.versionId
      )
        return;
      return [
        { projectId, cardId: row.cardId, versionId: row.versionId, workspaceId: row.workspaceId },
        ...path.bindings,
      ];
    });
    host.use(BridgeKey).setSupervisionRequester(requestApproval);
    host.provide(SupervisionDispatchKey, {
      requestApproval,
      currentWork: schedule.currentWork,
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
