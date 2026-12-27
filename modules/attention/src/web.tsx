import { type AgentsWeb, AgentsWebKey } from "@pi-spore/mod-agents/web";
import { type WorkspaceView, WorkspaceViewKey } from "@pi-spore/mod-workspaces/web";
import { type ApiClient, useApi, type WebModule } from "@pi-spore/module-api";
import {
  type Approval,
  type HomeNotice,
  type Inbox,
  type InboxChat,
  type InboxItem,
  type InboxWorkspace,
  itemHref,
  itemKey,
  type Job,
  notification,
  parse,
  RunPrSubject,
  WorkspacePrSubject,
} from "@pi-spore/shared";
import {
  AgentSpore,
  Button,
  Chip,
  cn,
  Markdown,
  Notice,
  Panel,
  PanelHeader,
  showToast,
  Textarea,
  usePhone,
} from "@pi-spore/ui";
import { ArrowRight, Bell, ChevronRight, CircleAlert, CircleCheck, House } from "lucide-react";
import {
  type ComponentType,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ago, HomeWork, homeWork, validTimestamp } from "./home-work.js";
import { chatAsks, chatWaits, createInboxStore, type InboxStore } from "./inbox-store.js";
import { BlockedChip, PhonePushButton } from "./phone-push.js";
import { QuestionCard, setArtifactLink } from "./question-card.js";
import { ReviewEvidence } from "./review-evidence.js";
import { type ApprovalViewProps, AttentionWebKey } from "./web-contract.js";

export * from "./web-contract.js";

/** Views of approval kinds, added by the modules that own them. */
const approvalViews = new Map<string, ComponentType<ApprovalViewProps>>();
const noticeViews = new Map<string, ComponentType<{ item: HomeNotice }>>();

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export { ago };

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
  const [error, setError] = useState<string>();
  const send = (path: string, body: unknown) => {
    setBusy(true);
    setError(undefined);
    api.send("POST", path, body).catch((caught: unknown) => {
      if (approval.taskPr || approval.kind === "card-start") setError(message(caught));
      else onError(message(caught));
      setBusy(false);
    });
  };
  const View = approvalViews.get(approval.kind) ?? PlainApprovalView;
  const task = approval.taskPr;
  const manual = !task || task.state === "manual";
  const path = `attention/approvals/${approval.id}`;
  const proposal =
    task &&
    (approval.kind === "run-pr"
      ? parse(RunPrSubject, approval.subject, "run PR")
      : parse(WorkspacePrSubject, approval.subject, "workspace PR"));
  return (
    <>
      {task && proposal && (
        <section className="flex flex-col gap-2 text-sm [overflow-wrap:anywhere]">
          <Notice>
            {task.state === "pending"
              ? "Project Agent is inspecting this revision. Take over to decide yourself."
              : manual
                ? "Manual decision needed. The Project Agent cannot send this request."
                : `Project Agent chose ${task.decision}. Publication in progress. Do not resend.`}
          </Notice>
          {task.reason && <p>{task.reason}</p>}
          {!manual && (
            <>
              <strong>{proposal.title}</strong>
              <p>
                {"head" in proposal && <>{proposal.head} → </>}
                {proposal.base}
              </p>
              <p className="whitespace-pre-wrap">{proposal.body}</p>
              {proposal.evidence && <ReviewEvidence evidence={proposal.evidence} />}
            </>
          )}
          <a href={`#/workspaces/${approval.workspaceId}?pane=pr`}>Task history and revocation</a>
          <div className="flex flex-wrap gap-2">
            {task.state === "pending" && (
              <Button
                disabled={busy}
                onClick={() =>
                  send(`github-pr/proposals/${approval.id}/takeover`, { version: task.version })
                }
              >
                Take over
              </Button>
            )}
            {(task.state === "pending" || task.withdrawable) && (
              <Button
                disabled={busy}
                onClick={() =>
                  send(`github-pr/proposals/${approval.id}/withdraw`, { version: task.version })
                }
              >
                Withdraw for changed tips
              </Button>
            )}
          </div>
          {(task.state === "pending" || task.withdrawable) && (
            <p className="text-xs text-muted">
              Before push, withdraw only for a changed head or advanced base. This is not a decline.
              A new proposal needs fresh review and a new decision.
            </p>
          )}
        </section>
      )}
      {manual && (
        <View
          approval={approval}
          busy={busy}
          approve={(subject) => send(`${path}/approve`, subject === undefined ? {} : { subject })}
          decline={(note) => send(`${path}/decline`, note === undefined ? {} : { note })}
        />
      )}
      {error && <Notice tone="fail">{error}</Notice>}
    </>
  );
}

const TITLES: Record<Pending["kind"], string> = {
  question: "Question",
  approval: "Approval",
  dialog: "Waiting for an answer",
  failed: "Agent failed",
  notice: "Needs you",
};

function NoticeCard({ item }: { item: Extract<InboxItem, { kind: "notice" }> }) {
  const View = noticeViews.get(item.source);
  if (View) return <View item={item} />;
  return (
    <>
      {item.detail && <p className="text-sm text-muted">{item.detail}</p>}
      <div>
        <Button size="sm" asChild>
          <a href={itemHref(item)}>Open</a>
        </Button>
      </div>
    </>
  );
}

type Pending = Exclude<InboxItem, { kind: "finished" }>;

function headline(item: Pending) {
  switch (item.kind) {
    case "question":
      return item.question.question;
    case "approval":
      return item.approval.title;
    case "dialog":
      return item.dialog.title ?? item.dialog.message ?? item.workspace.name;
    case "failed":
      return item.workspace.name;
    case "notice":
      return item.title;
  }
}

function ItemCard({
  item,
  projectId,
  DialogCard,
}: {
  item: Pending;
  projectId: string | undefined;
  DialogCard: AgentsWeb["DialogCard"];
}) {
  const api = useApi();
  const [expanded, setExpanded] = useState<boolean>();
  const [error, onError] = useState<string>();
  const call = (path: string, body?: unknown) =>
    api.send("POST", path, body).catch((caught: unknown) => onError(message(caught)));
  const title = TITLES[item.kind];
  const project = item.kind === "notice" ? item.messaging?.project : item.workspace.projectName;
  return (
    <section
      aria-label={`${title}: ${item.kind === "notice" ? item.title : item.workspace.name}`}
      className="rounded-[14px] border bg-panel"
    >
      <button
        type="button"
        aria-expanded={!!expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-[100px] w-full cursor-pointer items-center gap-3 rounded-[14px] px-5 py-3 text-left hover:bg-raised max-md:min-h-[69px] max-md:gap-2 max-md:px-2.5 max-md:py-2 max-[22rem]:min-h-[60px] max-[22rem]:gap-1.5 max-[22rem]:px-1.5"
      >
        {projectId ? (
          <AgentSpore projectId={projectId} className="size-11 max-md:size-10 max-[22rem]:size-9" />
        ) : item.kind === "failed" ? (
          <CircleAlert className="size-6 shrink-0 text-fail" />
        ) : (
          <Bell className="size-6 shrink-0 text-muted" />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-1 max-[22rem]:gap-0.5">
          <span className="truncate text-xs text-muted max-[22rem]:text-[11px]">
            {project && <bdi className="md:hidden">{project} · </bdi>}
            <span
              className={
                item.kind === "failed"
                  ? "text-fail"
                  : item.kind === "approval"
                    ? "text-accent-strong"
                    : "text-warn"
              }
            >
              {title}
            </span>
          </span>
          <span className="line-clamp-2 font-medium [overflow-wrap:anywhere] max-[22rem]:text-[13px]">
            {headline(item)}
          </span>
          <span className="truncate text-[12.5px] text-muted max-md:hidden">
            {item.kind === "notice"
              ? ago(item.at, Date.now())
              : `${project} · ${item.workspace.name}`}
          </span>
        </span>
        <span className="flex items-center gap-2 rounded-lg border bg-raised px-2.5 py-1.5 text-xs max-md:hidden">
          {expanded ? "Close" : "Review"}{" "}
          <ArrowRight className={cn("size-3.5", expanded && "rotate-90")} />
        </span>
        <ChevronRight
          className={cn("size-4 shrink-0 text-muted md:hidden", expanded && "rotate-90")}
        />
      </button>
      {expanded !== undefined && (
        <div hidden={!expanded} className="border-t p-3 md:p-5">
          <div className="flex flex-col gap-3 [overflow-wrap:anywhere]">
            {item.kind === "notice" ? (
              <>
                <strong>{item.title}</strong>
                <NoticeCard item={item} />
              </>
            ) : (
              <Where workspace={item.workspace} chat={item.chat} at={item.at} />
            )}
            {item.kind === "question" && (
              <QuestionCard question={item.question} onError={onError} />
            )}
            {item.kind === "approval" && (
              <ApprovalCard
                key={item.approval.taskPr?.state}
                approval={item.approval}
                onError={onError}
              />
            )}
            {item.kind === "dialog" && (
              <DialogCard
                dialog={item.dialog}
                onAnswer={(answer) =>
                  void call(`agents/${item.agentId}/dialog`, {
                    dialogId: item.dialog.id,
                    ...answer,
                  })
                }
              />
            )}
            {item.kind === "failed" && (
              <pre className="m-0 max-h-40 overflow-auto rounded-lg bg-raised p-2 text-xs whitespace-pre-wrap">
                {item.error}
              </pre>
            )}
            {item.kind === "failed" && <a href={itemHref(item)}>Open chat</a>}
          </div>
        </div>
      )}
      {error && <Notice tone="fail">{error}</Notice>}
    </section>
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
              <ApprovalCard
                key={item.approval.taskPr?.state}
                approval={item.approval}
                onError={setError}
              />
            )}
          </div>
        </Panel>
      ))}
    </div>
  );
}

function pending(inbox: Inbox) {
  const items = inbox.items.filter((item) => item.kind !== "finished");
  return { items, count: items.length + inbox.interrupted.length };
}

function NeedsYou({
  inbox,
  work,
  DialogCard,
}: {
  inbox: Inbox;
  work: ReturnType<typeof homeWork>;
  DialogCard: AgentsWeb["DialogCard"];
}) {
  const { items, count } = pending(inbox);
  const projectOf = (item: Pending) =>
    item.kind === "notice"
      ? item.messaging?.projectId
      : (work.projects.get(item.workspace.id) ?? work.planners.get(item.chat.id));
  const projects = new Set(items.map(projectOf));
  const [error, setError] = useState<string>();
  if (!count) {
    const active = work.rows.length;
    return (
      <section className="max-md:flex max-md:items-center max-md:gap-3 max-md:rounded-[14px] max-md:border max-md:bg-panel/60 max-md:p-3.5">
        <CircleCheck className="size-[22px] text-ok md:float-left md:mt-2 md:mr-2.5" />
        <div>
          <h1 className="font-semibold md:text-[27px] md:tracking-tight">You’re caught up</h1>
          <p className="text-muted max-md:text-xs md:mt-2">
            No decisions waiting.
            {active > 0 && (
              <span className="max-md:hidden">
                {" "}
                {active} {active === 1 ? "workspace is" : "workspaces are"} still active.
              </span>
            )}
          </p>
        </div>
      </section>
    );
  }
  return (
    <section className="flex flex-col gap-2 md:gap-2.5">
      <h1 className="mb-1 flex items-center gap-2 font-semibold tracking-tight max-md:text-base max-[22rem]:text-[15px] md:text-[27px]">
        Needs you{" "}
        <span className="rounded-md bg-accent/30 px-1.5 text-xs font-normal leading-5 md:sr-only">
          {count}
        </span>
      </h1>
      <p className="-mt-2 mb-3 text-muted max-md:hidden">
        {count} {count === 1 ? "item" : "items"}
        {!inbox.interrupted.length &&
          !projects.has(undefined) &&
          ` across ${projects.size} ${projects.size === 1 ? "project" : "projects"}`}
      </p>
      {items.map((item) => (
        <ItemCard
          key={itemKey(item)}
          item={item}
          DialogCard={DialogCard}
          projectId={projectOf(item)}
        />
      ))}
      {inbox.interrupted.length > 0 && (
        <Panel aria-label="Interrupted work">
          <PanelHeader title="Interrupted work" />
          <ul className="flex flex-col gap-3 [overflow-wrap:anywhere]">
            {inbox.interrupted.map((job) => (
              <InterruptedJob key={job.id} job={job} onError={setError} />
            ))}
          </ul>
          {error && <Notice tone="fail">{error}</Notice>}
        </Panel>
      )}
    </section>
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
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="flex-1 font-semibold max-md:basis-full">{job.kind}</span>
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
  useNavigation: WorkspaceView["useNavigation"],
) {
  let scrollTop = 0;
  return function HomePage() {
    const inbox = useSyncExternalStore(store.subscribe, store.get);
    const groups = useNavigation();
    const work = homeWork(groups, inbox?.running);
    const scroller = useRef<HTMLDivElement>(null);
    const ready = !!groups && !!inbox;
    useLayoutEffect(() => {
      const box = scroller.current;
      if (!box || !ready) return;
      box.scrollTop = scrollTop;
      return () => {
        scrollTop = box.scrollTop;
      };
    }, [ready]);
    useEffect(() => {
      // The badge on the app's icon counts what Home holds, so opening Home clears it.
      navigator.clearAppBadge?.().catch(() => {});
    }, []);
    return (
      <div className="h-full overflow-y-auto" ref={scroller}>
        <div className="mx-auto flex max-w-[930px] flex-col gap-9 px-8 py-12 [overflow-wrap:anywhere] max-md:gap-6 max-md:px-[17px] max-md:py-5 max-[22rem]:gap-5 max-[22rem]:px-[13px] max-[22rem]:py-4">
          {inbox ? (
            <NeedsYou inbox={inbox} work={work} DialogCard={DialogCard} />
          ) : (
            <p className="text-muted">Loading…</p>
          )}
          <HomeWork groups={groups} rows={work.rows} items={inbox?.items} />
          <div className="order-last flex flex-wrap items-center gap-2 empty:hidden">
            <NotificationButton />
            <PhonePushButton />
          </div>
        </div>
      </div>
    );
  };
}

export const attentionWeb: WebModule = {
  id: "attention",
  requires: ["agents", "workspaces"],
  core: true,
  setup(host) {
    const { DialogCard, addChatPanel, setUserWaits, shownChat } = host.use(AgentsWebKey);
    const { useNavigation } = host.use(WorkspaceViewKey);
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
      ReviewEvidence,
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
          return inbox ? pending(inbox).count : 0;
        },
      },
      component: makeHomePage(store, DialogCard, useNavigation),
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
