import { SettingsPageKey } from "@pi-spore/mod-projects/web";
import {
  projectAgentHref,
  type WorkspaceMainProps,
  WorkspaceViewKey,
} from "@pi-spore/mod-workspaces/web";
import { useApi, type WebModule } from "@pi-spore/module-api";
import {
  type Agent,
  AgentList,
  CommandList,
  orderChats,
  parse,
  type Workspace,
} from "@pi-spore/shared";
import {
  Button,
  Chip,
  cn,
  EmptyState,
  MenuItem,
  MenuLabel,
  Notice,
  openPane,
  PhoneHeader,
  Popover,
  Tooltip,
  useConfirm,
  useFollowBottom,
  usePhone,
} from "@pi-spore/ui";
import { ArrowDown, Check, MessageSquare } from "lucide-react";
import {
  type ComponentType,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import Type from "typebox";
import { ChatPicker } from "./chat-picker.js";
import { CHAT_WIDTHS, useChatWidth } from "./chat-width.js";
import { ChatBar, type ChatBarProps, isWorking, rowChats, TitleForm } from "./chats.js";
import { AbortButton, type ChatDraft, Composer, createChatDraft, DialogCard } from "./composer.js";
import { CurrentWork, PhoneProjectMenu } from "./current-work.js";
import { Helpers } from "./helpers.js";
import { MessageList, setFileLink } from "./messages.js";
import { ModelServersSection } from "./model-servers-section.js";
import { activity, emptyPage, reducePage } from "./page-state.js";
import { ChatMenu, PhoneChatPicker } from "./phone-row.js";
import { RoleModelsSection } from "./role-models-section.js";
import { parseWorkspaceWorking, reduceAgentList, workspaceStatuses } from "./status.js";
import {
  type AgentsWeb,
  AgentsWebKey,
  type UseReplyFooter,
  type UserWait,
  type UseUserWaits,
} from "./web-contract.js";
import { WorkingIndicator } from "./working-indicator.js";

export { waitShows } from "./status.js";
export * from "./web-contract.js";

const AgentBody = Type.Object({ agent: Type.Object({ id: Type.String() }) });

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const STATUS_TONE = {
  busy: "run",
  starting: "run",
  waiting: "warn",
  idle: "neutral",
  stopped: "neutral",
  failed: "fail",
} as const;

function ContextMeter({
  percent,
  tokens,
  window,
}: {
  percent: number | null;
  tokens: number | null;
  window: number;
}) {
  const title =
    tokens === null
      ? "Unknown until the next reply"
      : `${tokens.toLocaleString()} of ${window.toLocaleString()} tokens`;
  const phone = usePhone();
  if (phone) {
    if (percent === null) return null;
    return (
      <Popover.Root>
        <Popover.Trigger asChild>
          <Button variant="ghost" size="icon" className="font-mono text-xs">
            <span className="sr-only">context </span>
            {Math.round(percent)}%
          </Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            sideOffset={6}
            collisionPadding={8}
            className="z-50 rounded-md border border-line bg-raised px-2 py-1 text-xs text-fg"
          >
            {title}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    );
  }
  return (
    <Tooltip label={title} side="bottom">
      <span
        // biome-ignore lint/a11y/noNoninteractiveTabindex: focusable so keyboard users get the tooltip
        tabIndex={0}
        className="flex shrink-0 items-center gap-2 font-mono text-xs text-muted"
      >
        <span className="relative hidden h-1.5 w-16 overflow-hidden rounded-full bg-raised md:@lg:block">
          <span
            className="absolute inset-y-0 left-0 bg-accent"
            style={{ width: `${Math.min(100, percent ?? 0)}%` }}
          />
        </span>
        <span>
          <span className="sr-only md:@md:not-sr-only">context </span>
          {percent === null ? "-" : `${Math.round(percent)}%`}
        </span>
      </span>
    </Tooltip>
  );
}

/** What the agent does now. A helper run or a pipeline keeps an idle chat "working". */
function StateChip({ agent }: { agent: Agent }) {
  if (agent.status === "idle" && agent.helpersRunning) {
    return <Chip tone="run">working (helper running)</Chip>;
  }
  if ((agent.status === "idle" || agent.status === "stopped") && agent.workingFor) {
    return <Chip tone="run">working ({agent.workingFor})</Chip>;
  }
  return <Chip tone={STATUS_TONE[agent.status]}>{agent.status}</Chip>;
}

/**
 * The middle pane of the workspace view: the workspace's chats and the selected one. Without a chat in
 * the route it shows the active worker chat, which the first visit creates.
 */
function ChatPane({
  drafts,
  workspace,
  chatId,
  projectAgent,
  phoneDestinations,
  phoneTools,
}: WorkspaceMainProps & { drafts: Map<string, ChatDraft> }) {
  const api = useApi();
  const workspaceId = workspace.id;
  const href = workspace.planner
    ? projectAgentHref(workspace.projectId)
    : `#/workspaces/${workspaceId}`;
  const currentLoad = useRef<(() => Promise<void>) | undefined>(undefined);
  const pending = useRef<unknown[] | undefined>(undefined);
  const [chats, setChats] = useState<Agent[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const { confirm, dialog } = useConfirm();

  const archived = workspace.state === "archived";

  const update = useCallback(
    (current: Agent[], event: unknown) =>
      orderChats(
        reduceAgentList(current, event).filter((agent) => agent.workspaceId === workspaceId),
      ),
    [workspaceId],
  );

  const load = useCallback(async (): Promise<void> => {
    if (currentLoad.current !== load) return;
    // Replay events that overtake this read, including a reconnect's replacement snapshot.
    const events: unknown[] = [];
    pending.current = events;
    try {
      if (!archived) await api.send("POST", "agents", { workspaceId });
      if (pending.current !== events) return;
      const body = await api.get(`agents?workspaceId=${encodeURIComponent(workspaceId)}`);
      if (pending.current !== events) return;
      const { agents } = parse(AgentList, body, "chat list");
      setChats(events.reduce<Agent[]>(update, agents));
    } catch (caught) {
      if (pending.current === events) setError(message(caught));
    } finally {
      if (pending.current === events) pending.current = undefined;
    }
  }, [api, workspaceId, archived, update]);

  useEffect(() => {
    currentLoad.current = load;
    void load();
    window.addEventListener("focus", load);
    const unsubscribe = archived
      ? undefined
      : api.subscribe("agents:live", (event) => {
          pending.current?.push(event);
          setChats((current) => current && update(current, event));
        });
    return () => {
      currentLoad.current = undefined;
      pending.current = undefined;
      unsubscribe?.();
      window.removeEventListener("focus", load);
    };
  }, [api, archived, load, update]);

  const current = chats?.find((chat) => chat.kind === "worker" && chat.active);
  const selected =
    chats?.find((chat) => chat.id === chatId) ?? current ?? (archived ? chats?.[0] : undefined);
  const plannerBusy = workspace.planner && current !== undefined && isWorking(current);

  const startChat = (kind: "worker" | "side", fork: boolean) => {
    api
      .send("POST", "agents/chats", { workspaceId, kind, ...(fork ? { fork } : {}) })
      .then((body) => {
        const { agent } = parse(AgentBody, body, "chat");
        if (currentLoad.current !== load) return;
        window.location.hash = `${href}/chats/${agent.id}`;
        return load();
      })
      .catch((caught: unknown) => setError(message(caught)));
  };

  const closeChat = async (chat: Agent) => {
    const name = chat.title ?? "New chat";
    const yes = await confirm({
      title: "Close chat?",
      message: `Close "${name}"? It leaves the chat bar for good.`,
      confirmLabel: "Close chat",
      tone: "danger",
    });
    if (!yes || currentLoad.current !== load) return;
    api
      .send("POST", `agents/${chat.id}/close`)
      .then(() => {
        drafts.delete(chat.id);
        // The page's next load starts a fresh worker chat if the active one was closed.
        if (currentLoad.current !== load) return;
        if (chat.id === selected?.id) window.location.hash = href;
        return load();
      })
      .catch((caught: unknown) => setError(message(caught)));
  };

  if (!selected) {
    return (
      <>
        <PhoneHeader
          actions={
            projectAgent ? (
              <ChatMenu>
                <MenuItem href={projectAgent.memoryHref(chatId)}>Memory</MenuItem>
              </ChatMenu>
            ) : (
              phoneTools && <ChatMenu trigger={phoneTools.trigger}>{phoneTools.items}</ChatMenu>
            )
          }
          title={
            projectAgent ? (
              <a href="#/project-agents" className="block truncate py-3">
                {projectAgent.name}
              </a>
            ) : (
              <button
                type="button"
                aria-label="Workspaces"
                className="block min-h-11 w-full truncate text-left"
                onClick={() => openPane("list")}
              >
                {workspace.name}
              </button>
            )
          }
        />
        {archived && chats && !error && (
          <div className="p-4">
            <Notice tone="warn">This workspace is archived and has no chats.</Notice>
          </div>
        )}
        {projectAgent?.header && (
          <header className="flex min-h-13 flex-wrap items-center gap-2 border-b border-line bg-panel px-4">
            {projectAgent.header}
          </header>
        )}
        {error && (
          <div className="p-4">
            <Notice tone="fail">{error}</Notice>
          </div>
        )}
      </>
    );
  }
  return (
    <>
      {dialog}
      <ChatView
        key={selected.id}
        workspace={workspace}
        agentId={selected.id}
        drafts={drafts}
        phoneDestinations={phoneDestinations}
        phoneTools={phoneTools}
        projectAgent={projectAgent}
        bar={{
          href,
          chats: chats ?? [],
          selected,
          canStart: workspace.state === "active" && !plannerBusy,
          planner: workspace.planner,
          onNew: startChat,
          onClose: (chat) => void closeChat(chat),
          onRename: async (title) => {
            try {
              await api.send("POST", `agents/${selected.id}/title`, { title });
              await load();
            } catch (caught) {
              setError(message(caught));
              throw caught;
            }
          },
        }}
        outerError={error}
        onDismissOuterError={() => setError(undefined)}
        onChatChanged={() => void load()}
      />
    </>
  );
}

/** Panels other modules added to the chat page, shown at the end of the chat. */
const chatPanels = new Map<string, ComponentType<{ chatId: string }>>();

/** The chat the chat pane shows now, so attention can leave it alone. */
let shownChat: string | undefined;

/** One chat: its messages, dialogs, and composer. An older worker chat has a read-only strip in place of the composer. */
function ChatView({
  workspace,
  projectAgent,
  phoneDestinations,
  phoneTools,
  agentId,
  drafts,
  bar,
  outerError,
  onDismissOuterError,
  onChatChanged,
}: {
  workspace: Workspace;
  projectAgent: WorkspaceMainProps["projectAgent"];
  phoneDestinations: WorkspaceMainProps["phoneDestinations"];
  phoneTools: WorkspaceMainProps["phoneTools"];
  agentId: string;
  drafts: Map<string, ChatDraft>;
  /** The chat bar. A phone merges it with the header into one row. */
  bar: ChatBarProps;
  /** An error from the chat list, such as a refused "New chat". */
  outerError: string | undefined;
  onDismissOuterError: () => void;
  /** The chat's title or active flag changed, so the list is out of date. */
  onChatChanged: () => void;
}) {
  const api = useApi();
  const phone = usePhone();
  const [state, dispatch] = useReducer(reducePage, undefined, emptyPage);
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [draft] = useState(() => drafts.get(agentId) ?? createChatDraft(agentId));
  useLayoutEffect(() => {
    drafts.set(agentId, draft);
  }, [drafts, agentId, draft]);
  const follow = useFollowBottom(phone, state, state.agent && draft.reading);
  const controls = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = follow.ref.current;
    const strip = controls.current;
    if (!box || !strip) return;
    const reserve = () => box.style.setProperty("--chat-clearance", `${strip.offsetHeight}px`);
    reserve();
    const observer = new ResizeObserver(reserve);
    observer.observe(strip, { box: "border-box" });
    return () => observer.disconnect();
  }, [follow.ref]);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (follow.hidden && focused instanceof HTMLElement && controls.current?.contains(focused)) {
      focused.blur();
    }
  }, [follow.hidden]);
  const { width, chooseWidth } = useChatWidth();
  // Measure against the chat pane, not the narrower viewport of a non-overlay scrollbar.
  const column =
    "mx-auto w-[calc(100cqw-2rem)] [overflow-wrap:anywhere] max-md:w-[calc(100cqw-1.5rem)]";
  const columnStyle = { maxWidth: width.limit };
  const changed = useRef(onChatChanged);
  changed.current = onChatChanged;
  const footer = useReplyFooter(agentId);

  // Only one chat is on screen at a time. Clear the id only when no other view has taken it.
  useEffect(() => {
    shownChat = agentId;
    return () => {
      if (shownChat === agentId) shownChat = undefined;
    };
  }, [agentId]);

  useEffect(() => {
    return api.subscribe(`agent:${agentId}`, (event) => {
      dispatch(event);
      if ((event as { type?: string }).type === "agent") changed.current();
      // A reply that ends while the user watches this chat does not wait for them on Home.
      const pi = (event as { type?: string; event?: { type?: string; aborted?: boolean } }).event;
      if (
        pi?.type === "agent_settled" &&
        pi.aborted !== true &&
        document.visibilityState === "visible"
      ) {
        api
          .send("POST", `agents/${agentId}/seen`)
          .catch((caught: unknown) => console.error(`pi-spore: mark seen: ${message(caught)}`));
      }
    });
  }, [api, agentId]);

  const call = useCallback(
    (method: "POST", path: string, body?: unknown) =>
      api.send(method, `agents/${agentId}/${path}`, body).catch((caught: unknown) => {
        setError(message(caught));
        throw caught;
      }),
    [api, agentId],
  );

  const loadCommands = useCallback(async () => {
    return parse(CommandList, await api.get(`agents/${agentId}/commands`), "commands").commands;
  }, [api, agentId]);

  const { agent, chat, children, dialogs, contextUsage } = state;
  const busy = chat.busy || agent?.status === "busy";
  // Runs only in an active workspace, and only as the active worker chat or a side chat.
  const older = agent?.kind === "worker" && !agent.active;
  const active = workspace.state === "active" && agent?.active === true;

  const canCompact = !busy && active;
  const canStop =
    agent !== undefined &&
    agent.status !== "stopped" &&
    !busy &&
    !children.some((run) => run.state === "running");
  const meter = contextUsage && (
    <ContextMeter
      percent={contextUsage.percent}
      tokens={contextUsage.tokens}
      window={contextUsage.contextWindow}
    />
  );
  const compact = () => void call("POST", "compact");
  const stop = () => void call("POST", "stop");
  const abort = () => void call("POST", "abort");
  const label = older ? undefined : activity(state);
  const hidden = active && !older && follow.hidden;
  const jump = follow.away || hidden;

  const form = renaming && (
    <TitleForm chat={bar.selected} onRename={bar.onRename} onDone={() => setRenaming(false)} />
  );
  const status = agent && (
    <span className="flex max-w-[30%] shrink-0 items-center gap-1 max-md:max-w-16">
      {bar.planner && <span className="sr-only">Chat</span>}
      <StateChip agent={agent} />
    </span>
  );
  const chatItems = (
    <>
      <MenuItem onSelect={compact} disabled={!canCompact}>
        Compact
      </MenuItem>
      <MenuItem onSelect={() => setRenaming(true)}>Rename</MenuItem>
      <MenuItem
        onSelect={stop}
        disabled={!canStop}
        title="Stop the agent process; the chat is kept. Not while a helper runs."
      >
        Stop agent
      </MenuItem>
      {phone && (
        <MenuItem onSelect={() => bar.onClose(bar.selected)} disabled={isWorking(bar.selected)}>
          Close this chat
        </MenuItem>
      )}
      <MenuLabel>Chat width</MenuLabel>
      {CHAT_WIDTHS.map((choice) => (
        <MenuItem key={choice.id} onSelect={() => chooseWidth(choice)}>
          {choice.label}
          {choice.limit && <span className="text-xs text-muted">{choice.limit} px</span>}
          {choice === width && (
            <>
              <Check aria-hidden="true" className="ml-auto size-4 text-accent-strong" />
              <span className="sr-only">current</span>
            </>
          )}
        </MenuItem>
      ))}
    </>
  );
  const actions = (
    <>
      {meter}
      {phone && projectAgent ? (
        <PhoneProjectMenu
          projectId={workspace.projectId}
          memoryHref={projectAgent.memoryHref(agentId)}
        >
          {chatItems}
        </PhoneProjectMenu>
      ) : (
        <ChatMenu trigger={phoneTools?.trigger}>
          {phoneTools?.items}
          {phoneTools && <MenuLabel>Chat</MenuLabel>}
          {chatItems}
        </ChatMenu>
      )}
    </>
  );

  return (
    <section aria-label="Chat" className="@container relative flex h-full min-h-0 flex-col">
      {phone ? (
        <PhoneHeader
          title={
            form || (
              <PhoneChatPicker
                bar={bar}
                name={projectAgent?.name ?? workspace.name}
                status={status}
                destinations={phoneDestinations}
              />
            )
          }
          actions={!renaming && actions}
        />
      ) : (
        <>
          <header
            className={cn(
              "flex min-h-11 shrink-0 items-center gap-2 border-b border-line px-4",
              bar.planner && "min-h-13 flex-wrap bg-panel",
            )}
          >
            {form || (
              <>
                {projectAgent ? (
                  projectAgent.header
                ) : (
                  <h1 title={workspace.name} className="m-0 min-w-0 truncate text-sm font-semibold">
                    {workspace.name}
                  </h1>
                )}
                {status}
                {!bar.planner && (
                  <div className="@container min-w-0 flex-1">
                    {workspace.line && (
                      <Chip mono title={workspace.line} className="hidden @min-[9rem]:inline-block">
                        {workspace.line}
                      </Chip>
                    )}
                  </div>
                )}
                {actions}
              </>
            )}
          </header>
          <ChatBar {...bar} />
        </>
      )}

      {!phone && projectAgent && <CurrentWork projectId={workspace.projectId} />}

      <div
        ref={follow.ref}
        {...follow.events}
        onClickCapture={(event) => {
          const { target } = event;
          if (!(target instanceof Element)) return;
          const details = target.closest("summary")?.parentElement;
          if (!(details instanceof HTMLDetailsElement)) return;
          // Toggle and measure together: streaming can render before the next frame.
          event.preventDefault();
          details.open = !details.open;
          follow.onDetailsToggle();
        }}
        className={cn(
          "relative min-h-0 overflow-y-auto scroll-pb-(--chat-clearance) [overflow-anchor:none] [scrollbar-gutter:stable_both-edges] [scrollbar-width:thin]",
          projectAgent ? "flex-[1_1_25%]" : "flex-1",
        )}
      >
        <div
          className={`${column} flex flex-col gap-3 pt-5 pb-[calc(1.25rem+var(--chat-clearance,0px))]`}
          style={columnStyle}
        >
          {agent?.kind === "side" && (
            <Notice>
              Side chat. It can read and search files but cannot change them, run commands, or start
              agents.
            </Notice>
          )}
          {workspace.state !== "active" && (
            <Notice tone="warn">
              {workspace.state === "parked"
                ? "This workspace is parked. Its chat is read-only until you resume it."
                : "This workspace is archived. Its chat is read-only."}
            </Notice>
          )}
          {agent?.status === "waiting" && (
            <Notice>
              Waiting for a free agent slot (at most 4 run at once, helper runs included).
            </Notice>
          )}
          {agent?.error && (
            <Notice tone="fail">
              <pre className="m-0 [overflow-wrap:anywhere] whitespace-pre-wrap">{agent.error}</pre>
            </Notice>
          )}
          {agent?.deliveryError && (
            <Notice tone="fail">
              <p className="m-0 mb-2">
                A message did not reach the agent. It stays queued and is sent again with the next
                message.
              </p>
              <pre className="m-0 [overflow-wrap:anywhere] whitespace-pre-wrap">
                {agent.deliveryError}
              </pre>
            </Notice>
          )}
          {[
            { text: error, dismiss: () => setError(undefined) },
            { text: outerError, dismiss: onDismissOuterError },
          ].map(
            ({ text, dismiss }) =>
              text && (
                <Notice key={text} tone="fail">
                  <div className="flex items-start gap-2">
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{text}</span>
                    <Button size="sm" variant="ghost" onClick={dismiss}>
                      Dismiss
                    </Button>
                  </div>
                </Notice>
              ),
          )}

          {active && chat.messages.length === 0 && !chat.streaming && !agent?.deliveryError && (
            <EmptyState icon={MessageSquare} title="No messages yet">
              The agent starts with your first message.
            </EmptyState>
          )}
          <MessageList
            agentId={agentId}
            workspaceId={workspace.id}
            projectName={projectAgent?.name}
            messages={chat.messages}
            running={chat.running}
            pending={chat.pending}
            queue={chat.queue}
            busy={busy}
            {...(chat.streaming ? { streaming: chat.streaming } : {})}
            {...(footer ? { footer } : {})}
          />
          <Helpers agentId={agentId} runs={children} />
          {state.notices.map((notice) => (
            <Notice key={notice.id} tone={notice.level === "error" ? "fail" : "info"}>
              {notice.message}
            </Notice>
          ))}
          {dialogs.map((dialog) => (
            <DialogCard
              key={dialog.id}
              dialog={dialog}
              onAnswer={(answer) => void call("POST", "dialog", { dialogId: dialog.id, ...answer })}
            />
          ))}
          {active &&
            !older &&
            [...chatPanels].map(([id, ChatPanel]) => <ChatPanel key={id} chatId={agentId} />)}
        </div>
      </div>

      <div
        ref={controls}
        className={`${column} pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-2 pb-[max(1rem,env(safe-area-inset-bottom))]`}
        style={columnStyle}
      >
        <div
          className={cn(
            "relative flex h-11 items-center gap-2",
            jump && "pr-13",
            hidden && "order-last",
          )}
        >
          {agent && <WorkingIndicator label={label} since={agent.statusSince} />}
          {hidden && busy && <AbortButton onAbort={abort} />}
          {jump && (
            <Button
              size="icon"
              aria-label="Jump to bottom"
              className="pointer-events-auto absolute right-0 bottom-0 rounded-full bg-panel shadow-md"
              onClick={follow.toBottom}
            >
              <ArrowDown />
            </Button>
          )}
        </div>
        {older ? (
          <div className="pointer-events-auto">
            <Notice tone="warn">
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  disabled={!bar.canStart}
                  onClick={() => void call("POST", "activate").then(onChatChanged)}
                >
                  Make active
                </Button>
                <span className="flex-1">
                  {bar.planner
                    ? "This older chat is read-only. Make it active to continue it. The current chat stops first."
                    : "This is an older orchestrator chat. It is read-only. Make it active to continue it; the current orchestrator chat stops first."}
                </span>
              </div>
            </Notice>
          </div>
        ) : (
          <Composer
            hidden={hidden}
            draft={draft}
            busy={busy}
            disabled={!active}
            loadCommands={loadCommands}
            controls={<ChatPicker state={state} agentId={agentId} active={active} />}
            imageInput={state.model?.input?.includes("image")}
            onSend={async (text, whileBusy, images) => {
              follow.toBottom();
              await call("POST", "prompt", {
                message: text,
                ...(images.length > 0 ? { images } : {}),
                ...(busy ? { whileBusy } : {}),
              });
            }}
            onAbort={abort}
          />
        )}
      </div>
    </section>
  );
}

const NO_WAITS: ReadonlyMap<string, UserWait> = new Map();
const NO_WORKING: ReadonlyMap<string, string> = new Map();

/** Tells which chats wait for the user. The attention module replaces it. */
let useUserWaits: UseUserWaits = () => NO_WAITS;

/** Gives the line under a run's last reply. The usage module replaces it. */
let useReplyFooter: UseReplyFooter = () => undefined;

/** Status lines follow the shared agent stream, including its snapshot on reconnect. */
function useAgentStatus(workspaces: readonly Workspace[]) {
  const api = useApi();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [working, setWorking] = useState<ReadonlyMap<string, string>>(NO_WORKING);
  useEffect(
    () =>
      api.subscribe("agents:live", (event) => {
        setAgents((current) => reduceAgentList(current, event));
      }),
    [api],
  );
  // Every `agents:working` event is the whole map, so a reconnecting tab only needs the last one.
  useEffect(
    () =>
      api.subscribe("agents:working", (event) => {
        setWorking(parseWorkspaceWorking(event));
      }),
    [api],
  );

  const waits = useUserWaits();
  return useMemo(() => {
    const statuses = workspaceStatuses(workspaces, agents, waits, working);
    const byWorkspace = Map.groupBy(agents, (agent) => agent.workspaceId);
    return new Map(
      [...statuses].map(([id, status]) => [
        id,
        { ...status, chats: rowChats(byWorkspace.get(id) ?? []) },
      ]),
    );
  }, [agents, workspaces, waits, working]);
}

export const agentsWeb: WebModule = {
  id: "agents",
  requires: ["workspaces", "projects"],
  core: true,
  setup(host) {
    const web: AgentsWeb = {
      ModelServersSection,
      addChatPanel: (id, panel) => {
        chatPanels.set(id, panel);
      },
      setUserWaits: (hook) => {
        useUserWaits = hook;
      },
      // Attention sets the hook after other modules' setup, so this reads it on each call.
      useUserWaits: () => useUserWaits(),
      setReplyFooter: (hook) => {
        useReplyFooter = hook;
      },
      shownChat: () => shownChat,
      setFileLink,
      DialogCard,
    };
    host.provide(AgentsWebKey, web);
    const view = host.use(WorkspaceViewKey);
    const drafts = new Map<string, ChatDraft>();
    view.setMain((props) => <ChatPane key={props.workspace.id} drafts={drafts} {...props} />);
    view.setStatus(useAgentStatus);
    const settings = host.use(SettingsPageKey);
    settings.addSection({ id: "model-servers", order: 5, component: ModelServersSection });
    settings.addSection({
      id: "role-models",
      order: 10,
      component: RoleModelsSection,
    });
  },
};
