import { type AgentsWeb, AgentsWebKey } from "@pi-spore/mod-agents/web";
import {
  type ProjectAgentData,
  projectAgentHref,
  type UseProjectAgentData,
  WorkspaceViewKey,
} from "@pi-spore/mod-workspaces/web";
import { type ApiClient, useApi, type WebModule } from "@pi-spore/module-api";
import {
  type Approval,
  type HomeNotice,
  type InboxChat,
  type InboxItem,
  type InboxWorkspace,
  itemHref,
  itemKey,
  type Job,
  notification,
  type Project,
  type RunningItem,
} from "@pi-spore/shared";
import {
  AgentSpore,
  Button,
  Chip,
  EmptyState,
  Markdown,
  Notice,
  Page,
  PageHeader,
  Panel,
  PanelHeader,
  StatusLine,
  showToast,
  Textarea,
  usePhone,
} from "@pi-spore/ui";
import { Bell, CheckCheck, ChevronDown, House } from "lucide-react";
import {
  type ComponentType,
  type ReactNode,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { chatAsks, chatWaits, createInboxStore, type InboxStore } from "./inbox-store.js";
import { BlockedChip, PhonePushButton } from "./phone-push.js";
import { QuestionCard, setArtifactLink } from "./question-card.js";
import { type ApprovalViewProps, AttentionWebKey } from "./web-contract.js";

export * from "./web-contract.js";

/** Views of approval kinds, added by the modules that own them. */
const approvalViews = new Map<string, ComponentType<ApprovalViewProps>>();
const noticeViews = new Map<string, ComponentType<{ item: HomeNotice }>>();

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function validTimestamp(at: number): boolean {
  return Number.isFinite(at) && at > 0;
}

export function ago(at: number, now: number, compact = false): string {
  if (!validTimestamp(at)) return "";
  const seconds = Math.max(0, Math.round((now - at) / 1_000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return compact ? `${minutes}m` : `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return compact ? `${hours}h` : `${hours} h ago`;
  if (compact) return `${Math.floor(hours / 24)}d`;
  return new Date(at).toLocaleString();
}

let notificationFailureWarned = false;

function showNotification(item: InboxItem): void {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const { title, body } = notification(item);
  let shown: Notification;
  try {
    shown = new Notification(title, { body, tag: itemKey(item) });
  } catch (caught) {
    // Some phone browsers only allow notifications from a service worker. The inbox must still work.
    if (!notificationFailureWarned) {
      notificationFailureWarned = true;
      console.warn(`Desktop notification failed: ${message(caught)}`);
    }
    return;
  }
  shown.onclick = () => {
    window.focus();
    window.location.hash = "#/";
    shown.close();
  };
}

/** Where a chat opens: `#/workspaces/<workspace>/chats/<chat>`. */
const chatHref = (workspace: InboxWorkspace, chat: InboxChat) =>
  `#/workspaces/${workspace.id}/chats/${chat.id}`;

const DESKTOP_QUERY = "(hover: hover) and (pointer: fine)";

const TONES = {
  question: "warn",
  approval: "warn",
  dialog: "warn",
  failed: "fail",
  finished: "ok",
  notice: "warn",
} as const;

/**
 * Each new item makes one signal: a toast while the user looks at the page on a desktop, else a
 * notification. The chat on screen shows its own asks, so an item of it makes no signal at all while
 * the page is visible.
 */
function notifyItem(item: InboxItem, shownChat: () => string | undefined): void {
  if (
    item.kind !== "notice" &&
    item.chat.id === shownChat() &&
    document.visibilityState === "visible"
  ) {
    return;
  }
  if (!document.hasFocus()) {
    showNotification(item);
    return;
  }
  if (!window.matchMedia(DESKTOP_QUERY).matches) return;
  showToast({ ...notification(item), tone: TONES[item.kind], href: itemHref(item) });
}

/** The chat's name as Home shows it: its title, and what kind of chat it is when that is not the worker chat. */
function chatName(chat: InboxChat): string {
  const title = chat.title ?? "New chat";
  if (chat.kind === "side") return `${title} (side chat)`;
  if (chat.kind === "stage") return `${title} (pipeline stage)`;
  return chat.active ? title : `${title} (older chat)`;
}

/** A card's first line: the workspace, its project, the chat, and when the item came up. */
function Where({
  workspace,
  chat,
  at,
  children,
}: {
  workspace: InboxWorkspace;
  chat: InboxChat;
  at: number;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]">
      <a href={`#/workspaces/${workspace.id}`} className="font-semibold">
        {workspace.name}
      </a>
      <span className="text-muted">{workspace.projectName}</span>
      <a href={chatHref(workspace, chat)} className="max-w-64 truncate text-muted">
        {chatName(chat)}
      </a>
      {workspace.state !== "active" && <Chip>{workspace.state}</Chip>}
      {children}
      {validTimestamp(at) && (
        <span className="ml-auto text-xs text-muted" title={new Date(at).toLocaleString()}>
          {ago(at, Date.now())}
        </span>
      )}
    </div>
  );
}

/** The view for kinds without their own: what would happen, why, and the two choices. */
function PlainApprovalView({ approval, busy, approve, decline }: ApprovalViewProps) {
  const [note, setNote] = useState("");
  return (
    <div className="flex flex-col gap-2.5">
      <p className="m-0 text-sm font-medium">{approval.title}</p>
      <Markdown text={approval.reason} className="text-sm" />
      <DeclineNote note={note} onChange={setNote} />
      <div className="flex gap-2 max-md:flex-wrap">
        <Button variant="primary" disabled={busy} onClick={() => approve()}>
          Approve
        </Button>
        <Button disabled={busy} onClick={() => decline(note.trim() || undefined)}>
          Decline
        </Button>
      </div>
    </div>
  );
}

/** An optional note for the agent when the user declines. */
function DeclineNote({ note, onChange }: { note: string; onChange: (note: string) => void }) {
  return (
    <Textarea
      value={note}
      onChange={(event) => onChange(event.target.value)}
      placeholder="A note for the agent if you decline (optional)"
      aria-label="Note for the agent"
      rows={2}
    />
  );
}

function ApprovalCard({
  approval,
  onError,
}: {
  approval: Approval;
  onError: (text: string) => void;
}) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const send = (path: string, body: unknown) => {
    setBusy(true);
    // On success the inbox drops the item; on failure the user can try again.
    api
      .send("POST", `attention/approvals/${approval.id}/${path}`, body)
      .catch((caught: unknown) => {
        onError(message(caught));
        setBusy(false);
      });
  };
  const View = approvalViews.get(approval.kind) ?? PlainApprovalView;
  return (
    <View
      approval={approval}
      busy={busy}
      approve={(subject) => send("approve", subject === undefined ? {} : { subject })}
      decline={(note) => send("decline", note === undefined ? {} : { note })}
    />
  );
}

const TITLES: Record<InboxItem["kind"], string> = {
  question: "Question",
  approval: "Approval",
  dialog: "Waiting for an answer",
  failed: "Agent failed",
  finished: "Finished, waits for you",
  notice: "Needs you",
};

function NoticeCard({ item }: { item: Extract<InboxItem, { kind: "notice" }> }) {
  const View = noticeViews.get(item.source);
  return (
    <Panel aria-label={`${TITLES.notice}: ${item.title}`}>
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Chip tone={TONES.notice}>{TITLES.notice}</Chip>
          <span className="font-semibold">{item.title}</span>
          {validTimestamp(item.at) && (
            <span className="ml-auto text-xs text-muted" title={new Date(item.at).toLocaleString()}>
              {ago(item.at, Date.now())}
            </span>
          )}
        </div>
        {View ? (
          <View item={item} />
        ) : (
          <>
            {item.detail && <p className="m-0 text-sm text-muted">{item.detail}</p>}
            <div>
              <Button size="sm" asChild>
                <a href={itemHref(item)} className="no-underline">
                  Open
                </a>
              </Button>
            </div>
          </>
        )}
      </div>
    </Panel>
  );
}

function ItemCard({
  item,
  DialogCard,
  onError,
}: {
  item: Exclude<InboxItem, { kind: "notice" }>;
  DialogCard: AgentsWeb["DialogCard"];
  onError: (text: string) => void;
}) {
  const api = useApi();
  const call = (path: string, body?: unknown) =>
    api.send("POST", path, body).catch((caught: unknown) => onError(message(caught)));
  return (
    <Panel aria-label={`${TITLES[item.kind]}: ${item.workspace.name}`}>
      <div className="flex flex-col gap-3">
        <Where workspace={item.workspace} chat={item.chat} at={item.at}>
          <Chip tone={TONES[item.kind]}>{TITLES[item.kind]}</Chip>
        </Where>
        {item.kind === "question" && <QuestionCard question={item.question} onError={onError} />}
        {item.kind === "approval" && <ApprovalCard approval={item.approval} onError={onError} />}
        {item.kind === "dialog" && (
          <DialogCard
            dialog={item.dialog}
            onAnswer={(answer) =>
              void call(`agents/${item.agentId}/dialog`, { dialogId: item.dialog.id, ...answer })
            }
          />
        )}
        {item.kind === "failed" && (
          <pre className="m-0 max-h-40 overflow-auto rounded-lg bg-raised p-2 text-xs whitespace-pre-wrap">
            {item.error}
          </pre>
        )}
        {(item.kind === "failed" || item.kind === "finished") && (
          <div className="flex gap-2">
            <Button size="sm" asChild>
              <a href={itemHref(item)} className="no-underline">
                Open chat
              </a>
            </Button>
            {item.kind === "finished" && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void call(`agents/${item.agentId}/seen`)}
              >
                Dismiss
              </Button>
            )}
          </div>
        )}
      </div>
    </Panel>
  );
}

/** The chat's open questions and approvals at the end of the chat: the same cards as Home, so an answer leaves both. */
function ChatAsks({ store, chatId }: { store: InboxStore; chatId: string }) {
  const inbox = useSyncExternalStore(store.subscribe, store.get);
  const [error, setError] = useState<string | undefined>();
  const asks = chatAsks(inbox, chatId);
  if (asks.length === 0) return null;
  return (
    <div className="flex flex-col gap-3">
      {error && (
        <Notice tone="fail">
          <div className="flex items-start gap-2">
            <span className="flex-1">{error}</span>
            <Button size="sm" variant="ghost" onClick={() => setError(undefined)}>
              Dismiss
            </Button>
          </div>
        </Notice>
      )}
      {asks.map((item) => (
        <Panel key={itemKey(item)} aria-label={`${TITLES[item.kind]} from this chat`}>
          <div className="flex flex-col gap-3">
            <div>
              <Chip tone={TONES[item.kind]}>{TITLES[item.kind]}</Chip>
            </div>
            {item.kind === "question" ? (
              <QuestionCard question={item.question} onError={setError} />
            ) : (
              <ApprovalCard approval={item.approval} onError={setError} />
            )}
          </div>
        </Panel>
      ))}
    </div>
  );
}

const RUNNING_TEXT: Record<RunningItem["status"], string> = {
  busy: "Working",
  starting: "Starting",
  waiting: "Waiting for a free agent slot",
  helpers: "Working (helper running)",
  pipeline: "Working",
  idle: "Idle",
  stopped: "Stopped",
  failed: "Failed",
};

function runningTone(run: RunningItem) {
  return run.status === "waiting" || (run.detail && run.status !== "pipeline") ? "warn" : "run";
}

function RunningRow({ run }: { run: RunningItem }) {
  return (
    <li className="flex items-center gap-3 py-2.5 text-[13px] max-md:grid max-md:grid-cols-[minmax(0,1fr)_fit-content(50%)] max-md:gap-1.5">
      <a href={`#/workspaces/${run.workspace.id}`} className="[overflow-wrap:anywhere] md:w-[28%]">
        {run.workspace.name}
      </a>
      <div className="min-w-0 flex-1 max-md:col-span-2 max-md:row-start-2">
        <div className="flex items-center gap-1">
          <a href={chatHref(run.workspace, run.chat)} className="truncate text-fg underline">
            {chatName(run.chat)}
          </a>
          {run.others !== undefined && <span className="shrink-0">· +{run.others} more</span>}
        </div>
        {run.activity !== undefined && (
          <div title={run.activity} className="mt-0.5 truncate text-xs text-muted">
            {run.activity}
          </div>
        )}
      </div>
      <Chip tone={runningTone(run)} className="min-w-0 rounded-full px-2 py-0.5 md:max-w-[30%]">
        {run.detail ?? RUNNING_TEXT[run.status]}
      </Chip>
      {validTimestamp(run.since) && (
        <span className="text-xs text-muted max-md:col-span-2 md:w-19 md:text-right">
          since {ago(run.since, Date.now(), true)}
        </span>
      )}
    </li>
  );
}

function RunningWork({ name, runs }: { name: string; runs: RunningItem[] }) {
  const [expanded, setExpanded] = useState(false);
  const noun = runs.length === 1 ? "workspace" : "workspaces";
  return (
    <>
      <Button
        className="h-10 justify-between px-3 text-[13px] max-md:px-2 max-md:text-xs"
        aria-label={`${runs.length} running ${noun} for ${name}`}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span>
          {runs.length} <span className="max-md:hidden">running </span>
          {noun}
        </span>
        <ChevronDown aria-hidden className={expanded ? "rotate-180" : ""} />
      </Button>
      {expanded && (
        <ul className="col-span-2 mb-3 ml-1.5 divide-y divide-line border-l-2 border-line pl-4 max-md:pl-3">
          {runs.map((run) => (
            <RunningRow key={run.workspace.id} run={run} />
          ))}
        </ul>
      )}
    </>
  );
}

function ProjectAgents({
  projects,
  workspaces,
  running,
}: ProjectAgentData & { running: RunningItem[] }) {
  if (!projects || !workspaces) return null;
  const groups = new Map<string, { project: Project; planner?: RunningItem; runs: RunningItem[] }>(
    projects.map((project) => [project.id, { project, runs: [] }]),
  );
  const registry = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  for (const run of running) {
    const workspace = registry.get(run.workspace.id);
    if (!workspace) continue;
    const group = groups.get(workspace.projectId);
    if (!group) continue;
    if (workspace.planner) group.planner = run;
    else group.runs.push(run);
  }
  return (
    <Panel aria-label="Project Agents">
      <PanelHeader title="Project Agents">
        <a href="#/project-agents" className="text-[13px] font-medium underline">
          All agents →
        </a>
      </PanelHeader>
      <ul className="divide-y divide-line">
        {[...groups.values()].map(({ project, planner, runs }) => (
          <li
            key={project.id}
            className="grid grid-cols-[minmax(0,1fr)_202px] items-center gap-x-3 max-md:grid-cols-[minmax(0,1fr)_136px] max-md:gap-x-2"
          >
            <div className="flex min-h-15 items-center gap-3 py-2 text-sm max-md:flex-col max-md:items-start max-md:justify-center max-md:gap-0.5">
              <a
                href={projectAgentHref(project.id)}
                className="flex min-w-0 max-w-full items-center gap-2 font-semibold underline [overflow-wrap:anywhere] md:flex-1"
              >
                <AgentSpore projectId={project.id} className="max-md:size-8" />
                <bdi>{project.name}</bdi>
              </a>
              {planner ? (
                <StatusLine
                  tone={runningTone(planner)}
                  className="max-w-full md:max-w-1/2"
                  title={planner.detail}
                >
                  {planner.detail
                    ? `Agent: ${planner.detail}`
                    : `Agent ${RUNNING_TEXT[planner.status].toLowerCase()}`}
                </StatusLine>
              ) : (
                <span className="text-xs text-muted">Agent idle</span>
              )}
            </div>
            {runs.length > 0 ? (
              <RunningWork name={project.name} runs={runs} />
            ) : (
              <span className="pl-3 text-[13px] text-muted max-md:pl-2 max-md:text-xs">
                No running work
              </span>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** A restart stopped this job part way. Retry runs its step again; Cancel ends it. */
function InterruptedJob({ job, onError }: { job: Job; onError: (text: string) => void }) {
  const api = useApi();
  const call = (action: "retry" | "cancel") =>
    api
      .send("POST", `jobs/${job.id}/${action}`)
      .catch((caught: unknown) => onError(message(caught)));
  return (
    <li className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2 text-sm">
        <span className="min-w-0 flex-1 truncate font-semibold">{job.kind}</span>
        <span className="text-muted">step {job.step}</span>
        {validTimestamp(job.updatedAt) && (
          <span className="text-xs whitespace-nowrap text-muted">
            {ago(job.updatedAt, Date.now())}
          </span>
        )}
        <Button size="sm" onClick={() => void call("retry")}>
          Retry
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void call("cancel")}>
          Cancel
        </Button>
      </div>
      {job.error && (
        <pre className="m-0 max-h-40 overflow-auto rounded-lg bg-raised p-2 text-xs whitespace-pre-wrap">
          {job.error}
        </pre>
      )}
    </li>
  );
}

/** Asks for permission only when the user clicks, never on load. */
function NotificationButton() {
  const phone = usePhone();
  const supported = typeof Notification !== "undefined";
  const [permission, setPermission] = useState(supported ? Notification.permission : "denied");
  if (phone || !supported) return null;
  if (permission === "granted") return <Chip tone="ok">Desktop notifications on</Chip>;
  if (permission === "denied") return <BlockedChip />;
  return (
    <Button size="sm" onClick={() => void Notification.requestPermission().then(setPermission)}>
      <Bell />
      Turn on desktop notifications
    </Button>
  );
}

/**
 * A desktop page with focus shows a toast for a new item, so the server sends no push while one has
 * focus. The server keeps a report for 60 seconds, so a closed tab stops counting itself.
 */
function reportFocus(api: ApiClient, page: string, focused: boolean): void {
  api.send("POST", "attention/push/focus", { page, focused }).catch(() => {});
}

/** How often a focused desktop page says so again, well inside the 60 seconds the server keeps it. */
const FOCUS_MS = 30_000;

function makeHomePage(
  store: InboxStore,
  DialogCard: AgentsWeb["DialogCard"],
  useProjectAgentData: UseProjectAgentData,
) {
  return function HomePage() {
    const inbox = useSyncExternalStore(store.subscribe, store.get);
    const projectAgents = useProjectAgentData();
    const [error, setError] = useState<string | undefined>();
    useEffect(() => {
      // The badge on the app's icon counts what Home holds, so opening Home clears it.
      navigator.clearAppBadge?.().catch(() => {});
    }, []);
    return (
      <Page>
        <PageHeader title="Home">
          <NotificationButton />
          <PhonePushButton />
        </PageHeader>
        {error && (
          <Notice tone="fail">
            <div className="flex items-start gap-2">
              <span className="flex-1">{error}</span>
              <Button size="sm" variant="ghost" onClick={() => setError(undefined)}>
                Dismiss
              </Button>
            </div>
          </Notice>
        )}
        {inbox === undefined && <p className="m-0 text-sm text-muted">Loading...</p>}
        {inbox && inbox.items.length === 0 && inbox.interrupted.length === 0 && (
          <EmptyState icon={CheckCheck} title="Nothing needs you">
            Questions, approvals, dialogs, failures, finished work, waiting PRs, due cards, and
            usage warnings show up here.
          </EmptyState>
        )}
        {inbox?.items.map((item) =>
          item.kind === "notice" ? (
            <NoticeCard key={itemKey(item)} item={item} />
          ) : (
            <ItemCard key={itemKey(item)} item={item} DialogCard={DialogCard} onError={setError} />
          ),
        )}
        {inbox && inbox.interrupted.length > 0 && (
          <Panel aria-label="Interrupted work">
            <PanelHeader title="Interrupted work" />
            <ul className="m-0 flex list-none flex-col gap-3 p-0">
              {inbox.interrupted.map((job) => (
                <InterruptedJob key={job.id} job={job} onError={setError} />
              ))}
            </ul>
          </Panel>
        )}
        {inbox && <ProjectAgents {...projectAgents} running={inbox.running} />}
      </Page>
    );
  };
}

export const attentionWeb: WebModule = {
  id: "attention",
  requires: ["agents", "workspaces"],
  core: true,
  setup(host) {
    const { DialogCard, addChatPanel, setUserWaits, shownChat } = host.use(AgentsWebKey);
    const { useProjectAgentData } = host.use(WorkspaceViewKey);
    const store = createInboxStore(host.api, (item) => notifyItem(item, shownChat));
    setUserWaits(() => {
      const inbox = useSyncExternalStore(store.subscribe, store.get);
      return useMemo(() => chatWaits(inbox), [inbox]);
    });
    addChatPanel("attention", ({ chatId }) => <ChatAsks store={store} chatId={chatId} />);
    host.provide(AttentionWebKey, {
      addNoticeView: (source, view) => noticeViews.set(source, view),
      addApprovalView: (kind, view) => {
        approvalViews.set(kind, view);
      },
      DeclineNote,
      setArtifactLink,
    });
    host.addPage({
      path: "/",
      title: "Home",
      rail: {
        order: 0,
        icon: House,
        useBadge: () => {
          const inbox = useSyncExternalStore(store.subscribe, store.get);
          return (inbox?.items.length ?? 0) + (inbox?.interrupted.length ?? 0);
        },
      },
      component: makeHomePage(store, DialogCard, useProjectAgentData),
    });
    if (window.matchMedia(DESKTOP_QUERY).matches) {
      const page = crypto.randomUUID();
      if (document.hasFocus()) reportFocus(host.api, page, true);
      window.addEventListener("focus", () => reportFocus(host.api, page, true));
      window.addEventListener("blur", () => reportFocus(host.api, page, false));
      setInterval(() => {
        if (document.hasFocus()) reportFocus(host.api, page, true);
      }, FOCUS_MS);
    }
  },
};
