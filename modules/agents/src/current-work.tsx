import { useApi } from "@pi-spore/module-api";
import { COLUMN_TITLES, ProjectStatus, parse, type Workspace } from "@pi-spore/shared";
import { AgentSpore, Button, cn, Dialog, MenuItem, MenuLabel, Tooltip } from "@pi-spore/ui";
import { BookOpen, ChevronRight, PanelRightClose, PanelRightOpen, RefreshCw } from "lucide-react";
import { type ComponentType, type ReactNode, useEffect, useRef, useState } from "react";
import { ChatMenu, PhoneSheet } from "./phone-row.js";

function useProjectStatus(projectId: string) {
  const api = useApi();
  const [status, setStatus] = useState<ProjectStatus | "unavailable">();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useRef<() => Promise<void>>(undefined);
  useEffect(() => {
    setStatus(undefined);
    let request = 0;
    let loading = false;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const subscriptions = new Map<string, () => void>();
    const invalidate = () => {
      if (loading) dirty = true;
      else timer ??= setTimeout(load, 150);
    };
    // Subscribing sends a snapshot too. Keep existing listeners across reads.
    function follow(snapshot?: ProjectStatus) {
      const topics = new Set(["kanban:board", "workspaces:list", "attention:inbox"]);
      for (const { id } of snapshot?.workspaces ?? []) {
        topics.add(`pipelines:${id}`);
        if (snapshot?.pullRequests !== "unavailable") topics.add(`github-pr:${id}`);
      }
      for (const [topic, stop] of subscriptions) {
        if (topics.has(topic)) continue;
        stop();
        subscriptions.delete(topic);
      }
      for (const topic of topics) {
        if (!subscriptions.has(topic)) subscriptions.set(topic, api.subscribe(topic, invalidate));
      }
    }
    async function load() {
      clearTimeout(timer);
      timer = undefined;
      loading = true;
      dirty = false;
      const current = ++request;
      try {
        const body = await api.get(`workspaces/projects/${encodeURIComponent(projectId)}/status`);
        if (current !== request) return;
        const snapshot = parse(ProjectStatus, body, "project status");
        follow(snapshot);
        setStatus(snapshot);
      } catch {
        if (current === request) setStatus("unavailable");
      } finally {
        if (current === request) {
          setRefreshing(false);
          loading = false;
          if (dirty) invalidate();
        }
      }
    }
    refresh.current = () => {
      setRefreshing(true);
      return load();
    };
    follow();
    void load();
    return () => {
      request++;
      refresh.current = undefined;
      clearTimeout(timer);
      for (const stop of subscriptions.values()) stop();
    };
  }, [api, projectId]);
  const counts = !status ? "Loading…" : status === "unavailable" ? "Unavailable" : summary(status);
  return { status, counts, refreshing, refresh: async () => refresh.current?.() };
}

function quantity(n: number, noun: string, more = 0) {
  return n ? `${n}${more ? "+" : ""} ${noun}${n === 1 ? "" : "s"}` : "";
}

function summary({
  cards,
  decisions,
  workspaces,
  pullRequests,
  docs,
  omitted,
  partial,
}: ProjectStatus) {
  const counts = [quantity(decisions.length, "decision", omitted.decisions)];
  function cardCount(n: number, label: string) {
    if (n) counts.push(`${n}${omitted.cards ? "+" : ""} ${label}`);
  }
  cardCount(cards.filter((card) => card.blocked).length, "blocked");
  cardCount(cards.filter((card) => card.column === "review").length, "in review");
  cardCount(cards.filter((card) => card.column === "in-progress").length, "in progress");
  if (!decisions.length && !cards.length) {
    counts.push(quantity(workspaces.length, "workspace", omitted.workspaces));
    if (pullRequests !== "unavailable")
      counts.push(quantity(pullRequests.length, "PR", omitted.pullRequests));
  }
  if (partial || docs === "unavailable" || pullRequests === "unavailable") counts.push("Partial");
  return counts.filter(Boolean).join(" · ") || "No current work";
}

function Row({ label, children, warn }: { label: string; children: ReactNode; warn?: boolean }) {
  return (
    <div className="grid gap-x-3 @min-[24rem]:grid-cols-[6rem_minmax(0,1fr)]">
      <span className={cn("font-medium", warn ? "text-warn" : "text-muted")}>{label}</span>
      <div>{children}</div>
    </div>
  );
}

type Card = ProjectStatus["cards"][number];
type Place = ProjectStatus["workspaces"][number];

function PipelineLink({ pipeline }: { pipeline: NonNullable<Place["pipeline"]> }) {
  const { id, pipelineId, href, state, paused, asking, blocked } = pipeline;
  const flags = [paused && "paused", asking && "asking", blocked && "blocked"].filter(Boolean);
  return (
    <a
      href={href}
      title={`${pipelineId} · ${id}`}
      className={cn((flags.length || state === "waiting_user") && "text-warn")}
    >
      Pipeline {state === "waiting_user" ? "waiting for you" : state}
      {flags.length > 0 && ` (${flags.join(", ")})`}
    </a>
  );
}

function WorkRows({ status }: { status: ProjectStatus }) {
  const { decisions, cards, workspaces, pullRequests, omitted, docs } = status;
  const prs = pullRequests === "unavailable" ? [] : pullRequests;
  const shownPrs = new Set<number>();
  const shownPlaces = new Set<string>();

  function prLink(number: number) {
    const pr = prs.find((item) => item.number === number);
    if (!pr)
      return (
        <span className="text-warn">
          PR #{number} {omitted.pullRequests ? "omitted" : "unavailable"}
        </span>
      );
    const shared = shownPrs.has(number);
    shownPrs.add(number);
    return (
      <span className={pr.stale ? "text-warn" : "text-muted"}>
        <a href={pr.href}>PR #{number}</a>
        {!shared && ` ${pr.state} (last known${pr.stale ? ", stale" : ""})`}
      </span>
    );
  }

  function workspace(id: string | null, referenceOnly = false) {
    const place = workspaces.find((item) => item.id === id);
    if (!place)
      return (
        <span className="text-warn" title={id ?? undefined}>
          Workspace {id !== null && omitted.workspaces ? "omitted" : "unavailable"}
        </span>
      );
    const { href, name, state, pipeline, prNumber } = place;
    const link = (
      <a href={href} title={place.id}>
        {name}
      </a>
    );
    if (referenceOnly || shownPlaces.has(place.id)) return link;
    shownPlaces.add(place.id);
    return (
      <>
        {link} {state}
        {(pipeline || prNumber !== undefined) && (
          <div>
            {pipeline && <PipelineLink pipeline={pipeline} />}
            {pipeline && prNumber !== undefined && " · "}
            {prNumber !== undefined && prLink(prNumber)}
          </div>
        )}
      </>
    );
  }

  function prerequisites(card: Card) {
    const missing = card.prerequisites.filter((item) => item.kind === "unavailable").length;
    return (
      <>
        {card.prerequisites.map(
          (item, index) =>
            item.kind !== "unavailable" && (
              <span
                key={`${item.kind}:${item.id}`}
                className={cn((index > 0 || card.workspaceId !== undefined) && "block")}
              >
                {item.open ? " waits for " : " · Prerequisite: "}
                <a href={item.href} title={item.id}>
                  {item.kind === "card" ? item.title : item.name}
                </a>
                {item.kind === "card" ? (
                  <>
                    {" "}
                    ({COLUMN_TITLES[item.column]}
                    {item.workspaceId !== undefined && <> · {workspace(item.workspaceId, true)}</>})
                  </>
                ) : (
                  ` (${item.state})`
                )}
              </span>
            ),
        )}
        {missing > 0 && <div className="text-warn">Prerequisites unavailable: {missing}</div>}
        {card.omittedPrerequisites > 0 && (
          <div className="text-warn">Prerequisites omitted: {card.omittedPrerequisites}</div>
        )}
      </>
    );
  }

  return (
    <>
      {decisions.map((item) => (
        <Row key={item.id} label="Needs you" warn>
          <a href={item.href} title={`${item.kind}: ${item.id} · Workspace: ${item.workspaceId}`}>
            {item.label} → Home
          </a>
        </Row>
      ))}
      {cards.map((card) => {
        const column = card.column === "review" ? "In review" : COLUMN_TITLES[card.column];
        return (
          <Row key={card.id} label={card.blocked ? "Blocked" : column} warn={card.blocked}>
            <a href={card.href} title={card.id}>
              {card.title}
            </a>
            {card.blocked && ` (${COLUMN_TITLES[card.column]})`}
            {card.workspaceId !== undefined && <> · {workspace(card.workspaceId)}</>}
            {prerequisites(card)}
          </Row>
        );
      })}
      {workspaces
        .filter((place) => !shownPlaces.has(place.id))
        .map((place) => (
          <Row key={place.id} label="Workspace">
            {workspace(place.id)}
          </Row>
        ))}
      {prs
        .filter((pr) => !shownPrs.has(pr.number))
        .map((pr) => (
          <Row key={pr.number} label="Pull request">
            {prLink(pr.number)}
          </Row>
        ))}
      {pullRequests === "unavailable" && (
        <span className="text-warn">Pull requests unavailable</span>
      )}
      {Object.values(omitted).some(Boolean) && (
        <span className="text-warn">
          Omitted:{" "}
          {[
            quantity(omitted.decisions, "decision"),
            quantity(omitted.cards, "card"),
            quantity(omitted.workspaces, "workspace"),
            quantity(omitted.pullRequests, "PR"),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2 text-muted">
        {docs === "docs/index.md" ? (
          <span>
            Project guide: <code>{docs}</code>
          </span>
        ) : (
          <span className={cn(docs === "unavailable" && "text-warn")}>Project guide {docs}</span>
        )}
        <a href="#/board">Open board</a>
      </div>
    </>
  );
}

type ProjectFiles = ComponentType<{ workspace: Workspace; phone: boolean }>;
let ProjectArtifacts: ProjectFiles | undefined;

export function setProjectArtifacts(component: ProjectFiles) {
  ProjectArtifacts = component;
}

export function PhoneProjectMenu({
  workspace,
  memoryHref,
  children,
}: {
  workspace: Workspace;
  memoryHref: string;
  children: ReactNode;
}) {
  const { status, counts, refreshing, refresh } = useProjectStatus(workspace.projectId);
  const [sheet, setSheet] = useState<"Current work" | "Project artifacts">();
  const trigger = useRef<HTMLButtonElement>(null);
  const summaryLine = (
    <span
      aria-live="polite"
      className={cn("block text-xs text-muted", status === "unavailable" && "text-warn")}
    >
      {counts}
    </span>
  );
  return (
    <>
      <ChatMenu trigger={trigger}>
        <MenuItem onSelect={() => setSheet("Current work")}>
          <span className="flex-1">Current work{summaryLine}</span>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
        </MenuItem>
        {ProjectArtifacts && (
          <MenuItem onSelect={() => setSheet("Project artifacts")}>
            <span className="flex-1">Project artifacts</span>
            <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
          </MenuItem>
        )}
        <MenuItem href={memoryHref}>
          <span className="flex-1">
            Memory
            <span className="block text-xs text-muted">Project notes &amp; global preferences</span>
          </span>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
        </MenuItem>
        <MenuLabel>Chat</MenuLabel>
        {children}
      </ChatMenu>
      <Dialog.Root open={!!sheet} onOpenChange={() => setSheet(undefined)}>
        <PhoneSheet title={sheet ?? "Current work"} returnFocus={trigger}>
          {sheet === "Project artifacts" && ProjectArtifacts ? (
            <ProjectArtifacts workspace={workspace} phone />
          ) : (
            <>
              <div className="flex items-center justify-between gap-2 border-b border-line px-2 py-2">
                {summaryLine}
                <Button
                  size="sm"
                  aria-label="Refresh current work"
                  aria-busy={refreshing}
                  onClick={refresh}
                >
                  <RefreshCw aria-hidden="true" className={cn(refreshing && "animate-spin")} />
                  Refresh
                </Button>
              </div>
              {status && status !== "unavailable" && (
                <div className="flex flex-col gap-3 px-2 py-3 [&_a]:inline-flex [&_a]:min-h-11 [&_a]:max-w-full [&_a]:items-center">
                  <WorkRows status={status} />
                </div>
              )}
            </>
          )}
        </PhoneSheet>
      </Dialog.Root>
    </>
  );
}

export function CurrentWork({
  workspace,
  name,
  memoryHref,
}: {
  workspace: Workspace;
  name: string;
  memoryHref: string;
}) {
  const { projectId } = workspace;
  const { status, counts, refreshing, refresh } = useProjectStatus(projectId);
  const [expanded, setExpanded] = useState(true);
  return (
    <aside
      aria-label="Project work"
      className={cn(
        "@container flex shrink-0 flex-col border-l border-line bg-panel text-[13px] [overflow-wrap:anywhere]",
        expanded ? "w-[min(352px,44%)]" : "w-10",
      )}
    >
      <div className="flex h-[54px] shrink-0 items-center justify-between border-b border-line px-1">
        {expanded && (
          <span className="ml-4 flex h-full items-center border-b-2 border-accent font-medium">
            Work
          </span>
        )}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-expanded={expanded}
          aria-label={expanded ? "Hide work" : "Show work"}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <PanelRightClose /> : <PanelRightOpen />}
        </Button>
      </div>
      {expanded && (
        <div className="overflow-y-auto p-5 [scrollbar-width:thin] @max-xs:p-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="m-0 text-[17px] font-semibold">Current work</h2>
            <Tooltip label="Refresh current work" side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                className="ml-auto"
                aria-label="Refresh current work"
                aria-busy={refreshing}
                onClick={refresh}
              >
                <RefreshCw aria-hidden="true" className={cn(refreshing && "animate-spin")} />
              </Button>
            </Tooltip>
          </div>
          <div
            aria-live="polite"
            className={cn("mt-1 text-muted", status === "unavailable" && "text-warn")}
          >
            {name} · {counts}
          </div>
          {status && status !== "unavailable" && (
            <div className="mt-5 flex flex-col gap-4">
              <WorkRows status={status} />
            </div>
          )}
          {ProjectArtifacts && <ProjectArtifacts workspace={workspace} phone={false} />}
          <div className="my-5 flex items-center gap-3 border-y border-line py-5">
            <AgentSpore projectId={projectId} className="size-9 shrink-0" />
            <div>
              {name}
              <div className="text-xs text-muted">Project Agent</div>
            </div>
          </div>
          <a
            className="flex items-center gap-2 text-fg no-underline hover:text-accent-strong"
            href={memoryHref}
          >
            <BookOpen className="size-4 text-muted" /> Memory
            <ChevronRight className="ml-auto size-3 text-muted" />
          </a>
        </div>
      )}
    </aside>
  );
}
