import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Questions } from "@pi-spore/mod-attention/server";
import type { Cards } from "@pi-spore/mod-kanban/server";
import type { Projects } from "@pi-spore/mod-projects/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import {
  type Card,
  type CardBlocker,
  type LatestPipeline,
  ORIENTATION_LIMIT,
  PREREQUISITE_LIMIT,
  type ProjectOrientation,
  type ProjectStatus,
  STATUS_LABEL_LENGTH,
  STATUS_LIMIT,
  type Workspace,
} from "@pi-spore/shared";
import type { CachedPr, CachedPrReader } from "./contract.js";

interface Sources {
  projects: Projects;
  workspaces: Workspaces;
  cards: Cards;
  questions: Questions;
  latestPipeline(workspaceId: string): LatestPipeline | undefined;
  cachedPr: CachedPrReader | undefined;
}

function docsIndex(root: string): ProjectStatus["docs"] {
  try {
    if (!lstatSync(root).isDirectory()) return "unavailable";
    const docs = lstatSync(join(root, "docs"), { throwIfNoEntry: false });
    if (!docs) return "missing";
    if (!docs.isDirectory()) return "unavailable";
    const index = lstatSync(join(root, "docs/index.md"), { throwIfNoEntry: false });
    return !index ? "missing" : index.isFile() ? "docs/index.md" : "unavailable";
  } catch {
    return "unavailable";
  }
}

export function orientation(status: ProjectStatus, name: string): ProjectOrientation {
  const cards = status.cards.slice(0, ORIENTATION_LIMIT).map(({ id, title, column, blocked }) => ({
    id,
    title,
    column,
    blocked,
  }));
  const workspaces = status.workspaces
    .slice(0, ORIENTATION_LIMIT)
    .map(({ id, name, state, pipeline, prNumber }) => ({
      id,
      name,
      state,
      ...(pipeline && { pipeline: pipeline.state }),
      ...(prNumber !== undefined && { prNumber }),
    }));
  const omitted = {
    cards: status.cards.length + status.omitted.cards - cards.length,
    workspaces: status.workspaces.length + status.omitted.workspaces - workspaces.length,
  };
  return {
    projectId: status.projectId,
    name: name.slice(0, STATUS_LABEL_LENGTH).toWellFormed(),
    docs: status.docs,
    openDecisions: status.decisions.length + status.omitted.decisions,
    cards,
    workspaces,
    cachedPullRequests:
      status.pullRequests === "unavailable"
        ? "unavailable"
        : status.pullRequests.length + status.omitted.pullRequests,
    omitted,
    partial: status.partial || omitted.cards > 0 || omitted.workspaces > 0,
  };
}

export async function projectStatus(projectId: string, sources: Sources): Promise<ProjectStatus> {
  const project = await sources.projects.get(projectId);
  const docs = docsIndex(project.path);
  const places = new Map(sources.workspaces.list({ projectId }).map((w) => [w.id, w]));
  const open = sources.questions.openDecisions(new Set(places.keys()));
  const board = sources.cards.list({ projectId });
  const byId = new Map(board.map((card) => [card.id, card]));
  const active = board
    .filter(
      (card) =>
        card.column === "in-progress" ||
        card.column === "review" ||
        (card.column !== "done" && card.blocked),
    )
    .sort((a, b) => Number(b.blocked) - Number(a.blocked));

  let partial = false;
  const label = (text: string) => {
    const line = text.replace(/\s+/g, " ").trim();
    const chars = Array.from(line);
    if (chars.length <= STATUS_LABEL_LENGTH) return line;
    partial = true;
    return `${chars.slice(0, STATUS_LABEL_LENGTH - 1).join("")}…`;
  };
  const decisions = open.slice(0, STATUS_LIMIT).map(({ id, workspaceId, kind, approvalKind }) => ({
    id,
    workspaceId,
    kind,
    href: "#/",
    label: label(`${approvalKind ?? "Question"} · ${places.get(workspaceId)?.name}`),
  }));
  const cardLink = ({ id, title, column, workspaceId }: Card, related: Set<string>) => {
    const link = { id, title: label(title), column, href: `#/board/${id}` };
    if (!workspaceId) return link;
    const workspace = places.get(workspaceId);
    if (!workspace || workspace.planner) {
      partial = true;
      return { ...link, workspaceId: null };
    }
    related.add(workspaceId);
    return { ...link, workspaceId };
  };
  const workspaceLink = ({ id, name, state }: Workspace) => ({
    id,
    name: label(name),
    state,
    href: `#/workspaces/${id}`,
  });
  const relevant = new Set(open.map((d) => d.workspaceId));
  const blockers = new Set<string>();
  const prerequisite = ({
    kind,
    id,
    open,
  }: CardBlocker): ProjectStatus["cards"][number]["prerequisites"][number] => {
    if (kind === "card") {
      const card = byId.get(id);
      if (card) return { kind, ...cardLink(card, open ? blockers : relevant), open };
    } else {
      const workspace = places.get(id);
      if (workspace && !workspace.planner) {
        (open ? blockers : relevant).add(id);
        return { kind, ...workspaceLink(workspace), open };
      }
    }
    partial = true;
    return { kind: "unavailable" };
  };
  const cards = active.slice(0, STATUS_LIMIT).map((card) => {
    const { blocked, blockedBy } = card;
    const prerequisites = blockedBy
      .toSorted((a, b) => Number(b.open) - Number(a.open))
      .slice(0, PREREQUISITE_LIMIT)
      .map(prerequisite);
    const omittedPrerequisites = blockedBy.length - prerequisites.length;
    if (omittedPrerequisites) partial = true;
    return { ...cardLink(card, relevant), blocked, prerequisites, omittedPrerequisites };
  });

  const work = [...places.values()]
    .filter((w) => !w.planner && (w.state === "active" || relevant.has(w.id) || blockers.has(w.id)))
    .map((workspace) => {
      const pipeline = sources.latestPipeline(workspace.id);
      const priority =
        pipeline?.blocked ||
        pipeline?.asking ||
        pipeline?.state === "waiting_user" ||
        blockers.has(workspace.id)
          ? 2
          : relevant.has(workspace.id)
            ? 1
            : 0;
      return { workspace, pipeline, priority };
    })
    .sort((a, b) => b.priority - a.priority);
  const prs = new Map<number, CachedPr & { href: string }>();
  const workspaces: ProjectStatus["workspaces"] = [];
  for (const { workspace, pipeline } of work) {
    const pr = sources.cachedPr?.(workspace.id);
    if (pr) {
      const previous = prs.get(pr.number);
      if (!previous || previous.checkedAt < pr.checkedAt)
        prs.set(pr.number, { ...pr, href: `#/workspaces/${workspace.id}?pane=pr` });
    }
    if (workspaces.length === STATUS_LIMIT) continue;
    const link = workspaceLink(workspace);
    workspaces.push({
      ...link,
      ...(pipeline
        ? { pipeline: { ...pipeline, href: `${link.href}?pane=pipeline&run=${pipeline.id}` } }
        : {}),
      ...(pr ? { prNumber: pr.number } : {}),
    });
  }
  const omitted = {
    decisions: open.length - decisions.length,
    cards: active.length - cards.length,
    workspaces: work.length - workspaces.length,
    pullRequests: Math.max(0, prs.size - STATUS_LIMIT),
  };
  return {
    projectId,
    decisions,
    cards,
    workspaces,
    pullRequests: sources.cachedPr
      ? [...prs.values()].slice(0, STATUS_LIMIT).map(({ number, href, state, stale }) => ({
          number,
          href,
          state,
          lastKnown: true,
          stale,
        }))
      : "unavailable",
    docs,
    omitted,
    partial: partial || Object.values(omitted).some(Boolean),
  };
}
