import { isDeepStrictEqual } from "node:util";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ApprovalsKey } from "@pi-spore/mod-attention/server";
import { PullRequestsKey } from "@pi-spore/mod-github-pr/server";
import { CardsKey } from "@pi-spore/mod-kanban/server";
import { PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { SupervisionKey } from "@pi-spore/mod-supervision/server";
import type { ResultBinding } from "@pi-spore/mod-supervision-evidence/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type BridgeCaller, type ServerHost } from "@pi-spore/module-api";
import { type Approval, parse, SUPERVISION_APPROVAL, SupervisionSubject } from "@pi-spore/shared";
import type { SupervisionDispatch } from "./contract.js";
import { issuePlan, model, required, stale } from "./grants.js";

type Member = SupervisionSubject["members"][number];
type Blocker = Member["facts"]["blockers"][number];
interface Request extends BridgeCaller {
  projectId: string;
  versionId: string;
  approvalId: string;
}

export function registerConsent(
  host: ServerHost,
  outside: (projectId: string, blocker: Blocker) => ResultBinding[] | undefined,
): SupervisionDispatch["requestApproval"] {
  const { store } = host;
  const approvals = host.use(ApprovalsKey);
  const agents = host.use(AgentsKey);
  const workspaces = host.use(WorkspacesKey);
  const cards = host.use(CardsKey);
  const projects = host.use(ProjectsKey);
  const drafts = host.use(SupervisionKey);
  const pipelines = host.use(PipelinesKey);
  const prs = host.use(PullRequestsKey);

  function planner(caller: BridgeCaller) {
    const chat = agents.get(caller.agentId);
    const place = workspaces.get(caller.workspaceId);
    if (
      chat.workspaceId !== place.id ||
      chat.kind !== "worker" ||
      chat.role !== "planner" ||
      !chat.active ||
      agents.isClosed(chat.id) ||
      !place.planner ||
      place.state !== "active"
    )
      throw new ApiError(403, "wrong_chat", "Only the active Project Agent can request approval");
    return place.projectId;
  }

  function review(projectId: string, versionId: string): SupervisionSubject {
    const project = projects.registration(projectId);
    const { draft, current } = drafts.review(project, { versionId });
    if (drafts.superseded(projectId, versionId) || current.some((m) => m.changes.length))
      throw stale();
    const selected = new Map(draft.members.map((m) => [m.cardId, m]));
    const conflict = store.get(
      `WITH selected AS (SELECT value FROM json_each(?))
       SELECT 1 FROM supervision_dispatch_claims WHERE cardId IN selected
       UNION ALL SELECT 1 FROM supervision_dispatch_plans LEFT JOIN supervision_dispatch_members USING (versionId)
         WHERE versionId = ? OR (state != 'ended' AND cardId IN selected)`,
      JSON.stringify([...selected.keys()]),
      versionId,
    );
    if (conflict)
      throw new ApiError(409, "plan_conflict", "This version or card already has supervised work");

    const issues = new Set<string>();
    const members = draft.members.map((member) => {
      const { cardId, facts } = member;
      if (facts.workspaceId || facts.archived || !["backlog", "ready"].includes(facts.column))
        issues.add(`Card ${cardId} is not available for an isolated start`);
      if (facts.model && facts.model !== model) issues.add(`Card ${cardId} requires another model`);
      if (member.openDecisions.length) issues.add(`Resolve the decisions for card ${cardId}`);
      if (facts.unresolvedTarget || !member.result.base)
        issues.add(`Resolve the target for card ${cardId}`);
      const prerequisites = new Map<string, Member["prerequisites"][number]>();
      const path = new Set([member]);
      for (const parent of path) {
        for (const edge of parent.after) path.add(required(selected, edge.cardId));
        for (const blocker of parent.facts.blockers) {
          if (blocker.kind === "card" && blocker.member) {
            path.add(required(selected, blocker.id));
            continue;
          }
          const sources = outside(projectId, blocker);
          if (!sources) issues.add(`No verified assignment for ${blocker.kind} ${blocker.id}`);
          for (const source of sources ?? []) {
            const { cardId, versionId, workspaceId } = source;
            const live = drafts
              .review(project, { versionId })
              .current.find((m) => m.cardId === cardId);
            const linked = cards.forWorkspace(workspaceId);
            if (
              selected.has(cardId) ||
              live?.facts?.workspaceId !== workspaceId ||
              live.changes.some((change) => change !== "availability") ||
              linked.length !== 1 ||
              linked[0]?.id !== cardId ||
              workspaces.get(workspaceId).projectId !== projectId ||
              workspaces.archiving().has(workspaceId)
            )
              throw stale();
            prerequisites.set(cardId, { cardId, versionId, workspaceId });
          }
        }
        if (parent !== member)
          prerequisites.set(parent.cardId, { cardId: parent.cardId, versionId });
      }
      return {
        ...member,
        title: cards.get(cardId).title,
        prerequisites: [...prerequisites.values()],
      };
    });
    return { ...draft, members, projectName: project.name, model, issues: [...issues] };
  }

  async function availability(
    projectId: string,
    workspaceId: string,
    versionId: string,
    verifyRepository = true,
  ) {
    const project = await projects.get(projectId);
    const vcs = projects.vcsFor(project);
    const [lines, available] = await Promise.all([
      vcs.lines?.list(project),
      pipelines.freshPipelines(workspaceId, model),
    ]);
    const subject = review(projectId, versionId);
    if (!vcs.isolationModes.includes("new") || !vcs.changes || !vcs.verifyCheckout || !lines)
      subject.issues.push("The provider cannot verify a new isolated checkout");
    for (const { result, cardId } of subject.members) {
      if (result.base && !lines?.lines.includes(result.base))
        subject.issues.push(`Base unavailable for card ${cardId}`);
    }
    for (const pipeline of subject.allowedPipelines) {
      if (!available.includes(pipeline))
        subject.issues.push(`Pipeline ${pipeline} cannot start a new ${model} worker`);
    }
    const bases = new Set(
      subject.members.flatMap(({ result }) =>
        result.kind === "pr" && result.base ? [result.base] : [],
      ),
    );
    if (verifyRepository && !subject.issues.length && bases.size) {
      const repository = await prs.publicationRepository(projectId, [...bases]);
      if (repository) subject.repository = repository;
    }
    return subject;
  }

  function binding(approval: Approval) {
    const row = store.get<Request>(
      "SELECT * FROM supervision_dispatch_requests WHERE approvalId = ?",
      approval.id,
    );
    if (
      !row ||
      row.agentId !== approval.agentId ||
      row.workspaceId !== approval.workspaceId ||
      workspaces.get(row.workspaceId).projectId !== row.projectId
    )
      throw stale();
    return row;
  }

  approvals.register({
    kind: SUPERVISION_APPROVAL,
    subject: SupervisionSubject,
    async approve(subject, approval) {
      const { projectId, versionId, workspaceId } = binding(approval);
      const original = parse(SupervisionSubject, approval.subject, "supervision approval");
      const { delegatePRs, ...terms } = subject;
      if (
        (delegatePRs && !original.repository) ||
        !isDeepStrictEqual({ ...original, activeLimit: subject.activeLimit }, terms)
      )
        throw new ApiError(
          422,
          "plan_edited",
          "Only the active limit and offered PR choice can change",
        );
      const fresh = await availability(projectId, workspaceId, versionId, !!original.repository);
      const { publicationPolicy, ...offered } = original;
      if (fresh.issues.length || !isDeepStrictEqual(fresh, offered)) throw stale();
      return `Approved supervision version ${versionId} with up to ${subject.activeLimit} active cards. ${delegatePRs ? `Delegated eligible PRs on ${subject.repository} to pi-spore.` : "Each PR needs separate approval."}`;
    },
    decided(subject, approval, approved) {
      if (!approved) return;
      const { projectId, versionId } = binding(approval);
      const { repository, publicationPolicy, delegatePRs, ...terms } = subject;
      const fresh = review(projectId, versionId);
      fresh.activeLimit = terms.activeLimit;
      if (fresh.issues.length || !isDeepStrictEqual(fresh, terms)) throw stale();
      issuePlan(host, subject);
    },
  });

  return async (caller, versionId, callKey) => {
    const projectId = planner(caller);
    const replay = () => {
      const prior = store.get<Request>(
        "SELECT * FROM supervision_dispatch_requests WHERE agentId = ? AND callKey = ?",
        caller.agentId,
        callKey,
      );
      if (!prior) return;
      if (
        prior.versionId !== versionId ||
        prior.projectId !== projectId ||
        prior.workspaceId !== caller.workspaceId
      )
        throw new ApiError(422, "idempotency_mismatch", "This tool call id was already used");
      return { approvalId: prior.approvalId };
    };
    const prior = replay();
    if (prior) return prior;
    const subject = await availability(projectId, caller.workspaceId, versionId);
    if (subject.repository) subject.publicationPolicy = "configured";
    return store.transaction(() => {
      if (planner(caller) !== projectId) throw stale();
      const prior = replay();
      if (prior) return prior;
      if (
        approvals
          .current(SUPERVISION_APPROVAL)
          .some(
            (a) =>
              a.state === "open" &&
              parse(SupervisionSubject, a.subject, "supervision approval").versionId === versionId,
          )
      )
        throw new ApiError(409, "approval_pending", "This version is already awaiting approval");
      const { id: approvalId } = approvals.file(caller, {
        kind: SUPERVISION_APPROVAL,
        subject,
        title: `Supervise ${subject.members.length} cards in ${subject.projectName}`,
        reason:
          "Allow isolated starts and in-scope pipelines. Each PR needs separate approval unless you delegate it here.",
      });
      store.run(
        `INSERT INTO supervision_dispatch_requests (approvalId, projectId, versionId, workspaceId, agentId, callKey)
                 VALUES (?, ?, ?, ?, ?, ?)`,
        approvalId,
        projectId,
        versionId,
        caller.workspaceId,
        caller.agentId,
        callKey,
      );
      return { approvalId };
    });
  };
}
