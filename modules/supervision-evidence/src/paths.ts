import { isDeepStrictEqual } from "node:util";
import type { PullRequests } from "@pi-spore/mod-github-pr/server";
import type { Cards } from "@pi-spore/mod-kanban/server";
import type { Supervision } from "@pi-spore/mod-supervision/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import type { Project, SupervisionReview } from "@pi-spore/shared";
import type { CreatedCheckout, PrerequisitePath, ResultBinding } from "./contract.js";

interface Owners {
  cards: Cards;
  supervision: Supervision;
  workspaces: Workspaces;
}

export function resolvePath(
  { cards, supervision, workspaces }: Owners,
  project: Project,
  path: PrerequisitePath,
  created?: CreatedCheckout,
  linkedRoot?: string,
) {
  const reviews = new Map<string, SupervisionReview>();
  function review(versionId: string) {
    let result = reviews.get(versionId);
    if (!result) {
      result = supervision.review(project, { versionId });
      reviews.set(versionId, result);
    }
    return result;
  }

  const root = review(path.versionId);
  const merges = new Map<string, Parameters<PullRequests["verifyMerge"]>[0]>();
  const acceptances: ResultBinding[] = [];
  const visiting = new Set<string>();
  const checked = new Set<string>();
  const published = new Set(path.publishedWorkspaces);

  function workspace(id: string, cardId?: string) {
    const copy = workspaces.get(id);
    if (copy.projectId !== project.id || copy.planner || workspaces.archiving().has(id))
      throw new Error(`Workspace ${id} is unavailable for this project`);
    if (cards.forWorkspace(id).some((card) => card.id !== cardId))
      throw new Error(`Workspace ${id} is linked to another card`);
    if (
      (cardId && published.has(id)) ||
      path.bindings.some((b) => b.workspaceId === id && b.cardId !== cardId)
    )
      throw new Error(`Ambiguous result for workspace ${id}`);
    return copy;
  }

  function visit(cardId: string, versionId: string, binding?: ResultBinding) {
    if (visiting.has(cardId)) throw new Error(`Dependency cycle at card ${cardId}`);
    if (checked.has(cardId)) return;
    visiting.add(cardId);
    const { draft, current } = review(versionId);
    const member = draft.members.find((m) => m.cardId === cardId);
    const live = current.find((m) => m.cardId === cardId);
    if (!member || !live?.facts) throw new Error(`Missing card ${cardId} in version ${versionId}`);
    if (member.openDecisions.length) throw new Error(`Resolve open decisions for card ${cardId}`);
    const changed = live.changes.filter((change) => change !== "availability");
    if (changed.length) throw new Error(`Review changed ${changed.join(", ")} for card ${cardId}`);
    if (live.facts.unresolvedTarget) throw new Error(`Resolve the PR target for card ${cardId}`);
    const open = live.facts.blockers.find((b) => b.open);
    if (open) throw new Error(`Card ${cardId} still depends on open ${open.kind} ${open.id}`);

    const saved = member.facts.workspaceId;
    const linked = live.facts.workspaceId;
    const required = binding?.workspaceId ?? linkedRoot;
    if (
      (saved && saved !== binding?.workspaceId) ||
      (required ? linked !== required : linked && linked !== created?.workspace.id)
    )
      throw new Error(`Workspace link changed for card ${cardId}`);

    function requireCard(id: string, requiredVersion?: string) {
      const matches = path.bindings.filter((b) => b.cardId === id);
      const source = matches[0];
      if (
        !source ||
        matches.length !== 1 ||
        source.projectId !== project.id ||
        (requiredVersion && source.versionId !== requiredVersion) ||
        (root.draft.members.some((m) => m.cardId === id) && source.versionId !== path.versionId)
      )
        throw new Error(`Need one matching result binding for card ${id}`);
      visit(id, source.versionId, source);
    }

    for (const edge of member.after) requireCard(edge.cardId, versionId);
    for (const blocker of member.facts.blockers) {
      const id = blocker.id;
      if (blocker.kind === "card") {
        requireCard(id, blocker.member ? versionId : undefined);
      } else if (published.has(id)) {
        workspace(id);
        merges.set(id, { projectId: project.id, workspaceId: id });
      } else {
        const source = path.bindings.find((b) => b.workspaceId === id);
        if (!source) throw new Error(`Need a result binding for workspace ${id}`);
        const selected = draft.members.some((m) => m.cardId === source.cardId);
        requireCard(source.cardId, selected ? versionId : undefined);
      }
    }

    if (binding) {
      const { workspaceId } = binding;
      workspace(workspaceId, cardId);
      if (member.result.kind === "non-code") acceptances.push(binding);
      else {
        const { base } = member.result;
        if (!base) throw new Error(`Missing PR base for card ${cardId}`);
        merges.set(workspaceId, { projectId: project.id, workspaceId, base });
      }
    }
    visiting.delete(cardId);
    checked.add(cardId);
  }

  visit(path.cardId, path.versionId);
  if (
    path.exact &&
    (checked.size !== path.bindings.length + 1 || [...published].some((id) => !merges.has(id)))
  )
    throw new Error("Prerequisite bindings do not match this path");
  if (created) {
    const copy = workspace(created.workspace.id, path.cardId);
    if (
      copy.state !== "active" ||
      copy.isolation !== "new" ||
      !isDeepStrictEqual(copy, created.workspace) ||
      path.bindings.some((b) => b.workspaceId === copy.id)
    )
      throw new Error(`Need a fresh active checkout for card ${path.cardId}`);
  }
  return { merges, acceptances };
}
