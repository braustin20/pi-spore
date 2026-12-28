import { SettingsPageKey } from "@pi-spore/mod-projects/web";
import {
  projectAgentHref,
  type WorkspaceMainProps,
  WorkspaceViewKey,
} from "@pi-spore/mod-workspaces/web";
import { useApi, type WebModule } from "@pi-spore/module-api";
import { Agent, AgentList, CommandList, orderChats, parse, Workspace } from "@pi-spore/shared";
import {
  PhoneHeader as AppHeader,
  Button,
  Chip,
  closePane,
  cn,
  EmptyState,
  MenuItem,
  MenuLabel,
  Notice,
  openPane,
  Popover,
  Tooltip,
  useConfirm,
  useFollowBottom,
  usePane,
  usePhone,
} from "@pi-spore/ui";
import { ArrowDown, ArrowLeft, Check, Eye, MessageSquare, PanelRight } from "lucide-react";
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
import { ChatChecklist } from "./chat-checklist.js";
import { EarlierMessages, TurnRail } from "./chat-history.js";
import { ChatPicker } from "./chat-picker.js";
import { CHAT_WIDTHS, useChatWidth } from "./chat-width.js";
import { agentName, type ChatBarProps, group, isWorking, rowChats, TitleForm } from "./chats.js";
import { AbortButton, type ChatDraft, Composer, createChatDraft, DialogCard } from "./composer.js";
import { CurrentWork, PhoneProjectMenu, setProjectArtifacts } from "./current-work.js";
import { Helpers } from "./helpers.js";
import { MessageList, setArtifactLink, setFileLink } from "./messages.js";
import { ModelServersSection } from "./model-servers-section.js";
import { activity, emptyPage, reducePage } from "./page-state.js";
import { ChatMenu, ConversationPicker } from "./phone-row.js";
import { useReading } from "./reading.js";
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
  const phone = usePhone();
  const href = workspace.planner
    ? projectAgentHref(workspace.projectId)
    : `#/workspaces/${workspaceId}`;
  const currentLoad = useRef<(() => Promise<void>) | undefined>(undefined);
  const pending = useRef<unknown[] | undefined>(undefined);
  const [chats, setChats] = useState<Agent[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const { confirm, dialog } = useConfirm();

  const archived = workspace.state === "archived";
  const pane = usePane();
  const inspect = !projectAgent && pane?.startsWith("inspect:") ? pane.slice(8) : undefined;
  const [stage, setStage] = useState<Agent | null>();

  useEffect(() => {
    setStage(undefined);
    if (!inspect) return;
    // The stage may belong to an archived lane outside the source workspace and live list.
    let cancelled = false;
    api
      .get(`agents/${encodeURIComponent(inspect)}`)
      .then((body) => {
        const { agent } = parse(Type.Object({ agent: Agent }), body, "stage chat");
        if (!cancelled)
          setStage(agent.id === inspect && agent.kind === "stage" && agent.active ? agent : null);
      })
      .catch(() => {
        if (!cancelled) setStage(null);
      });
    return () => {
      cancelled = true;
    };
  }, [api, inspect]);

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

  const needsLoad = archived || chats === undefined;
  useEffect(() => {
    if (inspect) return;
    currentLoad.current = load;
    if (needsLoad) void load();
    window.addEventListener("focus", load);
    return () => {
      currentLoad.current = undefined;
      pending.current = undefined;
      window.removeEventListener("focus", load);
    };
  }, [inspect, load, needsLoad]);

  useEffect(() => {
    if (archived || inspect) return;
    return api.subscribe("agents:live", (event) => {
      pending.current?.push(event);
      setChats((current) => current && update(current, event));
    });
  }, [api, archived, inspect, update]);

  const current = chats?.find((chat) => chat.kind === "worker" && chat.active);
  const selected = inspect
    ? stage?.id === inspect
      ? stage
      : undefined
    : (chats?.find((chat) => chat.id === chatId) ?? current ?? (archived ? chats?.[0] : undefined));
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
      message: `Close "${name}"? It leaves the conversation list for good.`,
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

  if (!selected && inspect) return <MissingStage loading={stage === undefined} />;
  if (!selected) {
    return (
      <>
        {phone && (
          <AppHeader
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
        )}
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
    <div className="flex h-full min-h-0">
      {dialog}
      <ChatView
        key={inspect ? `inspect:${selected.id}` : selected.id}
        inspection={!!inspect}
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
      {!phone && projectAgent && (
        <CurrentWork
          workspace={workspace}
          name={projectAgent.name}
          memoryHref={projectAgent.memoryHref(selected.id)}
        />
      )}
    </div>
  );
}

function MissingStage({ loading = false }: { loading?: boolean }) {
  return (
    <EmptyState
      icon={Eye}
      title={loading ? "Loading stage chat…" : "Stage chat unavailable"}
      action={<Button onClick={closePane}>Return</Button>}
    />
  );
}

/** Panels other modules added to the chat page, shown at the end of the chat. */
const chatPanels = new Map<string, ComponentType<{ chatId: string }>>();

/** The chat the chat pane shows now, so attention can leave it alone. */
let shownChat: string | undefined;

// An inspected stage can belong to a different workspace, even one absent from the live list.
function useChatProject(workspace: Workspace, sourceId: string) {
  const api = useApi();
  const [source, setSource] = useState<Workspace>();
  useEffect(() => {
    if (workspace.id === sourceId) return;
    let current = true;
    api
      .get(`workspaces/${encodeURIComponent(sourceId)}`)
      .then((body) => {
        const result = parse(Type.Object({ workspace: Workspace }), body, "chat workspace");
        if (current) setSource(result.workspace);
      })
      .catch(() => {
        if (current) setSource(undefined);
      });
    return () => {
      current = false;
    };
  }, [api, workspace.id, sourceId]);
  if (sourceId === workspace.id) return workspace.projectId;
  return source?.id === sourceId ? source.projectId : undefined;
}

/** One chat: its messages, dialogs, and composer. An older worker chat has a read-only strip in place of the composer. */
function ChatView({
  inspection,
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
  inspection: boolean;
  workspace: Workspace;
  projectAgent: WorkspaceMainProps["projectAgent"];
  phoneDestinations: WorkspaceMainProps["phoneDestinations"];
  phoneTools: WorkspaceMainProps["phoneTools"];
  agentId: string;
  drafts: Map<string, ChatDraft>;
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
  const [subscription, setSubscription] = useState(0);
  const refresh = useCallback(() => setSubscription((id) => id + 1), []);
  const [dismissed, setDismissed] = useState<number>();
  const sourceProjectId = useChatProject(workspace, bar.selected.workspaceId);
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [draft] = useState(() =>
    inspection ? createChatDraft(agentId) : (drafts.get(agentId) ?? createChatDraft(agentId)),
  );
  useLayoutEffect(() => {
    if (!inspection) drafts.set(agentId, draft);
  }, [drafts, agentId, draft, inspection]);
  const follow = useFollowBottom(phone, state, state.agent && draft.reading);
  const reading = useReading(follow, state, draft);
  const controls = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = follow.ref.current;
    const strip = controls.current;
    if (!box || !strip) return;
    const reserve = () => {
      const height = `${strip.offsetHeight}px`;
      box.style.setProperty("--chat-clearance", height);
      box.parentElement?.style.setProperty("--chat-clearance", height);
    };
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
  const column = cn(
    "mx-auto w-[calc(100cqw-2rem)] [overflow-wrap:anywhere]",
    width.limit && "md:@xl:w-[min(100cqw-2rem,max(43.5rem,100cqw-7.25rem))]",
  );
  const { history } = state;
  const rail = !phone && history && history.turnCount > 0;
  const columnStyle = {
    maxWidth: rail
      ? `min(${width.limit ? `${width.limit}px` : "100%"}, 100cqw - 4.5rem)`
      : width.limit,
  };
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: a stale cursor needs a fresh subscription snapshot
  useEffect(() => {
    let sequence = -1;
    let revision: string | undefined;
    return api.subscribe(`agent-recent:${agentId}`, (raw) => {
      const event = raw as {
        type: string;
        sequence: number;
        history?: { revision: string };
        event?: { type?: string; aborted?: boolean };
      };
      if (event.type === "snapshot") {
        // A reconnect after a server restart starts a new revision and sequence.
        if (event.history?.revision === revision && event.sequence <= sequence) return;
        revision = event.history?.revision;
        dispatch({ ...event, resume: draft.resume });
      } else {
        if (sequence === -1 || event.sequence <= sequence) return;
        dispatch(event);
      }
      sequence = event.sequence;
      if (inspection) return;
      if (event.type === "agent") changed.current();
      // A reply that ends while the user watches this chat does not wait for them on Home.
      const pi = event.event;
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
  }, [api, agentId, inspection, draft, subscription]);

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
  if (inspection && agent && !agent.active) return <MissingStage />;
  const compacting = chat.compactingSince !== undefined;
  const busy = compacting || chat.busy || agent?.status === "busy";
  const older = agent?.kind === "worker" && !agent.active;
  const checklist =
    !workspace.planner && bar.selected.kind === "worker" && bar.selected.role === "orchestrator";
  const active = !inspection && workspace.state === "active" && agent?.active === true;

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
  const status = agent && <StateChip agent={agent} />;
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
      <MenuItem onSelect={() => bar.onClose(bar.selected)} disabled={isWorking(bar.selected)}>
        Close this chat
      </MenuItem>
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
      {!inspection && phoneTools && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Open workspace tools"
          onClick={() => openPane("work")}
        >
          <PanelRight />
        </Button>
      )}
      {inspection ? null : phone && projectAgent ? (
        <PhoneProjectMenu workspace={workspace} memoryHref={projectAgent.memoryHref(agentId)}>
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

  const picker = inspection ? (
    <span className="truncate font-semibold">{agentName(bar.selected)}</span>
  ) : (
    <ConversationPicker
      bar={bar}
      name={projectAgent?.name ?? workspace.name}
      status={status}
      branch={!projectAgent ? workspace.line : undefined}
      destinations={phone && phoneDestinations}
    />
  );
  const navigation = phone ? (
    picker
  ) : (
    <nav
      aria-label="Chat navigation"
      className="flex h-[54px] items-center gap-2.5 text-[13px] @max-md:gap-1.5"
    >
      {projectAgent ? (
        <>
          {projectAgent.header}
          <span aria-hidden="true" className="text-muted/60">
            /
          </span>
        </>
      ) : (
        phoneDestinations
      )}
      {!bar.planner && group(bar.selected) !== "worker" && (
        <>
          <a
            href={bar.href}
            title={workspace.name}
            className="truncate text-muted no-underline hover:text-fg"
          >
            {workspace.name}
          </a>
          <span aria-hidden="true" className="text-muted/60">
            /
          </span>
        </>
      )}
      {picker}
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {inspection || older || workspace.state !== "active" ? (
          <Chip>Read only</Chip>
        ) : agent && (agent.status === "failed" || agent.workingFor || agent.helpersRunning) ? (
          <span className="max-w-[20cqw] truncate">{status}</span>
        ) : null}
        {actions}
      </div>
    </nav>
  );
  return (
    <section aria-label="Chat" className="@container relative flex min-w-0 flex-1 flex-col">
      <AppHeader actions={phone && !renaming && actions} title={form || navigation} />
      {checklist && <ChatChecklist agentId={agentId} className={column} style={columnStyle} />}

      <div
        ref={follow.ref}
        {...follow.events}
        onScroll={reading.onScroll}
        onFocusCapture={(event) => {
          // Tab can scroll to the history button without a wheel or key event in the list.
          if (event.target.hasAttribute("data-earlier")) reading.onDetailsToggle();
        }}
        onClickCapture={(event) => {
          const { target } = event;
          if (!(target instanceof Element)) return;
          const details = target.closest("summary")?.parentElement;
          if (!(details instanceof HTMLDetailsElement)) return;
          // Toggle and measure together: streaming can render before the next frame.
          event.preventDefault();
          details.open = !details.open;
          reading.onDetailsToggle();
        }}
        className="relative min-h-0 flex-1 overflow-y-auto scroll-pb-(--chat-clearance) [overflow-anchor:none] [scrollbar-gutter:stable_both-edges] [scrollbar-width:thin]"
      >
        <div
          className={`${column} flex flex-col gap-3 pb-[calc(1.25rem+var(--chat-clearance,0px))] ${history?.before ? "pt-3" : "pt-4 md:pt-[18px]"}`}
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
          {history?.before && (
            <EarlierMessages
              key={`${history.revision}:${history.start}:${subscription}`}
              agentId={agentId}
              history={history}
              refresh={refresh}
              prepend={(page) => {
                reading.beforePrepend();
                dispatch({ type: "earlier", page });
              }}
            />
          )}
          <MessageList
            key={history?.revision}
            history={history}
            agentId={agentId}
            workspaceId={bar.selected.workspaceId}
            speaker={bar.selected}
            checklist={checklist}
            speakerProjectId={workspace.projectId}
            sourceProjectId={sourceProjectId}
            disclosures={draft.disclosures}
            messages={chat.messages}
            running={chat.running}
            pending={chat.pending}
            queue={chat.queue}
            busy={busy}
            {...(chat.streaming ? { streaming: chat.streaming } : {})}
            {...(footer ? { footer } : {})}
          />
          <Helpers agentId={agentId} runs={children} />
          {state.reset !== dismissed && (
            <Notice>
              Chat history changed. Showing recent messages instead of your previous position.{" "}
              <Button size="sm" variant="ghost" onClick={() => setDismissed(state.reset)}>
                Dismiss
              </Button>
            </Notice>
          )}
          {state.notices.map((notice) => (
            <Notice key={notice.id} tone={notice.level === "error" ? "fail" : "info"}>
              {notice.message}
            </Notice>
          ))}
          {!inspection &&
            dialogs.map((dialog) => (
              <DialogCard
                key={dialog.id}
                dialog={dialog}
                onAnswer={(answer) =>
                  void call("POST", "dialog", { dialogId: dialog.id, ...answer })
                }
              />
            ))}
          {active &&
            !older &&
            [...chatPanels].map(([id, ChatPanel]) => <ChatPanel key={id} chatId={agentId} />)}
        </div>
      </div>

      {rail && (
        <TurnRail
          key={history.revision}
          agentId={agentId}
          history={history}
          refresh={refresh}
          follow={follow}
        />
      )}
      <div
        ref={controls}
        className={`${column} pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-2 pb-[max(1.375rem,env(safe-area-inset-bottom))] max-md:w-[calc(100cqw-1.25rem)] max-md:pb-[max(0.625rem,env(safe-area-inset-bottom))]`}
        style={columnStyle}
      >
        <div
          className={cn(
            "relative flex items-center gap-2",
            label ? "h-11" : "h-0",
            jump && "pr-13",
            hidden && "order-last",
          )}
        >
          {agent && label && (
            <WorkingIndicator
              label={label}
              since={chat.compactingSince ?? agent.statusSince}
              compacting={compacting}
            />
          )}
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
        {inspection ? (
          <div className="pointer-events-auto flex min-h-11 items-center gap-2 rounded-xl bg-raised px-4 text-xs">
            <Eye aria-hidden="true" className="size-4 shrink-0 text-muted" />
            <span className="flex-1">
              Viewing {agentName(bar.selected).toLowerCase()} chat · Read only
            </span>
            <Button size="sm" variant="ghost" className="text-accent-strong" onClick={closePane}>
              Return <ArrowLeft />
            </Button>
          </div>
        ) : older ? (
          <div className="pointer-events-auto flex min-h-12 items-center gap-2 rounded-xl border border-line bg-panel/95 px-3 py-1 text-xs backdrop-blur-md">
            <Eye aria-hidden="true" className="size-4 shrink-0 text-muted" />
            <span className="flex-1">
              Older chat · Read only
              <span className="block text-muted">Making it active stops the current chat.</span>
            </span>
            <Button
              size="sm"
              variant="ghost"
              className="text-accent-strong"
              disabled={!bar.canStart}
              onClick={() => void call("POST", "activate").then(onChatChanged)}
            >
              Make active
            </Button>
          </div>
        ) : (
          <Composer
            hidden={hidden}
            recipient={agentName(bar.selected)}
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
      setArtifactLink,
      setProjectArtifacts,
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
