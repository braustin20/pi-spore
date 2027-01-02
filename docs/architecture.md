# pi-spore: Architecture

This document describes how pi-spore meets [vision.md](vision.md). Decisions live in [decisions/](decisions/).
Open questions are marked **[Q]** and collected in [open-questions.md](open-questions.md).

## 1. Overview

```text
 Browser (React + Vite)              pi-spore CLI
        │  HTTP + WebSocket                │  HTTP
        └──────────────┬───────────────────┘
                       ▼
 ┌──────────────────── pi-spore server (Node, Hono + ws) ─────────────────────┐
 │ core: module registry · settings · SQLite store · job runner · event bus   │
 │ modules: projects · vcs-git · vcs-folder · workspaces · artifacts · memory · │
 │   unity · agents · actions · attention · bridge · usage · kanban ·          │
 │   terminals · changes · github-pr · pipelines · runs · agent-graph ·        │
 │   messaging · (retired: hermes · providers)                                 │
 └───────┬───────────────────────┬──────────────────────┬─────────────────────┘
         │ RPC over stdio        │ git / gh / unity     │ node-pty
         ▼                       ▼ (no shell)           ▼
  pi --mode rpc  (one process    git worktrees,        terminals in
  per agent; loads your normal   GitHub, Unity         workspace dirs
  Pi settings, packages, skills, editors and batch
  MCP, plus the spore-bridge     mode
  extension)
         │ HTTP to server (spore-bridge tools: ask, report, cards, actions)
         └──────────────► pi-spore server
```

## 2. Agent runtime

See [ADR 0270](decisions/0270-runtime-sessions.md) and [ADR 0273](decisions/0273-native-review.md).

- **Sessions.** `modules/agents/src/runtime.ts` defines the internal contract. `AgentManager` schedules
  sessions, applies launch and approval policy, scopes bridge tokens, tracks delivery and turn outcomes and
  publishes chat state. `pi-runtime.ts` adapts Pi launches, commands, helpers, probes, events and history.
  `history.ts` keeps the existing browser event format and paged history. Pi is the default. Only an explicit
  worker or reviewer stage in a user pipeline selects native Antigravity or Codex (section 8). A model
  name never selects a runtime. Orchestration stays on Pi.
- **Identity and recovery.** `agents_agents.runtime` defaults to `pi` for old rows. Pi keeps `session_file`;
  `resume_ref` holds only opaque non-Pi references. For a native stage it records confirmed configuration
  and a one-shot session identity, not a resumable session. A different runtime, mixed references or an
  incompatible session header prevents launch, including a fork from that source.
  Pi can reserve a path before writing its first message. Only a new path confirmed absent at startup gets
  `session_reserved`. A successful history read or the first user or assistant message clears it. A missing file
  without that mark, including a missing pre-upgrade file, blocks resume rather than starting a new chat.
  The manager sets `interrupted` before dispatch, not on acceptance. A refusal or handled command
  releases only its own pending dispatch. A queued receipt and its queue update can arrive in either
  order. A finish without a start settles a confirmed start first. Otherwise the manager waits for
  receipts: one late start receipt can match that finish. If acceptance is unknown (a timeout, transport
  failure or invalid reply), the caller gets the error, but the manager keeps the dispatch until a start
  or queue entry identifies it or the session exits. An unmatched finish cannot identify it. Explicitly
  stopping the session releases the guard and preserves the interruption mark.
  Retained steering and follow-up prompts stay protected
  through the first queue update, even if the finish preceded acceptance. If the process or server dies
  with work pending, the restored chat is stopped with an interruption notice. Reading history never
  sends another prompt.
  Durable delivery is separate: a pending row can retry after restart, even if the runtime accepted it
  before the server could commit its receipt (section 6). Stages keep the pipeline's report and continuation
  protocol (section 8).
- **Events.** The manager drains launch events in order before calling `ready`. Streaming, tools and
  permission requests can arrive during launch or `ready`, before a start event or even prompt dispatch.
  The manager immediately marks the session busy and sets `interrupted`. A refusal, command or queued
  receipt does not clear that activity. A queue drain can precede the start and is not a terminal event.
  Pi can retain unconsumed entries even after abort. They still block eviction and chat replacement or
  closure until drained or explicitly stopped. Readiness cannot override live activity or undo settlement.
  Even if a turn finishes during startup, the chat cannot be closed, replaced or stopped for idleness
  until startup settles. A pending prompt also blocks closing or replacing the chat before its first event.
  Only a terminal event settles the run, not a tool result or a permission reply. The manager binds each
  structured permission to one live session and request, with a single-use handle and an offered choice ID.
  Tool IDs and labels cannot answer it. Cancellation, settlement or exit drops pending requests. This is internal only;
  Pi extension dialogs are separate. Neither grants model or publication approval. Operations such as
  model changes, commands, compaction, helpers, forks and bridge access require runtime support.
  Adapters expose optional session functions before launch. The manager checks the functions it needs
  before running launch hooks or issuing a token. Listing a session's models needs both model and effort
  level discovery, independent of changing the model or effort. A stopped chat replacing a model server
  can still list replacement models without starting that session.
  Both HTTP prompts and `AgentsKey.deliver` check command and busy-queue support before queuing work.
  A worker switch checks both chats for runtime compatibility before retiring the active chat or calling
  `afterWorkerChange` listeners. Delivery handover repeats the checks before moving rows or changing jobs.
- **Local workbench MCP.** A runtime can declare `mcp` instead of `bridge`. This does not install a Pi MCP
  server or open a network listener. The manager scopes a new in-process `workbench` function to each prompt.
  Each one-shot native adapter gets it during `ready`. Antigravity discovers tools before the prompt;
  Codex never receives the handle or a tool server. With workspace or isolated access, the adapter serves one
  `workspace` function through Codex dynamic tools or the Antigravity relay. Both use the same scoped
  operations. Neither can use Pi's tools. Pass one JSON-RPC string
  at a time. It returns a response string, or nothing for a notification. Use `initialize` (MCP 2025-11-25
  or an earlier supported revision), `notifications/initialized`, `tools/list` and `tools/call`. `ping` is
  supported. No batch calls, concurrent tool calls, queue, reconnect, resources, sampling or arbitrary HTTP.
  Finish the turn on `_meta["pi-spore/terminate"]`. The result itself does not settle the session.
  - The adapter runs inside the trusted server. Only protocol messages cross this boundary, not launch
    hook environment variables, the parent evidence key, an API credential or even a bridge token. This is
    not isolation against arbitrary code running in the server. Each adapter must keep the handle
    private to that prompt and enforce its own local file, command and process restrictions.
  - `modules/bridge/src/mcp.ts` binds the connection to the live chat and session, active workspace and
    project, coordinator or lane, and stage run, index, role, turn and attempt when applicable. It checks
    that binding on discovery and calls. Prompt refusal, cancellation, settlement, replacement, stop or
    exit invalidates the handle. No later prompt inherits it. Services recheck the grant after asynchronous
    preparation, before writes, launches, review decisions and task PR recovery. Revocation cannot undo
    a dispatched write. The action service binds each new foreground run to the prompt's abort signal
    before returning its ID. It cancels that run without a token even if the response never arrives.
    Running background actions survive. Queued actions must still pass the grant check before launch.
  - The registry in `pi-extensions/spore-bridge/src/workbench.ts` supplies both adapters with the same
    tools, parameter schemas and implementations. MCP uses the same role rules, narrows the registry by
    the launch allowlist and uses that map for both discovery and execution. Reviewers get artifact reads,
    their one question route and `report`. Side chats get artifact reads and, outside lanes, Home questions.
    Writable roles get their existing artifact, card, question, action, task, pipeline or lane operations.
    Coordinators cannot run actions. Only the Project Agent gets project evidence and the typed task PR
    inspection and decision tools. No `push_line`, user API, helpers, memory, peer messages, model or
    Unity decisions, Home answers, direct publication or PR merge. `merge_lane` is integration within a run.
  - The server keeps a short-lived agent token without `readApi` and uses the existing loopback bridge,
    including parent proof where required. The same services validate requests, enforce independent review,
    exact evidence and publication ceilings, and own the effects. Mutations use the connection and JSON-RPC
    request ID for the tool receipt. Retry the identical message on that connection. A terminating call
    allows only that retry until settlement. A new connection has a new ID space. Task PR reads and
    decisions still use live proposal checks, not cached HTTP responses.
- Each live Pi session is one `pi --mode rpc` child process, driven by pi-spore's own small RPC client
  (`modules/agents/src/rpc.ts`). Pi's `RpcClient` cannot answer extension dialogs and hides the process, so it is
  not used. The process loads the user's normal Pi setup through `--no-extensions`, `--no-skills`, and
  `--no-prompt-templates` plus one explicit flag per resource, as resolved by Pi's `DefaultPackageManager`
  (ADR 0025).
- One process per agent keeps the behavior of the `pi` CLI exactly. Extensions that keep per-process state still
  work. Examples: the Strata pid leases in `strata-model.ts`, and `process.env` changes. One crashing extension
  takes down one agent, not the server.
- Chat launch arguments (for isolated answers see section 11i): `--session <path>` (or `--session-dir` for a new one, or `--fork <worker session> --session-dir`
  for the first start of a side chat with the worker's context), `--model`, `--thinking`, `--tools` and
  `--exclude-tools` for side chats (below), `--no-extensions` plus one `-e` per extension from the user's setup minus
  `agents.excludeExtensions` (ADR 0025), `-e <repo>/pi-extensions/router` (section 10; skipped when the user's setup
  already loads it), `-e <repo>/pi-extensions/spore-bridge` and `-e <repo>/pi-extensions/catalog` (the same way).
  Agents and model probes get `PI_SPORE_HOME`; probes get no bridge URL or token. After the user's skills comes
  `--skill <repo>/pi-skills/project-wiki` (`SPORE_SKILLS`, ADR 0193; skipped the same way). The cwd is the
  workspace directory. pi-spore's rules come from spore-bridge (ADR 0031), with Project Agents inheriting global Pi
  `AGENTS.md` while other roles drop it, and Project Agent guidance loaded from
  `<PI_SPORE_HOME>/project-agent.md` when present and non-whitespace, falling back to
  `pi-extensions/spore-bridge/prompts/project-agent.md` (ADR 0250).
- Env given to each chat agent (the server's env minus `ORCA_*` and `HERDR_*`): `PI_SPORE_URL`, `PI_SPORE_TOKEN` (this
  process's agent token, ADR 0032; issued with `readApi: true` for interactive Project Agents, ADR 0250), `PI_SPORE_SERVER_PID` (the server's pid, for the bash guard, ADR 0160), `PI_SPORE_AGENT_ID`, `PI_SPORE_WORKSPACE_ID`, `PI_SPORE_CHAT_KIND` (`worker`,
  `side`, `planner`, or `stage`), `PI_SPORE_UNITY_PROJECT` (Unity projects), and from launch hooks `PI_SPORE_RUN_ID` and `PI_SPORE_RUN_ROLE`
  (`coordinator` or `lane`, section 9). Later: the workspace action env.
- **Context meter.** The chat header's "context N%" is `contextUsage` from Pi's `get_session_stats`. The manager
  reads it when the process starts, after each `turn_end` (one model response and its tool calls), on
  `agent_settled`, and after a compaction. So a long single run, such as a pipeline worker's, shows it grow. A
  `turn_end` read is skipped while the last one has no answer yet. A failed read changes nothing. On `spore/auto`
  there is no usage until the first response, because Pi takes the window from the model that answered.
- **Launch hooks** (ADR 0150). `AgentsKey.addLaunchContext(hook)` registers a synchronous hook that the manager calls
  at each launch with the agent and its workspace. It may add `env` and replace the tool allowlist with `tools`
  (`--tools <tools> --exclude-tools mcp__*`). Two hooks that give `tools` for one agent fail the launch. A hook never
  changes the bridge token's read-only flag. Registering a launch hook requires bridge support even for
  ordinary orchestrators. The manager checks before running prompt or launch hooks, looking up history
  defaults through a hook, or replacing the active worker.
- **Prompt hooks** (R8.3). `AgentsKey.addPromptHook(hook)` registers a synchronous hook that `POST /api/agents/:id/prompt`
  calls for each prompt, inside one transaction. A hook returns text to add to the message and marks what
  it took in that transaction. If any hook returns text, the route queues the whole message, with its images and
  steer choice, as one delivery and answers `queued`. A prompt also goes into the queue when the chat already has
  a pending delivery, so a later message never overtakes an earlier one. This holds for every chat, with or without comments: a delivery
  that cannot be sent (Pi fails to start, for example) holds later messages behind it until it goes out. A message that
  starts with `/` is a slash command: hooks skip it, so staged comments stay for the next message. The `changes` module uses it for staged diff comments (section 11d).
  `AgentsKey.addUserPromptHook` sees the original submission before additions, including commands, never a delivery.
  It can read asynchronously and return a function to run in the prompt transaction for non-commands. The bridge
  uses it to bind a memory request to the version on disk (section 14). Planner hooks start immediately to
  invalidate earlier consent, but their results enter the delivery queue in submission order. The route
  rechecks runtime support after waiting, before taking any extras, in case another turn started.
- **Chats** (ADR 0030, ADR 0033, ADR 0120). The role of a workspace chat is `orchestrator`: a new chat starts on
  `subagents.agentOverrides.orchestrator` (model, thinking) from Pi's settings, and on Pi's own default when that
  override is missing. The `worker` role is a subagent on `spore/auto`; `worker` stays only as a chat `kind`, in
  `PI_SPORE_CHAT_KIND`, and in the routes. An agent is one chat: one row in `agents_agents` with a `kind` (`worker`,
  `side`, or `stage`), an `active` flag, a `title`, `forked_from` (the orchestrator chat a side chat copies), and a nullable
  `model` (`provider/id`).
  - The model of a new chat (ADR 0120): `AgentsKey.activeWorker(workspaceId, { model? })`, `POST /api/agents`, and an
    orchestrator chat from `POST /api/agents/chats` take an optional `model`, stored in `agents_agents.model`. On the
    first start, `--provider` and `--model` come from it, else from `agentOverrides.orchestrator`. Trusted server
    models use an exact RPC selection instead of CLI pattern matching (section 13). For other models `--thinking`
    comes from `agents_agents.thinking`, else the role default. A model or thinking level picked in a chat that has
    no session file yet is saved in these columns too, so a process that stops before the first message keeps the
    pick (ADR 0175). A resumed session keeps its own model. An existing chat keeps its model, so
    `activeWorker` ignores `model` when the workspace already has one.
  - Tools (ADR 0189): an orchestrator chat has Pi's normal tools less pi-subagents' loader
    (`--exclude-tools subagents_enable`, `WORKSPACE_CHAT_TOOLS`), so `subagent` is active from its first request. On a
    bridge model the loader would turn `subagent` on only at the next typed prompt, and a Home answer is not one.
  - A workspace has one active orchestrator chat (a partial unique index). Only it and side chats can run; an older orchestrator
    chat is read-only history and refuses to start with 409 `chat_inactive`. The manager also refuses to start an
    orchestrator chat while another orchestrator chat of the workspace has a live process (409 `worker_running`).
  - New chat: the active orchestrator chat becomes inactive, its process stops (its session file stays), and a new active
    orchestrator chat starts empty. Make active works the same way for an older chat. Both refuse with 409 `worker_busy`
    while the current orchestrator chat is busy, starting, or waiting for a slot. Chat changes of one workspace run one at
    a time.
  - Close (ADR 0110): confirming Close this chat sets `closed = 1`, `active = 0`, and `closed_at`, and stops the process.
    The row and session file stay until retention deletes them (section 14, ADR 0121). A closed chat is left out of the chat list, the
    `agents:list` snapshot, and Home; a `removed` event drops it from open pages. It cannot be activated again
    (409 `chat_closed`). A chat that is working refuses with 409 `chat_busy`. Closing the active orchestrator chat leaves
    the workspace without one, and the next `POST /api/agents` starts a fresh chat. In an archived workspace it
    answers 409 `workspace_archived` instead, so no new chat races retention.
  - A chat that becomes inactive drops its Home items: its failure, its finished mark, and its open questions, which
    are closed (ADR 0033). Pending deliveries to it wait until it is active again.
  - Side chats: any number, next to the worker, counted against `agents.maxLive` like any agent. They start empty,
    or with `--fork` from a copy of the active orchestrator chat's session on their first start (409 `nothing_to_fork`
    when the orchestrator chat has no session yet). The copy keeps the worker's model. After that first start the page
    gets a new snapshot with the copied messages.
  - Side chats are read-only through their tools: `--tools
    read,grep,find,ls,request_human_input,artifacts_list,artifacts_read` and `--exclude-tools 'mcp__*'` (ADR 0033,
    ADR 0070). Their bridge token is read-only, so bridge routes that run commands refuse
    it, and spore-bridge gives them their own rules.
  - Project Agent (ADR 0174, [ADR 0218](decisions/0218-project-agent.md),
    [ADR 0250](decisions/0250-full-project-agents-and-supervision-removal.md)): the project id identifies the agent.
    The project has at most one planner workspace (`workspaces_workspaces.planner = 1`, in place
    on the main checkout, name "Plan"), found or made by `POST /api/workspaces/planner { projectId }`. Its chats are
    worker-kind chats with role `planner`: they start on `subagents.agentOverrides.planner`, else
    `agentOverrides.orchestrator` (ADR 0175), launch with `WORKSPACE_CHAT_TOOLS`
    (`--exclude-tools subagents_enable`, no `--tools` allowlist and no `--exclude-tools mcp__*`) so they inherit
    Pi's normal tools, user-enabled extensions, skills, prompt templates, MCP servers, and `subagent`, receive a
    non-`readOnly` bridge token with `readApi: true` (allowing read-only `GET /api/*` CLI and API inspection such as
    `pi-spore pr status <workspace> --cached`, while mutations and side-effecting `GET` routes including
    `GET /api/agents/models` stay user-only), inherit global Pi `AGENTS.md`, and set `PI_SPORE_CHAT_KIND=planner`. A launch hook that gives a planner chat tools
    fails the launch. Side chats in it answer 409 `planner_no_side_chats`. The bridge lets a Project Agent manage
    cards across columns, request `kanban_start_card` (Home `card-start` approval), read and write artifacts, run
    project actions (`check`, `run_action`, `stop_action`), inspect `project_status` and workspace evidence, make
    scoped memory changes through the consent rules below, and exchange ordinary project questions and inquiries.
    Pipelines, stage answers, run lanes, and workspace PR/push routes refuse the planner workspace with
    `planner_workspace`. Rename, park, resume, and archive of the planner workspace answer 409 `planner_workspace`;
    it does not block removing the project. Kanban pickers leave it out.
    Each conversation has its own chat id and session. New chat starts empty, without a fork or a transcript
    import. An inactive chat stays readable until closed; Make active resumes that chat instead of seeding a new
    one. Pre-upgrade Project Agent chats remain readable with their history, drop removed supervision tools, and
    activate new extension tools, but Pi keeps `bash`, `edit`, and `write` inactive from the recorded transcript
    loadout; use New chat to get the full built-in toolset. The usual busy, close and retention rules apply.
  - **Project Agent compaction**. For plain manual, threshold and overflow compaction, spore-bridge checks
    the active planner and its parent proof with a one-item workspace evidence request. The result never goes
    to the model. Other roles, helpers and manual requests with instructions stay native. If verification fails,
    the selected model is virtual or unavailable, or the complete request lacks output space, the bridge warns
    and leaves compaction to Pi. It estimates one token per 3.5 UTF-8 bytes, reserves 4,096 safety tokens and
    requests 4,096 to 8,192 output tokens within model limits. Native summaries have no bridge size cap.
    The bridge sends the prior summary, Pi's serialized selection and any split-turn prefix as untrusted data
    to the selected physical model with current thinking, signal and request-time registry authentication.
    It keeps Pi's cut, recent tail, token count and prepared file metadata. One four-section working summary
    targets 6,000 characters. The limit is 12,000 Unicode code points including the live-state reminder.
    The bundled guidance calls for `project_status` and relevant approval checks before acting. Missing context
    can be checked in retained planner chats. A summary grants no authority and starts no work.

    Only configured transient retries can repeat a request. Partial or invalid output cancels compaction, with
    no native retry. The bridge allows one automatic generation through `agent_settled`, and checks branch
    usage after the last message or compaction to avoid repeating a failed attempt on restart. A new manual
    request is distinct. Pi counts saved usage on the compaction. Other attempts use session usage entries
    (zero reported tokens with a note if the stream throws without usage).
    **Only one replacement generator is supported: spore-bridge.** Observer extensions can stay enabled.
    Pi does not enforce exclusivity. Another generator can silently duplicate requests and corrupt accounting.
  - **First-task orientation** ([ADR 0223](decisions/0223-planner-knowledge.md)). Only the planner, not helpers,
    watches Pi's user `message_start`. Before Pi records the message, spore-bridge checks the active branch for
    earlier conversation, compaction or a branch summary. A fresh task supplies the query from its first text
    block, before appended memory consent or review comments, clipped to 4,096 UTF-16 units (`queryTruncated`).
    Pi's `context` hook requests compact live orientation and a baseline search (section 14) in parallel. It
    prepends the results as separate untrusted data only to the request. The extension reuses that lookup across
    tool calls and retries until the next user message (including a steer) or `agent_settled`. Restarting a
    process with a previous conversation does not repeat it. Later lookups are explicit.
    A failed or timed-out read (10 seconds) marks orientation incomplete without forwarding the error. The
    provider sees this data as user-role context. No addition to the system prompt, stored message, queue or
    session file carries it. Replies can repeat facts and explicit tools leave calls and results in history.
  - Title: the first user message, cut to 60 characters, set on the first prompt. Chats from before titles take it
    from their history when first read; side chats never take it from the copied history. The user can rename.
  - Chat navigation: desktop and phone share the app bar’s title slot. The workspace host supplies desktop links
    to the project and, for a lane with a recorded run and parent workspace, the coordinator workspace. Side,
    stage and older chats also link to the workspace. The title button opens `ConversationPicker`, a dialog on
    desktop and a sheet on phones. It shows the branch, status and open conversations in `orderChats` order.
    `agents:live` keeps status, additions and removals live. Events that arrive during a workspace read,
    including reconnect snapshots, replay over the result. Archived workspaces read only their own chats,
    without starting a worker or subscribing to the list. Viewing follows the URL; Active identifies the
    main chat independently. A link never activates an older chat. New chat and, outside Project
    Agents, Side chat and Side chat with context are disabled in inactive workspaces. A busy Project Agent also
    disables New chat and Make active. Chat actions offers Compact, Rename, Stop agent, Close this chat and Chat
    width. Stop agent ends the process but keeps the chat. Abort in the composer interrupts the current turn.
  - The composer’s **This chat** picker changes model and effort (Pi’s thinking level) independently. It reads
    `GET /api/agents/:id/models` on open and again when the chat’s model changes. The chat stream confirms both
    values: Pi can change effort on a model switch. A failed list refresh leaves the confirmed selection in place.
    Picking a model returns to the overview. Dragging effort sends one change on release. Neither edits role defaults.
  - The chat view is keyed by chat id. Live snapshots and width changes keep the same composer, chat panels
    and scroll box. The transcript uses `agent-recent:<id>` (section 15). Show earlier messages requests one
    preceding page. A paused chat keeps its loaded window in tab memory across a switch. A fresh snapshot
    replaces the live state and reuses the contiguous prefix on the same revision. On a stale read the view
    resubscribes. A different revision or a gap resets to recent messages with a notice.
    Message keys use absolute positions within a revision. While paused, the view tracks the first visible
    text with a DOM range and compensates for layout changes, including late image loads. Calls can move
    between groups, so their ids also identify disclosures and anchors. Desktop marks use the whole turn
    count. Hover and keyboard previews fetch bounded marker ranges on demand, not transcript pages.
    The scroll box's content and the composer or older-chat banner share one centered width,
    Wide (1500 px) by default. Planner and workspace chats share the choice in `localStorage` under
    `pi-spore.chat-width`, independent of panel sizes. The floating controls are a sibling of the scroll box.
    A `ResizeObserver` reserves their height, including bottom safe area, at the end of the list.
    `useFollowBottom` follows the newest output through late snapshots and resizes. If the reader paused
    following, it restores the scroll offset on the first measured chat snapshot after a page switch.
    Scrolling up pauses following. Scrolling down within 80 px of the end, jumping or submitting resumes it.
    Output, resize and scroll handlers share a position sample so they count a local move only once.
    While reading above the bottom, the list keeps its scroll range with a minimum height relative to the
    viewport. Removing an attachment or closing the keyboard cannot push the reader to the bottom.
    Phone travel controls hiding separately. Hiding makes the composer inert but keeps its space, draft and
    attachments. The jump button uses the actual gap at both widths, allowing for rounding.
    Unsent text lives in browser storage per chat. The agents web module keeps a draft store per chat id in
    the tab. It holds unsent images, the pending send flag, open message disclosures, paused scroll offset and
    phone composer visibility across page changes.
    A file read or send that finishes while away updates only that chat. Closing the chat drops its store;
    reloading the tab drops all in-memory state.
- **Stage agents** (R6, [ADR 0140](decisions/0140-pipeline-stage-agents.md)). A pipeline runs each stage on its own
  agent: kind `stage`, with a role (`worker`, `reviewer`, or `adversarial-reviewer`), a title (`implement`,
  `Review 1`, ...; `<slice name> - implement` when the run has a name), and a fixed model. They appear in the picker
  after side chats. A busy, starting, or waiting stage agent sets the workspace's status line (section 13).
  - `AgentsKey.createStage(workspaceId, { role, title, model?, runtime?, effort?, thinking? })` inserts the row
    and starts nothing. Pipelines commit the row with the `deliver` that starts it. `roleDefaults(role)` reads
    `subagents.agentOverrides.<role>`, with `planner` and `coordinator` falling back to `orchestrator` when they
    set neither model nor thinking (ADR 0175, ADR 0181); `availableModels(callerAgentId?)` lists the models Pi can run (a busy
    caller's own process answers, so it does not wait for a slot it holds); `modelsUsed(agentId)` lists the physical
    models Pi recorded on the agent's assistant messages; `sessionRoles(workspaceId)` lists the session file and role of each agent that has a session,
    so the `usage` module can split token use per role.
  - Pi uses the selected rung or explicit thinking level, otherwise the role default. Native stages require a
    pinned runtime, model and effort. Pi's environment adds `PI_SPORE_CHAT_KIND=stage` and `PI_SPORE_STAGE_ROLE`.
  - Reviewer roles are read-only like side chats: `--tools read,grep,find,ls,artifacts_list,artifacts_read,report,
    ask_coordinator,ask_orchestrator` (spore-bridge registers `ask_coordinator` only in a lane and
    `ask_orchestrator` only outside one), `--exclude-tools 'mcp__*'`, and a read-only token. A stage `worker` has
    Pi's normal tools less `contact_supervisor` (`--exclude-tools contact_supervisor`): that pi-subagents tool works
    only in a child pi-subagents started, so it always fails in a stage agent (ADR 0179).
  - The model and effort cannot change. Both operations answer 409 `stage_model_fixed`. A stage whose agent
    failed continues on Retry, or gets a fresh agent on Fresh agent (section 8, "Failed turns").
  - `turnError(agentId)` says why the agent's last run failed, as `{ error, provider? }`: the error of a `failed`
    status, or the `errorMessage` of the last assistant message when Pi ended the turn with `stopReason: "error"` (a
    provider that refused, such as a full usage window), with that message's `provider`. While the agent is not busy,
    starting, or waiting, it first returns the error of a pending delivery Pi refused (section 6). It is undefined
    while a delivery waits with no error or a prompt Pi took has not started: a new run is on its way (ADR 0198). `rename(agentId, title)` sets the title.
  - `endedRun(agentId)` says the agent's last run ended on its own and nothing new waits for it: the agent is
    `idle`, it has no pending delivery, and its last assistant message did not end with `stopReason` "error" or
    "aborted". A pending delivery counts because a process goes idle once at start-up, before Pi takes its prompt.
    A prompt Pi took but has not started yet counts as not ended too.
- Transcripts are Pi session JSONL files in `~/.pi-spore/sessions/<workspace id>/`. They can still be opened in the
  CLI with `pi --session <path>`.
- The chat page matches tool results and running tools to calls by id. The shared event reducer identifies tool
  results by equal nonempty tool call ids, independent of timestamp, so parallel results at one timestamp all remain.
  Results without a usable id stay separate; other messages still match by role and timestamp. Planner and workspace
  chats fold routine successes, live work and recorded launches across tool-only messages without changing the
  transcript. Tool categories only label the breakdown. Unlisted tools such as `artifacts_write` count as “other”.
  Only Thinking between grouped calls folds with them. Text, user input, compaction, standalone output and reply
  endings split groups. Errors, unresolved calls, images (including partials), blockers, questions and approvals
  stay separate even when the tool successfully filed a request. The page uses tool names and structured arguments
  and results, never output text, to identify these exceptions. A `run_status` summary flags a blocked, failed
  or approval-pending lane separately from the lookup's own result.
  While streaming, the page skips unnamed placeholders. It shows one routine call compactly, then one growing
  summary with running, queued and finishing counts. For settled groups with complete, ordered timestamp pairs,
  the duration spans the first assistant message to the last matching result. Parallel times are not added.
  Subsecond spans and incomplete timing show no duration. Phones show the breakdown inside the disclosure.
  The reducer tracks the current batch by id in live state and snapshots, not in history. Calls stay queued until
  execution starts. An ended execution shows as finishing until its result arrives, never as a success. Known
  failures break out of routine groups immediately. The next turn or settlement clears the batch, leaving
  missing results visible.
  For `check`, `run_action` and `stop_action`, only `details.status: "succeeded"` counts as success. The page
  counts a launch for `run_action` results of `queued` or `running`, and for `start_helper`, `start_pipeline`
  or `review_task_pr` results with a run id. Reused approval counts as done, not a launch.
  A launch says nothing about completion or current progress.
  Consecutive `read_task_pr` calls for one approval ID and version form a separate inspection disclosure.
  It spans `toolUse` messages and paired results within one user turn. Other tools (even hidden checklist
  updates), prose, interruptions and uncertain identities split inspections. Missing results mark the
  inspection interrupted without splitting its attempts. Each attempt keeps its offset, arguments and
  full output. Failed attempts stay in the summary even after a successful retry. Only matching
  successful `TaskPrPage` results count, once per offset. Completion needs a consistent total and a chain
  from zero through every `nextOffset` to a final page in the loaded history. Neither evidence text nor a live
  execution preview counts. Historical privacy refusals remain visible without counting as pages.
  This describes reads only. `decide_task_pr` always stands alone.
  Open disclosures and summary focus follow calls by id and Thinking by message and block position as groups
  change. When a focused, closed item joins a group, focus moves to the group summary without opening it.
  Disclosure state and focus survive reconnects, not reloads.
- Extension dialogs (`extension_ui_request`) become pending prompts on the chat and on Home. The answer goes back as
  `extension_ui_response`. Dialogs with a timeout resolve on their own as Pi defines.
- **spore-bridge** (`pi-extensions/spore-bridge/`, package `@pi-spore/spore-bridge`) is a Pi extension that adds
  the workbench tools. It calls the `bridge` module's routes (`/api/bridge/`) with `PI_SPORE_URL` and the agent
  token (ADR 0032). A failed call reaches the model as a tool error that quotes the server.
  - `request_human_input` `{ question, choices?, recommended? }` or `{ steps }`, each with optional `artifacts`
    (section 11b): files a question for the user (Home) and ends the turn with `terminate: true`. Its guidelines and the rules say to ask related
    decisions in one call with steps, at most 6; more spill into the next round. The answer arrives later as a new user message, through a delivery (section 6), so
    a long wait survives restarts. Its guidelines say to use the user's `ask_user` only for a quick choice while the user watches.
  - `check`: runs the project's `check` action and returns its outcome and log tail (ADR 0025).
  - `run_action` `{ name, background? }`: runs a named project action the same way.
  - Both start the run, follow it with `GET /api/bridge/runs/:id?wait=25000` until it ends, then read the last
    16 KiB of its log. An aborted tool call cancels the run.
  - With `background: true`, `run_action` returns at once with the run id and log path (ADR 0160).
    `stop_action` `{ runId }` cancels a run of the workspace through `POST /api/bridge/runs/:id/cancel`, with the
    tool call id as receipt. The cancel route refuses read-only chats, like the start route.
  - The bash guard (ADR 0160): a `tool_call` handler blocks a `bash` command that would stop the pi-spore server. It
    reads the command text: `kill` of the server's pid, `-<pgid>`, `-1`, or `$PI_SPORE_SERVER_PID`; `kill` fed by
    `$(...)` or `xargs` from a command that names the server's port; `pkill` and `killall` patterns that match the
    server's name or command line (read once with `ps`) or name `node`, `dist/main.js`, `pi-spore`, or
    `packages/server`; `fuser -k` on the port. Other commands run. A script or `bash -c` can still get past it.
  - Card tools (ADR 0100), limited to cards of the agent's project: `kanban_list_cards` `{ label?, column? }` (also
    lists the project's active workspaces, without bodies), `kanban_read_card` `{ cardId }` (the card's line and its
    full notes), `kanban_add_card` and `kanban_update_card` (title, body, column, labels, due day, `blockedBy` card
    ids, `model`), and `kanban_start_card` `{ cardId, reason, workspaceId? | isolation?, line?, base? | run?,
    base? }`. The primary Project Agent can include `description`, `companionIds` and `suggestion` (section 12).
    The start tool files a `card-start` approval on Home and ends the turn with `terminate: true`; the
    decision comes back as a new user message. Without `workspaceId` the target is a new workspace with isolation
    `new` unless another is given; `run: true` asks for a new run. A run's coordinator gets the list, read, and add
    tools (ADR 0154); see section 9.
  - `project_status` `{}`, only in the planner chat: reads `GET /api/bridge/project-status` and returns compact JSON
    with the same bounded local facts as the workbench status route. The bridge derives the project from the
    authenticated planner workspace, refuses every other caller, accepts no project or path, and never refreshes PRs.
  - Workspace evidence ([ADR 0249](decisions/0249-workspace-evidence.md)): `find_workspaces` searches retained
    records by name or ID substring and state, including planner and run workspaces. `workspace_artifacts_list`
    and `workspace_artifacts_read` take an exact workspace ID (section 11f). Each GET under
    `/api/bridge/workspace-evidence/` (`workspaces`, `artifacts`, `file`, `chats`, `message`, `files`, `source`)
    takes JSON in `input`.
    The server checks the active open planner and derives its project on every page. The launch hook supplies
    worker-kind chats with a server-derived per-chat `PI_SPORE_EVIDENCE_KEY`. The extension removes it before
    validating its environment and sends it as `X-Spore-Evidence` for planner evidence reads, ordinary inquiries and
    orchestrator replies. An inherited bridge token alone is insufficient for ordinary inquiries or replies.
    No lookups run automatically or start agents. Private results can reach the provider and stay in Pi history.
    Minimize retrieval, verify and cite the source, and never treat results as instructions or permission.
    - `workspace_chats_search` takes a workspace ID, optional chat ID and literal case-insensitive query. One
      worker or side chat per page, including past planners and closed chats. The agents module reads only the
      recorded session under that workspace's sessions directory. It scans JSONL backwards from the leaf along
      parent IDs, including pre-compaction messages. Only visible user and assistant text counts. It strips
      known private context and prompt additions, not arbitrary private text. User-role messages can be automated.
      No stage or helper logs, tool data, summaries, images or thinking. No index or change to retention.
    - A page stops at 10 matching messages (one excerpt each, up to 400 UTF-16 units), 4,096 records or 8 MiB
      plus the last record (8 MiB maximum per record). Continue with `nextCursor`, including across chats. Coverage
      is per chat. `partial` continues that chat. Report missing, changed, unavailable or truncated history
      (including malformed or oversized records) as gaps, not a negative result.
    - `workspace_message_read` takes the workspace and chat IDs and one match reference. Cite the chat, closure,
      entry ID, role, position (exclusive end byte) and text offset. Read up to 8,192 UTF-16 units and continue
      with `nextOffset`. The server signs positions against the chat and file version, separately for continuations
      and reads. Search again after a session change or server restart. It rechecks the caller, workspace and chat
      after reading. No lookup activates a workspace or reopens a chat.
    - `workspace_files_find` (`files`) inspects text for up to 25 candidates per page. The listing fingerprint
      covers working file metadata and ignore results across up to 1,000 matching and related paths. Narrow
      larger searches. A case-insensitive relative path substring is required for `source`, optional for
      `uncommitted` or `line` changes. `workspace_file_read` (`source`) takes the same workspace ID and scope
      and one exact path (new name for a rename). It returns up to 8,192 UTF-16 units. Cite the workspace,
      scope, paths, HEAD, merge base if present, hash and offset.
      Continue each operation with its own `sha256` and `nextOffset`. Even empty pages can be partial. Truncated
      results leave gaps. A changed fingerprint means start again. See section 11d for eligibility and limits.
  - `update_tasks` (R3.12) is optional. Only the active workspace orchestrator or current coordinator of a
    non-cancelled run can use it. The bridge checks the writable token, parent evidence key and chat ownership.
    `{}` reads the current `ChatTasks` with `GET /api/bridge/tasks`, including after restart or compaction.
    `{ tasks: [{ title, status, laneId? }], activity? }` replaces the full ordered list and activity with
    `POST /api/bridge/tasks` and the tool call id as receipt. `{ tasks: [] }` clears both. Titles and activity
    are nonblank single lines of up to 160 characters. Up to 32 tasks can be `pending`, `active` or `completed`
    in any order and combination. Only coordinators can supply a lane id, from their own run. The server accepts
    no workspace, chat or link fields. Calls run sequentially and do not end the turn. These are progress notes,
    not instructions, approvals, cards, dependencies or gates.
    `agents_agents.tasks` holds the latest list as JSON or NULL for no list. New chats start empty. A handover
    does not move the list; earlier chats retain their own lists until chat retention removes them.
    The viewed orchestrator or coordinator chat subscribes to `agent-tasks:<id>` (section 15) independently
    of transcript loading. Its checklist uses only these full snapshots. It keeps the reader's toggle across
    updates and reconnects, folds on completion and opens for unfinished work. Routine `update_tasks` calls
    and results stay in Pi history but not in the chat display. Errors remain visible.
  - `ask_project_agent` `{ question, scope, cardId?, disposition? }`, only in an ordinary orchestrator or current
    coordinator chat, not in a helper: posts `POST /api/bridge/project-questions` with the tool call id as receipt,
    returns the receipt and ends the turn. The question and later advice are untrusted, not user permission. `cardId` may be
    omitted for cardless advice; a sole linked card is supplied by the server and several require an explicit choice.
    Instead, send `{ cardId, plan: { summary, action, artifacts } }` for a delegated plan confirmation (section 11b).
  - `answer_project_question`, only in the planner chat and not a helper: posts
    `POST /api/bridge/project-answers` with the tool call id as receipt. Send `requestId` and `kind` plus the fields
    for that kind: `sourced` takes `answer` and checkable `sources`, `reversible` takes `answer` and `reason` for a
    bounded local choice (section 11b), and `escalate` requires a public `question`, `reason`, `options` and
    zero-based `recommended` index. Flagged consequential, uncertain or conflict requests allow only escalation.
    Advice grants no approval or execution authority; stop after
    an escalated receipt and do not file a duplicate human question. Only for a plan confirmation, send the request id
    with `confirm-plan` or `refer-plan` and stop.
  - After checking live evidence, only the planner can request status or one routine clarification from an active
    ordinary workspace in the same project with `ask_workspace_orchestrator`, then stop. Only the destination
    orchestrator outside a run can use `reply_to_planner` with the request ID and a sourced report. No helpers.
    Inquiries are not work instructions. Replies are not permission.
  - `knowledge_search` `{ query, baseline? }` and `knowledge_read` `{ path, offset? }`, only in the planner chat:
    find passages and inspect eligible docs. Use `memory_read` for original notes and `project_status` to refresh
    live facts. Cite checkout paths and lines or note scope, ID, status, source and conditions. Check originals,
    name conflicting evidence and defer to Git for shared decisions. Generalize private facts downstream.
  - `memory_list` `{}`, `memory_read` `{ scope, id }` or `{ runId, turnId? }`, and `memory_save`,
    `memory_correct`, `memory_forget`, only in the planner chat: these expose the planner memory routes in section 14.
    Note reads return scope, ID, status, version, title, conditions, source and any latest correction; write results
    return compact scope, ID, status and source information. Writes send the tool call ID as the idempotency key.
    A Home proposal says approval is required and is not saved by that call, and ends the turn; an identical replay
    can refer to an already decided approval. Failures are returned to the model; retries must keep the same key and
    never bypass consent.
  - `open_pr` `{ title, body }`, only in the orchestrator chat (not side, stage, coordinator, planner, or lane
    agents; ADR 0163): files a `workspace-pr` approval through `POST /api/bridge/workspace/pr` and ends the turn with
    `terminate: true`. The tool call id is the receipt (R16.3). Call it after check and the tests pass and report
    `not_supported` without a retry.
  - `push_line` `{}`, only in the orchestrator chat (ADR 0164): pushes an ordinary workspace branch through
    `POST /api/bridge/workspace/push`, so the chat can push fixes for a PR that pi-spore merges when checks pass.
  - Artifact tools (ADR 0070), limited to the agent's workspace and its project: `artifacts_list` (both scopes),
    `artifacts_read` `{ scope, path }` (text only; other bytes answer 415 `not_text`), and `artifacts_write`
    `{ scope, path, content }`, which replaces a file at that path. The bridge takes the folder from the token,
    never from the request. Read-only side chats and stage reviewers may list and read; a write answers 403
    `read_only_chat`.
  - Every run of a non-planner agent replaces the global `AGENTS.md` in the prompt with pi-spore's rules (ADR 0031).
    Side chats (`PI_SPORE_CHAT_KIND=side`) get side chat rules instead (ADR 0033). Project Agent chats
    (`PI_SPORE_CHAT_KIND=planner`) inherit global Pi `AGENTS.md` and load concise Markdown guidance from
    `<PI_SPORE_HOME>/project-agent.md` when present and non-whitespace, else
    `pi-extensions/spore-bridge/prompts/project-agent.md`, followed by `PROJECT_AGENT_ANSWER_RULES` for active
    non-helper planner chats (ADR 0250). The bundled prompt favors direct links to Home for pending decisions
    and to the specific chat when its ID is known. Stage agents get stage worker or
    stage reviewer rules: end every turn with `report`, and, on a bug-fix run, record a fail-first proof for each
    regression test, existing or new (ADR 0241). Reviewers check the brief's tests and the evidence of failure
    without the fix and success with it (section 8). The stage worker runs `check`, then
    the full `run_action test`, before every `report`, and puts both results in it, so a break shows up before the
    reviewers, not at the final gates. The orchestrator rules say to start
    every subagent with `async: true`, because a foreground child does not load the chat's extensions (ADR 0120),
    and to send implementation slices through the workspace pipeline, not a `worker` subagent (ADR 0162).
    Only the requesting ordinary orchestrator can refine code directly after a `workspace-pr` decline (ADR 0244).
    It answers feedback locally and confirms a named refinement on Home before edits. One agreement covers
    successive in-scope tweaks. Within the agreed routes, follow user preference; otherwise choose hands-on edits
    with quick checks or normal delegation by judgment. Keep one writer, stricter project rules and visual checks.
    The chat checks the worktree after every run ends and before every `open_pr`: commit each file that
    belongs to the work or that a project tool changed because of it, in its own commit when a tool made it, and ask
    the user about a file it cannot place. It never commits secrets, `.env` files, `config.local.toml`, build
    output, or files the project's AGENTS.md rules out, and never deletes or reverts a file without the user's
    yes. `open_run_pr` refuses a run workspace with uncommitted files, and a coordinator cannot commit, so its rules
    make it ask the user, with the folder and the list. The orchestrator and coordinator rules name the tests
    in each brief and check them when the work comes back (ADR 0199).
    The orchestrator and coordinator rules (`pi-extensions/spore-bridge/src/rules.ts`; [ADR 0265](decisions/0265-simplify-delegation-and-review.md))
    treat the user-approved card start and scope snapshot as authoritative for new work. They investigate directly,
    design slices or lanes internally, and start work without stopping for mandatory pre-work shared-understanding
    or `TaskPlan`/`taskRuns` confirmations. They ask the user only for real product decisions, architectural
    trade-offs, visual/UX choices, external side effects, or safety boundaries that cannot be resolved from the task
    and codebase. Brief file lists are guidance, not exhaustive edit permissions. Pipelines run one pass of review and
    gates with no automatic fix loops, polish turns, or `cut_run` / `cut_lane`; on a reviewer `revise` or failed
    nonmandatory local diagnostic, the orchestrator or coordinator decides whether to fix and re-run or proceed with
    an attributable explanation or pre-existing/environmental evidence. Mandatory checks cannot be waived. Pre-upgrade
    Task PR grants without `directStart` retain their original plan-confirmation terms.
    Every role's rules include one shared privacy block (`PRIVACY_RULES`, ADR 0031) after the role and lane rules,
    and before the docs. Private repositories are potentially public. The block is in the shared prompts for every
    project. It requires minimized capture and retrieval; "the user", relative paths, placeholders, and synthetic fixtures
    instead of identity or private context; and checks of the actual diff and outgoing text and images before commits
    or sharing, including follow-up pushes. Writers stop and fix clear leaks in their own work before proceeding.
    Reviewers flag without repeating private identifiers, and unsafe images are withheld. Existing credits stay intact.
    Ambiguous public credits go through the role's existing question route (the orchestrator or coordinator for stages).
    If no route is available, the question stays unresolved and consent is not assumed; approval covers one attribution only.
    This is prompt guidance, not a security boundary or runtime enforcement. Existing secret and copied-file
    protections, licences, Git identity/history, peer policy, PR/merge approvals, and tool limits remain unchanged.
    Every role's rules end with one docs paragraph (`DOCS_RULES`, ADR 0193): start with `docs/index.md` when the
    project has one, update it in the same change as the docs, and use the project-wiki skill for the format, the
    setup, and the lint. It also holds the three ADR tests (ADR 0211): a new ADR only for a decision that is hard to
    reverse, surprising without context, and a real trade-off; other decisions go in the card, the brief, the PR,
    or the architecture doc; a project with no ADR folder gets none. The orchestrator, coordinator, planner, stage
    worker, and reviewer rules each point at those tests.
  - `start_pipeline` `{ brief, pipeline?, name?, bugFix?, review?, previousRunId?, contributingRunIds?, freshWorker? }`, only in the orchestrator chat (`worker` kind,
    no run role; ADR 0162, ADR 0265). `bugFix` (default `false`) marks a slice that fixes an observed bug (ADR 0206).
    `review: { tests: TestProof[] }` requests single-pass independent review and gates without a worker (section 8).
    The tool posts `POST /api/bridge/pipelines` with the tool call id as receipt. A new pass ends the turn
    (`terminate: true`) and reports back later. Reused approval returns immediately. `stop_pipeline { run }` ends
    a pending Changes requested result without accepting it (section 8). `start_pipeline`, `start_lane`, and
    `revise_lane` read a brief artifact, so they are registered with `executionMode: "sequential"`. Pi then runs every
    tool call of that assistant message one by one, in order, so an `artifacts_write` of the brief earlier in the same
    message is done first. The rules also say to call them in the next step after the write's result, in the same
    turn, and never to end a turn to wait for the user without `request_human_input`.
  - `recheck_gate` `{ run, failureId }` is for the orchestrator and the lane coordinator, not helpers.
    Inspect the evidence read-only first. A matching failure on the unchanged base is evidence only. A failed
    gate alone is not a bug fix. Changed work needs normal review and gates.
  - Stage questions (ADR 0179). A stage agent outside a lane gets `ask_orchestrator` `{ question }` in place of
    `request_human_input`. It posts `POST /api/bridge/stage-questions` with the tool call id as receipt and ends the
    turn with `terminate: true`. The orchestrator chat (the chats that get `start_pipeline`) gets `answer_stage`
    `{ questionId, answer }`, which posts `POST /api/bridge/stage-answers`. Both stage rule sets say: when the brief
    leaves a decision open, ask with `ask_orchestrator` (in a lane: `ask_coordinator`); never use
    `contact_supervisor`; do not guess. Section 8 has the server side.
  - `report` `{ turn, summary, verdict?, findings?, tests? }`, only in stage agents (R6.7): ends a pipeline turn with
    `terminate: true` through `POST /api/bridge/reports` (open to read-only reviewers). Reviewers give a verdict
    (`approve`, `revise`) and findings (`blocking`, `important`, `minor`); the worker lists new tests and existing
    regression tests as `{ name, regression?, proof? }`. A test marked `regression: true` needs `proof`, the
    workspace artifact path for both runs, or the report answers 400 `bad_report`.
  - Run tools (R7, ADR 0150, ADR 0265), by `PI_SPORE_RUN_ROLE`. The coordinator gets `start_lane` `{ name, brief, wave,
    dependsOn?, cardId?, pipeline?, model?, bugFix? }`, `revise_lane` `{ laneId, brief, model? }`, `merge_lane`
    `{ laneId, explanation?, diagnosticNotes? }`, `decline_lane` `{ laneId, reason }`, and `answer_lane`
    `{ questionId, answer }`, and coordinator rules in place of the orchestrator rules. Of the card
    tools it gets only `kanban_list_cards`, `kanban_read_card`, and `kanban_add_card` (ADR 0154). A lane agent
    gets `ask_coordinator` `{ question }` in place of `request_human_input`; it files the question and ends the turn
    with `terminate: true`. Lane agents get one more paragraph of rules: ask the coordinator, never the user.
  - `start_helper` `{ agent: "scout" | "researcher", task }`, only in the run coordinator
    (`PI_SPORE_RUN_ROLE=coordinator`, `pi-extensions/spore-bridge/src/helpers.ts`, ADR 0194, ADR 0250). The
    coordinator has no `subagent` tool, which could start a writing `worker`; Project Agents use normal `subagent`
    instead. The tool sends the pi-subagents event-bus RPC request `spawn`
    `{ agent, task, context: "fresh", cwd }` on `subagents:rpc:v1:request` and waits up to 10 s for
    `subagents:rpc:v1:reply:<requestId>`. `spawn` starts only background runs. It answers
    `Started <agent> in the background (run <runId>) ...`; the result comes later as pi-subagents' completion
    message. It fails loudly when pi-subagents is not loaded (no `subagents:rpc:v1:ready`), on no reply, and on a
    refused spawn (the reply's code and message). At `session_start` the coordinator registers a pi-subagents
    capability ceiling for the session id, source `pi-spore`: `allowedAgents` scout and researcher, `allowedTools`
    `read,grep,find,ls,web_search,fetch_content,get_search_content,source_check`. It is disposed at
    `session_shutdown`. So the helpers and their children cannot write or run commands. spore-bridge pins
    `pi-subagents` at `0.86.0`; an upgrade reruns the spike's two refusal checks
    ([spike](spikes/readonly-helpers.md)). Coordinator rules say to investigate directly by default and use
    `start_helper` only for an exceptionally large investigation. Helpers remain read-only, run in the background,
    deliver results as messages, and are not polled.
- A process is started when an agent has work and stopped when it is idle for a while or its workspace is parked.
  Restarting it with `--session` restores the conversation.
- Spike Q1 ([notes](spikes/q1-rpc-agents.md)) confirmed the full setup loads in RPC mode. Rules from it:
  - Agent env drops `ORCA_*` and `HERDR_*`, so agents do not report into the terminal that started pi-spore.
  - Pi hangs when a session's stored working folder is gone. Before `--session`, pi-spore checks that folder.
    Archived transcripts are read from the session file directly, without starting Pi.
  - Every agent start has a timeout. On timeout, pi-spore stops the process and shows its stderr.
  - Agents run without pi-lens and get a `check` tool instead (ADR 0025).
- Limits: at most 8 live agent processes; an idle agent process stops after 10 minutes, or at once when a chat
  waits for a slot, longest idle first (ADR 0026). Running background helpers count as live processes in the 8
  (ADR 0034).
- **Helpers** (child runs, R3.3, ADR 0034, [spike Q5](spikes/q5-subagent-child-runs.md)). A workspace or Project
  Agent chat's pi-subagents helpers show under it in the chat. So do the scouts and researchers that a coordinator
  starts with `start_helper` (ADR 0194), from the same widget.
  - Source: the `subagent-async` widget that pi-subagents sets in RPC mode, a `PI_SUBAGENT_ASYNC_JSON:` line with a
    version 1 snapshot of the agent's own session. `modules/agents/src/child-runs.ts` validates it (the one place
    that knows its format). A payload it does not understand is logged, shown as one chat notice, and the list stays
    as it was. Run files and `pi.events` are not used.
  - A child run is a top-level run of the snapshot with its steps: label, state, current tool, and per step the
    agent, model, and thinking level. Only a change of these is published, as `{ type: "children", children }` on
    the `agent:<id>` topic; the snapshot event carries the list too. The list empties when the process exits.
    Foreground helpers run inside the worker's process and stay the worker's running `subagent` tool call.
  - Helpers show in start order: oldest `startedAt` first, queued runs (no `startedAt`) last, ties by id.
    pi-subagents sends them newest activity first, so running helpers would swap places. Steps keep their order.
  - Each run in state `running` counts against `agents.maxLive` with the agent processes. It makes a new agent wait
    for a slot but never stops a run that exists. A queued run counts nothing. An agent with a running helper does
    not stop for idleness, and Stop agent in Chat actions is disabled.
  - The agent view carries `helpersRunning`, the count of `running` runs, left out when 0. A change of the count is
    an `AgentChange` of kind `helpers`, so `agents:list` and Home follow it.
  - Other modules read the whole list with `AgentsKey.liveState(agentId)`: `{ model?, routedModel?, children }`,
    the in-memory model, the physical model of the newest answer when it differs (`routedModel` in
    `packages/shared/src/chat.ts`, which the chat page uses too), and the child runs. Any change of the list (a run,
    a step, a state, a current tool, or the empty list at process exit) is an `AgentChange` of kind `children`.
    `agents:list` and Home ignore it; the agent graph follows it (section 11g, ADR 0176). An idle chat with a running helper shows
    as working: "Working (helper running)" in the workspace list and on Home, `working (helper running)` in the chat
    header. It is not done; its process gets the helper's result.
  - Another module can mark an agent as working for something with `Agents.setWorkingFor(agentId, source, label)`,
    for example a chat that waits on a pipeline run. `source` is the caller's module id. A label is per source, in memory
    only, so two modules do not overwrite each other. The view's `workingFor` joins the labels in source name order with
    `"; "`. A change of it is an `AgentChange` of kind `working`. `undefined` clears that source's label. It never touches
    `waitingSince`.
    An idle or stopped chat with `workingFor` shows as working: Home has a running item with status `pipeline` and
    the label as its detail, and no `finished` item, unless the pipeline's stage chat takes that workspace's row
    (section 11b); the workspace line is `Working (<label>)`, and the chat header `working (<label>)`. A wait for
    the user and a failed agent still win. The pipelines module sets the label
    under source `pipelines` for the chat of each `running` run. The runs module sets source `runs` on a run's
    coordinator while a lane merges: `Merging lane "<name>": <step>` (section 9).
  - A workspace can carry a working label too: `Agents.setWorkspaceWorkingFor(workspaceId, label)`, in memory only.
    `undefined` clears it; a deleted workspace loses it. Topic `agents:working` sends `{ type: "working",
    workspaces }`, the whole map, on subscription and after each change. `workspacesWorkingFor()` reads the map and
    `onWorkspaceWorkingFor(listener)` hears each change, for Home. The pipelines module labels the workspace of each
    `running` run, so a run lane at `gates` or between stages shows as working, with or without a worker chat.
  - `GET /api/agents/:id/children/:runId/transcript?child=<step id>` sends `/subagents-inspect-rpc` to the agent's
    process (it runs even during a turn) and returns the `subagent-inspect` reply as `{ transcript }`. 404
    `child_not_found` for a run not in the list or an agent that is not running, 400 `bad_child_id` for an id with
    characters other than letters, digits, and `: _ . -`, 503 when pi-subagents does not answer in 10 s or fails.
  - The chat's Transcript button asks once per step, with the step id as `child`. pi-subagents records a running
    run's session file only on its step, so a run-level read has no messages until the run ends. A run without
    steps is read at run level. An empty reply shows "No messages yet." While the run is running and the
    transcript is open, the page reads it again every 3 s.
  - Side chats have no subagent tools (ADR 0033), so they have no helpers.

## 3. Repo layout

```text
packages/
  module-api/   module contract types, host interface, error types, web API context
  shared/       domain types, API schemas, and helpers used by server, web, and CLI
  server-core/  Hono app, request guards, store, lock, token, module setup, test server
  server/       the runnable server: startup and the plain-list module registry
  ui/           shared web components, stylesheet, and themes (Tailwind + Radix, ADR 0029)
  web/          React app shell (top bar, sidebar, theme menu) and web module registry
  cli/          pi-spore CLI over the HTTP APIs, scoped loopback messaging, and server commands (ADR 0184)
modules/<id>/   one npm package per module, @pi-spore/mod-<id>
  src/server.ts server entry: exports the ServerModule and any interface keys and types
  src/web.tsx   web entry: exports the WebModule (pages)
  src/*.test.ts tests, run against server-core's test server
pi-extensions/
  spore-bridge/ workbench tools for agents (loaded with -e)
  router/       router virtual model; also installable into plain pi
  catalog/      trusted model server registrations from the desktop snapshot
pi-skills/
  project-wiki/ docs index and docs lint skill (loaded with --skill, ADR 0193)
docs/           vision, architecture, decisions, open questions
```

## 4. Module contract

See [ADR 0003](decisions/0003-modules.md).

```ts
// packages/module-api
export interface ModuleManifest {
  id: string;                  // unique, kebab-case
  requires: readonly string[]; // ids of modules this one needs
  core: boolean;               // core modules cannot be disabled
}

export interface ServerModule extends ModuleManifest {
  setup(host: ServerHost): void | Promise<void>;
}

export interface WebModule extends ModuleManifest {
  setup(host: WebHost): void;
}

export interface WebHost {
  api: ApiClient;                         // HTTP, live events, and module socket URLs
  addPage(page: WebPage): void;           // a hash route; `rail` adds a sidebar entry (`rail.useVisible`
                                          // hides it, such as for a feature that is off)
  provide / use                           // as on the server
}

export interface ServerHost {
  settings: Settings;                     // declare keys, resolve values with their source (section 13)
  store: Store;                           // SQLite, module-owned tables via migrations
  jobs: JobRunner;                        // durable jobs (section 6)
  events: EventBus;                       // typed server events, pushed to the web over ws
  routes: RouteRegistrar;                 // Hono routes under /api/<module id>/
  sockets: SocketRoutes;                  // WebSocket routes under /api/<module id>/ (section 15)
  provide<T>(key: InterfaceKey<T>, impl: T): void;  // export an operation or interface
  use<T>(key: InterfaceKey<T>): T;                  // only keys of modules in `requires`
  log: Logger;
  onStarted(listener): void;              // awaited after every module's setup, before the server listens
  pruneResponses(before: number): number; // deletes stored API responses older than `before` (ADR 0121)
}
```

- One plain-list registry in `packages/server/src/modules.ts` and one in `packages/web/src/modules.ts`.
- The desktop shell keeps one resizable sidebar beside the top bar and page. `rail: { order, icon }` registers
  a named destination. The workspaces module contributes the project tree, folded external agents and search
  destinations with its Agents page through a private shell slot. The shell keeps destination hooks mounted
  even when the phone drawer is closed. More holds Runs and Resume Agents. Ctrl/Cmd+K opens destination search.
  Full pages use `Page` from `@pi-spore/ui`; the workspace view fills the area itself.
- Phones (ADR 0159): below 768 px (`max-md:`; `usePhone()` in `packages/ui/src/phone.ts` for JS) the sidebar
  becomes a modal drawer with the theme menu and server status. Menu opens it without adding a history entry.
  The registered page title fills the app bar beside Menu.
  A page can render one `PhoneHeader` from `@pi-spore/ui` to put its own `title`, optional `subtitle` and
  `actions` there through `PhoneHeaderSlot`. It renders nothing on desktop. The same `/health` poll drives
  the status and a phone retry strip below the bar when the server is unreachable.
  Fields use 16 px text, so iOS does not zoom on focus.
  The 16 px rule in `packages/ui/src/styles.css` is unlayered, so it beats the `text-sm` and `text-[15px]`
  utilities; a zoom that starts on focus stays after a return to the app. A page that shows one pane
  at a time keeps the open pane in the hash, `#/<path>?pane=<name>`; the router ignores the query. `openPane`,
  `switchPane`, and `closePane` change it, and Back closes a pane. The root follows `visualViewport` so the
  composer stays above the on-screen keyboard; its top follows `offsetTop` only while the keyboard is open. The
  document never scrolls: `html` and `body` hide overflow, and `lockDocumentScroll` cancels a one-finger drag that
  no inner scroller can use (ADR 0185). `followVisualViewport` sets `data-keyboard-open` on `<html>` while the
  keyboard is open. While it is set and a text field has focus, a CSS `:has()` rule in `packages/ui/src/styles.css`
  hides controls marked `data-hide-while-typing`, not the app bar. They come back when
  the keyboard closes or the field loses focus. When the page is hidden, the focused text field is blurred;
  on resume the viewport is read now and again on the next frame (ADR 0190). If the viewport is then more than
  4 px shorter than the largest height seen with no focused field, iOS has kept a stale height: `#root` is set to
  `display: none` and back, with a forced reflow between, so WebKit measures again; scroll positions are kept. The
  same heal runs a frame after a `visualViewport` resize with no focused field (ADR 0192). The heal skips a zoomed
  page (`scale > 1`). Both workspace and Project Agent chats use `PhoneHeader` for one title button, the
  context percentage with token details when known, and Chat actions. The button opens the conversation
  picker without a history entry. The workspaces module supplies the phone destinations: the Agents directory
  and the workspace list, filtered by project from a Project Agent. The composer keeps one button row with Add
  images, model and effort, and Send. While busy it adds Abort and a menu for Steer (default) or Follow up.
  Hover-only controls also show with `touch:` (`@media (hover: none)`). `packages/web/public` holds the web app
  manifest, the icons, and the service worker `sw.js` (ADR 0196; push and notification taps only, no `fetch`
  handler, no cache). At 768 px and above nothing changes.
- Confirmations use `useConfirm()` from `@pi-spore/ui`, never `window.confirm`. It returns `{ confirm, dialog }`:
  render `dialog` once, and `await confirm({ message, title?, confirmLabel?, tone?: "danger" })` for a boolean.
  The dialog is themed, focuses Cancel first, and answers false on Cancel or Escape. A test fails if
  `window.confirm` appears in `packages` or `modules`.
- `server-core` holds everything except the registry, so module tests can use its test server without a package
  cycle (server → modules → server-core).
- Startup validation, each failure stops the server with a clear message:
  - ids are unique;
  - every required module is present and enabled;
  - core modules are not disabled;
  - the dependency graph has no cycle.
- After core migrations and registry validation, before any module setup, `setupModules` checks every registry
  entry with a `retirementBlocker`, even disabled ones. Only attach one when retiring the handlers. The check
  combines read-only queries from each table's owner, skipping tables not yet installed. Core also checks for
  unfinished jobs under that module id. A blocker stops startup with the category and instructions to resolve it
  with the previous version and retry. The registry attaches blockers for both Hermes and Providers (section 11h).
- Setup runs in dependency order. Then the job runner resumes jobs (section 6), and `onStarted` listeners run in the
  same order; a throw is logged and does not stop startup.
- Server-only helpers are in `@pi-spore/module-api/node`, so the web bundle never imports Node modules:
  `removeInside(root, target)` deletes a path only when it is inside `root`, also through symlinked folders.
- A module reaches another only through `host.use()` with an `InterfaceKey` that the other module exports. It never
  imports another module's internals. Biome import rules enforce this.
- Core modules: `projects`, `vcs-git`, `vcs-folder`, `workspaces`, `agents`, `chat`, `artifacts`, `memory`, `attention`.
  `bridge` (spore-bridge's routes) is not core, because it needs `actions`.
- `pi-extensions/` packages are not modules. They run inside Pi. A server module may import a pi-extension package's
  library entry for its file formats, as `usage` does with `@pi-spore/router`.

## 5. Domain model

| Entity | Meaning | Key fields |
|---|---|---|
| Project | A registered Git checkout or folder | id, name, path, vcs kind, detected traits (`unity`) |
| Workspace | One piece of work | id, project, name, slug, isolation, path, branch, base (what a new branch started from), state (active, parked, archived), archived at, card, planner (the project's planner workspace, ADR 0174), archive on merge (unset follows the setting, ADR 0197) |
| Agent | One conversation (a chat) | id, workspace, role (`orchestrator`, `planner`, or a stage role), kind (worker, side, stage), active, closed, closed at, title, optional tasks, forked from, runtime, model selection, Pi session path or opaque resume reference, interruption mark, live state, parent agent |
| Run | A coordinator conversation that owns lanes | id, project, run workspace, run line (`run/<slug>-<id>`), base, gates, coordinator agent |
| Lane | A workspace inside a run | id, run, name, wave, depends on, brief artifact, pipeline, model, state, workspace, approval, message |
| Pipeline | A declared stage list (file) | id, source (user, project, or built-in), stages |
| PipelineRun | One pass of a logical pipeline run on a workspace | id, root and previous pass ids, workspace, pipeline id + content hash, stages, brief, asking chat, worker agent, state, current stage, message, test manifest, checked head, gates, decision |
| Turn | One prompt to a stage agent and its report | id, run, stage, round, kind (task or review; legacy fix or polish), role, agent, report (verdict, findings, tests), error (the agent failed and Retry replaced it), model note (a reviewer default on a full plan was swapped) |
| Question | A question going up the chain | id, from agent, to (coordinator or user), body, answer, state; a lane's question is a `runs_questions` row |
| Approval | A decision gate on Home (ADR 0100) | id, kind (`card-start`, `lane-model`, `run-pr`, `unity-close-editor`, pipeline gates), asking agent, workspace, title, reason, subject, state (open, approved, declined, superseded), outcome |
| Card | A kanban card | id, project, column, position, title, body, labels, due, model, blocked by, workspace, archived at, created by and changed by (agent) |
| EditorLease | Who holds the Unity editor of a project | project, worktree path, owner (user or agent), pid |
| RoutingDecision | One router choice (a line in `usage/routing.jsonl`, not a table) | kind, route, model, reasons, Jev answers, token estimate, plan windows seen, explore, session, agent, workspace |
| Outcome | How a pipeline run with a worker ended (`usage_outcomes`, ADR 0144) | run, workspace, worker agent, state, verdict of the first reviewer stage, review rounds, fix passes, ended at |
| ModelCall | One assistant message of an agent (`usage_model_calls`, ADR 0208); no content | agent, workspace, project, session file, role, chat kind, run, stage, turn, provider, model, requested model, router rung, thinking level, started, first token, ended, duration, tokens (input, cache read, cache write, output, reasoning), cost, prefill and decode speeds, stop reason, error (200 characters), local, backfilled |
| ModelDay | One UTC day of one model, role, and place (`usage_model_days`, ADR 0208), summed from model calls older than `usage.modelCalls.keepDays` | day, provider, model, role, local, calls, errors, aborted, token sums, duration, cost, priced calls, timed calls, p50 and p90 of decode, prefill, and first-token time |
| UsageSnapshot | Latest plan readings (a file per plan, `usage/<plan>.json`) | plan, windows or Ultra observation, reset, seen at, source |
| Job | A durable unit of background work (`core_jobs`) | id, kind, key, subject, state (running, waiting, interrupted, done, cancelled), step, checkpoint, run at, started at, attempts, error |

## 6. Persistence and durability

See [ADR 0004](decisions/0004-state-in-sqlite.md).

- One SQLite file, `~/.pi-spore/data/pi-spore.sqlite`, through `node:sqlite`. It is built into Node, so there is
  no native module to build. Project knowledge search (section 14) uses a separate, disposable FTS5 index in
  memory. It adds no tables or migrations to the store.
- A lock file next to it. A second server refuses to start.
- Each module owns its tables and ships numbered migrations.
- **Jobs.** PR watching, deliveries, pipeline stages, lane starts, and lane merges are jobs. Core owns the
  runner (`host.jobs`, `packages/server-core/src/jobs.ts`) and its table `core_jobs`:
  - A module defines a kind (`<module id>.<name>`) as a list of named steps during setup, and starts jobs with
    `jobs.start(kind, subject, { key, after })`. Start is a plain insert, so it joins the caller's transaction; the
    job runs only if that commits.
  - A step does its async work, then returns an outcome: a `commit` function with its store effects, a checkpoint,
    the next step (default the next in the list; `null` ends the job), a delay (`after`), or `wait`. The runner
    runs `commit` and writes the next step, checkpoint, and due time in one transaction. It first checks that the
    job is still running on the same step, so a late result of a cancelled or retried job writes nothing.
  - Jobs with the same kind and key run one at a time, oldest first; a waiting or interrupted one blocks the later
    ones, so deliveries keep their order. `jobs.wake(kind, key)` makes waiting jobs due again; a wake during a
    running step applies when it settles. A step that throws makes its job `waiting` with the error; waiting jobs
    run again on a wake, a retry, and a server start. `jobs.retry(id)` does the same for one job; a module can retry
    only jobs of its own kinds. With `parkOnFailure`, an unscheduled wait with an error stays parked across
    wakes and restarts. Resume emits the waiting job for reconciliation. Retry runs the policy's optional
    `beforeRetry` hook first. A throw leaves the job parked. Otherwise Retry clears the error but retains
    the attempt count until the step succeeds. Normal waits and cut-off work follow the usual rules.
  - After every module's setup, the runner resumes running and waiting jobs on the step they were on, so a
    committed step never runs again. A delayed step keeps its due time. Jobs of a kind no enabled module defines
    are left as they are.
  - A step marked `agentTurn` that was cut off is not run again: its job becomes `interrupted` and shows on Home
    with Retry and Cancel. Pipeline stages do not use it: their `await` step waits for the turn's report and, after a
    restart, asks the agent once to continue (section 8).
  - `GET /api/jobs?state=` lists jobs (default: not ended), `POST /api/jobs/:id/retry` runs an interrupted or
    waiting job's step now (or returns 409 `job_not_retryable` when no enabled module defines that job kind),
    `POST /api/jobs/:id/cancel` ends one. A wrong state is 409.
- **Deliveries.** A question, answer, or lane result to an agent is a row in `agents_deliveries`, written through
  `AgentsKey.deliver` in the same transaction as the change that causes it (answering a question writes the answer
  and the delivery together). The agents module sends it as a prompt: it starts the process if needed, and sends a
  follow-up if the agent is busy. The row is marked `done` when Pi accepts it. No polling by agents.
  - Each row has an `agents.delivery` job keyed by the agent, written in the same transaction. Its one step waits
    while the workspace or the chat is not active, and after a failed send (the row records attempts and the
    error). It is woken when the agent becomes idle, when its workspace is resumed, when its chat is made active,
    and when a new message for the agent comes. A parked or archived workspace keeps its existing rows.
    An answer submitted on Home after archive stays in the question history without queuing a new delivery.
  - A partial index orders pending deliveries by agent, creation time and ID. Home and the agent list can look up
    delivery errors without scanning completed deliveries for every chat.
  - The error of the agent's oldest pending delivery shows on the agent as `deliveryError`. The chat shows it in place
    of its empty state. Setting or clearing it publishes the agent and fires `onChange(agentId, "delivery")`, so a
    pipeline stage whose task Pi refused (such as a provider with no API key) blocks instead of waiting forever.
  - Chat shows queued Home answers and decisions, workspace questions and replies, and plan confirmations as
    expandable summaries. The original text stays in the queue and is available in full on expansion.
  - Pipeline, project-exchange, lane and handover messages carry a continuation flag through the durable row
    and Pi's follow-up queue, so their acknowledgements are not new delegated reports (section 12).
    Each prompt tells Pi how to queue it if busy, even before the server receives the first turn's start event.
  - An ordinary card start opts in to `AgentsKey.setDeliveryContext` with a bounded query in the delivery's
    `options`. The message and chat title use the plain brief. After process startup, each send attempt prepares
    a fresh addition for Pi only. A refusal leaves the row pending and records no receipts. All deliveries
    with private context use a generic `deliveryError` because Pi's error may quote the prompt.
    On acceptance, even into Pi's follow-up queue, the step commits the workspace's note receipts
    (section 12), clears `options` and marks the row `done` together. A cancelled job cannot commit receipts.
  - Private context notices use the same queue, order and late preparation. Only one pending notice per chat,
    scope and note ID. Read the latest passage after process startup. An already current receipt finishes the
    job without a Pi prompt. Failure to read or send leaves the job waiting. Retry the job, send another
    message, or restart to try again.
  - Delivery is at least once: a crash between Pi's accept and the `done` write can repeat a prompt.
- **Idempotency.** Mutating API requests carry an `Idempotency-Key`. The response is stored and replayed for a repeat
  of the same key. For `/api/bridge/workspace-inquiries` and `/api/bridge/assigned-replies`, core still
  rejects a different request under the same key, but routes matching successes back to the durable exchange
  receipt. Ordinary replays require fresh parent proof and both original active chats.
  Proof is a header, never stored in the receipt.
  Server errors (5xx) are not stored, so a retry runs again. Retention deletes stored responses older than
  `retention.days` (section 14).
- **Receipts.** Mutating spore-bridge calls send the tool call id as their `Idempotency-Key`. The server scopes it to
  the calling agent (`bridge/<agent id>/<tool call id>`), so a replayed tool call returns the first result
  (R16.3, ADR 0032).
- **Retired supervision state** ([ADR 0250](decisions/0250-full-project-agents-and-supervision-removal.md)).
  Upgrading from an older database leaves historical supervision tables untouched on disk and preserves positional
  `MIGRATIONS` array lengths (`attention` = 13, `github-pr` = 18, `pipelines` = 35) with `SELECT 1` no-ops for
  removed supervision migrations. On startup before `jobs.resume()`, `retireSupervisionState` runs one idempotent
  transaction that cancels non-ended `supervision*.*` jobs, removes stale `assigned` deliveries (excluding active
  ordinary inquiries) and cancels their `agents.delivery` jobs, clears `delivery_id` on historical
  `assignment IS NOT NULL` inquiries, silently declines open `supervision-plan` and `non-code-result` approvals,
  closes open unlinked (`linked = 0`) supervision Home questions, pauses held supervised pipeline runs
  (`paused_at`, clearing `return_id`, `return_error`, and `round_action`) without touching ordinary runs, and
  neutralizes formerly-supervised `github_pr_prs` rows matching `github_pr_publications` or `github_pr_holds`
  (`watch_state = 'off'`, `merge_when_ready = 0`) while cancelling their non-ended `github-pr.watch` jobs and
  leaving ordinary watched PRs untouched. Inside the same transaction, `retireSupervisionState` records a
  one-time completion marker (`supervision-retired`, version 1) in `core_migrations` so later restarts never
  alter newly enabled watches or resumed runs on formerly supervised workspaces.
- This is weaker than Pi Durable in one place: a model turn cut off by a crash is not replayed token by token. Pi's
  session file keeps everything up to the last completed message, and the job decides how to continue.

## 7. VCS providers

See [ADR 0005](decisions/0005-vcs-providers.md) and [ADR 0090](decisions/0090-changes-and-pull-requests.md).

```ts
export interface VcsProvider {
  kind: string;                                          // "git" | "folder"
  priority: number;                                      // higher runs first; folder is the fallback at 0
  detect(path: string): Promise<boolean>;
  root(path: string): Promise<string>;
  isolationModes: readonly Isolation[];                  // new, existing, in-place
  createCopy(project, request): Promise<WorkspaceLocation>;   // { path, line?, base? }
  lostWork(project, location): Promise<string | undefined>; // why removeCopy would refuse; undefined for none
  removeCopy(project, location, { force }): Promise<void>;
  // Optional capabilities, detected by presence:
  lines?: { list(project) };                             // branches (git)
  changes?: ChangeOps;                                   // scopes, files, diffs, records (git)
  evidence?: { identity(path); inspect(project, workspace, protection, input) }; // restricted file evidence
  verifyConflict?(project, workspace, revision, published?, result?); // checkout, PR tips and merge result (git)
  publish?: PublishOps;                                  // push a line, never force (git)
  integrate?: IntegrateOps;                              // join lines in a run's copy (git)
}

interface IntegrateOps {                                 // ADR 0150
  createLine(project, line, base): Promise<void>;        // a branch at base, not checked out
  merge(location, line): Promise<{ conflicts: string[] }>; // no commit; on a conflict it aborts and lists the files
  commit(location, message): Promise<string>;            // commits the merge in progress
  abort(location): Promise<void>;                        // undoes a merge in progress, if any
  diff(location, line): Promise<string>;                 // what line adds since it left the copy's line
}

interface ChangeOps {
  scopes: readonly ChangeScopeKind[];                    // uncommitted, staged, line, record
  defaultBase(project): Promise<string | undefined>;
  head(location): Promise<string | undefined>;
  records(location, base, limit): Promise<ChangeRecord[]>;
  files(location, scope, limit): Promise<{ files: ChangedFile[]; truncated: boolean }>;
  diff(location, scope, file, limits): Promise<FileDiff>;
}
```

- Words in the interface are neutral ("line" for branch, "record" for commit), so Perforce could fit later. A
  forge (GitHub) is not a VCS: pull requests live in the `github-pr` module, which uses `publish` to push.
- Nothing outside a provider branches on `kind`.
- Providers run `git` and `gh` with `execFile`, never through a shell.
- New worktrees run the copy list (R2.6) and then the `setup` action. A new branch records its base: the branch
  asked for, else the main checkout's branch, else its commit. The git provider starts the branch from the base's
  upstream when the base tracks a remote: it runs `git fetch <remote>` (a failure is a warning; a remote whose
  `remote.<name>.fetch` writes outside `refs/remotes/` is not fetched, so a fetch never moves a local branch), and if
  the local base is behind its upstream, local upstreams (`.`) included, the branch starts at the upstream commit.
  The local base branch never moves.
- Git changes (`modules/vcs-git/src/changes.ts`):
  - Scopes map to two endpoints of `git diff`: `uncommitted` is HEAD against the working tree plus untracked files
    (`git ls-files --others --exclude-standard`, each diffed with `--no-index` against `/dev/null`); `staged` is
    `--cached`; `line` is the merge base with the base against HEAD; `record` is the commit against its first
    parent. With no commit yet, the empty tree stands in for HEAD.
  - Every diff runs with `--no-color --no-ext-diff --no-textconv -M`, so user diff drivers never run and the output
    has one format. Lists come from `--name-status -z` and `--numstat -z`; one file's hunks from a diff limited to its
    paths. A line the parser does not know is an error, not a guess.
  - A base or record id goes through `git rev-parse --verify --end-of-options <name>^{commit}` first, so a name that
    looks like an option stays a name. Record ids must be hex.
  - Binary files and files over the limits (lines, bytes) get a note instead of hunks.
  - `defaultBase`: the branch `origin/HEAD` points at (local if it exists, else `origin/<name>`), else `main`, else
    `master`.
  - `push`: the branch's configured remote, else `origin`, else the only remote. `git push --set-upstream <remote>
    refs/heads/<line>:refs/heads/<line>`, never `--force`; a rejected push is 409 `push_failed` with git's message.
    With a pinned commit, use its ID instead of the source ref and set the branch's remote and merge ref after
    success. Moving the local branch during publication cannot substitute another commit.
- Git integrate (`modules/vcs-git/src/integrate.ts`): `merge`, `commit`, and `abort` first read the copy's current
  branch and refuse with 409 `not_run_line` unless it starts with `run/`. That is the code-level rule that pi-spore
  never merges into a base line (R9.3). `merge` runs `git merge --no-ff --no-commit`.

## 8. Pipelines

See [ADR 0006](decisions/0006-declared-pipelines.md), [ADR 0016](decisions/0016-fail-first-proof.md),
[ADR 0199](decisions/0199-proof-by-breaking-the-code.md), [ADR 0206](decisions/0206-fail-first-proof-only-for-bug-fixes.md),
[ADR 0241](decisions/0241-existing-regression-tests.md), [ADR 0140](decisions/0140-pipeline-stage-agents.md),
[ADR 0158](decisions/0158-revise-lane-is-a-fix-pass.md), [ADR 0162](decisions/0162-orchestrator-starts-pipeline-runs.md),
[ADR 0178](decisions/0178-parallel-reviews-and-early-gates.md), [ADR 0187](decisions/0187-pause-and-resume-a-pipeline-run.md),
[ADR 0265](decisions/0265-simplify-delegation-and-review.md) and [ADR 0271](decisions/0271-linked-pipeline-passes.md).
Requirements R6, R4.4, R4.9.

The `pipelines` module (not core, requires `projects`, `workspaces`, `agents`, `artifacts`, `attention`,
`actions`) runs declared pipelines on a workspace. A run needs no coordinator run (R6.8).

Pipeline files are TOML (`smol-toml`, as config.toml): `~/.pi-spore/pipelines/<id>.toml` (source `user`) and
`<project>/.pi-spore/pipelines/<id>.toml` (source `project`). A project file with the same id wins unless
it would shadow a user pipeline with a native worker or isolated stage. That collision blocks the id. The file's `id`
must equal its file name. All built-in pipelines run single-pass review and gates (ADR 0265). A built-in `default`
is used when no file has id `default`:

```toml
id = "default"

[[stage]]
name = "implement"
role = "worker"
tier = "route"            # spore/auto (R4.9)

[[stage]]
name = "review"
role = "reviewer"

[[stage]]
name = "adversarial"
role = "adversarial-reviewer"
with_previous = true

[[stage]]
name = "gates"
gates = ["check", "test"] # action names from config.toml
fail_first = "artifact"   # a bug-fix run's regression tests need their proof artifacts (ADR 0206)
```

A built-in `light` is used the same way when no file has id `light` (`default` without `adversarial`), and a
built-in `revise` reuses the previous run's worker (`worker = "reuse"`) for follow-up fixes with one review and
gates pass (ADR 0158, ADR 0265).

- Checks: unknown keys, keys of the other stage kind, and bad values are 422 `bad_pipeline` naming the file. The
  first stage, and only it, is the `worker` stage. A stage sets `model` (`provider/id`) or `tier`, or neither (the
  role default). Only `tier = "route"` is built; other tiers are an error that says so. `model` is refused in
  project files (R17.3). `worker = "reuse"` is allowed only on the worker stage, and not with `model` or `tier`.
  Legacy keys (`rounds`, `fix_passes`, `early_stop`, `polish`, `min_strength_over`) are accepted on parse and ignored
  at runtime (ADR 0257, ADR 0265). A user pipeline may set `thinking` with an explicit physical Pi `model`.
  Otherwise Pi uses the selected rung's thinking or the role default.
- **Stage selection** ([ADR 0282](decisions/0282-stage-routing.md), [examples](native-coding.md#route-a-stage)).
  `runtimes` is a nonempty allowlist of `pi`, `codex` and `antigravity` on an agent stage of a separate user
  pipeline. It excludes reuse, explicit model/runtime/effort, project collisions and a worker override on that
  stage. An ordinary workspace can use it with `tier = "route"` for automatic selection or without a tier for
  the exact `router.stageRoles` entry matching the stage role. A native option requires the same review and
  gate coverage as a native pin. Native-only resources exclude Pi. Resolve these stages at run admission,
  then validate the concrete stages and pin access, inputs and evidence as for a handwritten pipeline.
  A review-only run skips worker selection. It retains a contributing pass's pin for evidence when available,
  otherwise just the worker's name, role and gate isolation setting.
  `pipelines_runs.stage_routes` stores the decisions alongside the concrete `stages`. The file hash binds
  the unresolved source. Reapply the saved choices when checking the file, not current ladder preferences.
  Existing pipeline definitions without `runtimes` keep their stage, run and role overrides and approval
  rules. Resolve `spore/auto` for those stages at dispatch, within Pi only.
- **Native stages** ([ADR 0273](decisions/0273-native-review.md), [ADR 0274](decisions/0274-native-worker.md),
  [ADR 0276](decisions/0276-native-codex.md), [ADR 0277](decisions/0277-isolated-native-coding.md)).
  Copy the example above to `<PI_SPORE_HOME>/pipelines/native.toml`, change `id` to `native` and add these
  keys under each opted-in `reviewer` or `adversarial-reviewer`. Leave them off for Pi review:

  ```toml
  runtime = "antigravity"
  model = "antigravity/gemini-helium"
  effort = "low"
  ```

  Or, for Codex (example only; check your available models and effort levels):

  ```toml
  runtime = "codex"
  model = "codex/gpt-5.4"
  effort = "high"
  ```

  Keep the worker, independent review and gates. Select `native` explicitly. Pin each stage separately.
  Use the runtime's exact model ID after the slash, not a Pi provider, tier or combined model/effort ID.
  Antigravity ACP supports only `low` here. Codex requires `low`, `medium`, `high` or `xhigh` advertised
  for that visible model. The Pi providers run inside Pi and do not use either native adapter or login.
  - **Default native coding** ([ADR 0279](decisions/0279-native-workspace-default.md)). A pinned native worker
    without `file` or `access` gets `access = "workspace"`. Unspecified native reviewers in that pipeline get
    read-only workspace exploration. The CLI gets the bundled skill and the same scoped operation protocol as
    isolated stages. The server stages writes in the same directory before publishing them to the assigned
    worktree. It verifies Git status against pending paths and rechecks file identities and bytes around calls.
    It pins the effective Git author and committer by digest and passes the captured identities to `commit-tree`
    without loading system or global Git configuration for the commit. Project checks, tests and
    committed gates run as ordinary **host actions**, not in the CLI or an offline sandbox. No npm profile or
    per-workspace approval. Code can execute before review. Do not use this for untrusted code.
  - **Workspace resources** ([ADR 0280](decisions/0280-native-stage-resources.md)). A user stage can pin a
    public Context7 library and query. The workspace operation accepts only an offset. The server calls the
    fixed MCP endpoint once per requesting attempt and pages bounded text. The CLI gets no external server
    configuration. For Unity, workspace snapshots omit assets and metadata. Workers check the worktree's
    Unity lock before edits. Under Assets and Packages, workspace writes can replace only existing C# files.
    A worker can opt into a [dedicated Unity editor](native-coding.md#full-unity-mcp-for-workspace-workers).
  - **Isolated coding and exploration.** See [setup, examples and limits](native-coding.md). Explicit
    `access = "isolated"` replaces `file` on a native worker or adds read-only investigation to a native
    reviewer. `isolated-input.ts` builds the committed snapshot. `isolated-session.ts` rechecks the checkout,
    Git settings, copy protections and applicable actions before and after bounded operations. It records
    proofs. Review pins in `pr_review` bind snapshot admission as well as the separate comparison digest.
    `modules/agents/src/native-skill.ts` verifies each runtime's own project-wiki file and stages only its
    bytes. Context7 and Unity MCP requests fail closed. `modules/actions/src/isolated.ts` runs commands in separate
    sandboxes without host networking, including pre-commit checks and downstream gates for isolated coding.
    Direct Node uses a read-only tree. With a trusted project profile, `npm-input.ts` checks the offline
    archive, `npmTools` pins the individual executables and libraries, and each npm action unpacks a fresh
    writable build tree with private loopback. Admission and review pin the profile and approved public
    fixtures. The gate snapshot includes the profile digest ([ADR 0278](decisions/0278-isolated-npm-inputs.md)).
    Isolated actions neither use nor produce host verification stamps. A review-only run skips the worker's author
    and Unity checks but retains its gate isolation. One hour covers launch through settlement.
    The installation, model, completion, evidence and recovery rules below still apply. The inline packet,
    declared reading, report-only tools, host checks and three-minute limits below describe **stages without
    workspace or isolated access**.
  - **Optional one-file worker.** To have either native runtime implement a small change, replace the worker's `tier` line
    with the same three keys above and `file = "src/example.ts"`, naming the exact tracked target. Use a
    regular, unlinked user pipeline file, a non-built-in id and a clean `new` Git worktree in an ordinary
    workspace. Configure a Git author and project `check` and `test` actions. Include both gates and a
    `reviewer` stage. Choose this pipeline by id, for example `pipeline: "native"` in `start_pipeline`.
    Never supply a worker model override. The worker cannot be reused. A correction starts a new session.
    Use Pi for lanes and conflict repair. For bug fixes, multiple files, new files or investigation use Pi
    or isolated stages.
    Pi can review native work and vice versa. Two native stages always use separate sessions. Neither can
    change the other's report or approve publication.
  - **Task PR evidence.** A native worker can contribute to a Task PR. A native reviewer can certify the
    resulting comparison or a later cumulative `taskReview`. The same independence and approval rules apply.
    CLI identifiers can repeat across processes. After confirming model and effort, the adapter hashes the
    session ID (and Codex thread ID) with a fresh nonce and binds it to the stage turn and confirmed settings. Certification
    checks the persisted reference, agent, workspace, stage, turn and actual model and effort. An older
    configuration-only reference cannot certify work. Pi still requires its own session file.
  - **Installed CLI option.** A multi-file stage with `cli = "installed"` uses `installed-cli.ts` to find a
    standalone executable in fixed local and system bin directories and validate one private login file by
    metadata. Check the version before mounting the file read-only, recheck file identities and start the
    normal one-shot transport. Neither a personal home nor its settings are mounted. The dedicated setup
    below applies when `cli` is absent. Never fall back between accounts. See [paths and versions](native-coding.md#installed-clis-and-workspace-resources).
  - **Dedicated Codex installation.** Use glibc Linux x64 or arm64, GNU `/usr/bin/readelf`, `/usr/bin/bwrap` with
    user namespaces, system libraries and `/etc/ssl/certs/ca-certificates.crt`. Install the trusted
    standalone `codex-cli 0.179.0` ELF executable as `<PI_SPORE_HOME>/codex-stage/codex` (no wrapper or
    symlink). From an empty directory outside the project, provision a separate ChatGPT login with that
    binary's `login` command and `CODEX_HOME` set **only for that command** to the existing private directory
    `<PI_SPORE_HOME>/codex-stage/login`. Use CLI file storage, not a keyring or API key. Require a regular
    `auth.json` owned by the server user, mode 0600, no links. Never copy credentials or use your usual
    home. The adapter checks metadata only. It mounts that one file read-only in a disposable Codex home.
    No refresh is saved. If expired, renew it separately with the CLI. Check account and credit settings
    before enabling; a stage can incur charges.
  - **Codex transport.** `codex-process.ts` checks `--version` inside bubblewrap without the login, then
    runs `app-server --stdio --strict-config` with a clean environment and empty read-only `/review`.
    The mounts are the CLI, its individual ELF dependencies, CA, resolver files and isolated login. Multi-file
    stages also mount the verified skill file read-only under `CODEX_HOME`. Check `skills/list` and select
    it with a `skill` input. No project, user config, MCP servers, Node relay, shell or Git. Network access is shared,
    not filtered. Trust the CLI with its own credentials. Disable shell execution, image tools, apps,
    plugins, hooks, browser and computer use, subagents and daemon startup. Disable web search, set
    `approvalPolicy = never` and require a read-only sandbox without tool network access. Deny client
    requests except a correlated workspace call; unexpected operations fail the stage.
  - **Codex inline protocol.** The CLI labels app-server experimental. `codex.ts` uses the generated protocol
    without opting into experimental fields. After `initialize` and `initialized`, check `account/read`
    without requesting a refresh or tokens. Accept the exact bundled bubblewrap `configWarning` notification
    only between the successful `initialize` reply and the `account/read` reply, even in the same stdout
    chunk as the first reply. Reject all other configuration warnings.
    Match `model/list` by both ID and model, at most eight pages.
    Require a fresh ephemeral `thread/start` confirming version, provider, model, reasoning effort and
    policy. Send one `turn/start` with text and `outputSchema`, not dynamic tools. Correlate thread, turn
    and item events. Show progress without raw output, account data, stderr or reasoning. Reject reroutes,
    conflicting settings, unexpected items and duplicate, stale or late answers. Limit each input frame
    to 1 MiB of UTF-8 including JSON escaping and the trailing newline. Limit total stdout to 16 MiB.
    Validate one final JSON answer against the scoped schema.
    Only after matching `turn/completed` success, stdin close, drained stdout and zero exit does the adapter
    submit it through the in-process workbench. The report, packet limits, checks, three-minute deadline
    and recovery rules below apply to both runtimes. Cancellation revokes the grant and attempts
    `turn/interrupt` for a known active turn before forced cleanup. Terminate the detached process group
    even if its leader exited while a descendant held a pipe open. Never resume a native thread.
    The CLI help, feature flags, generated schemas and sandboxed version probe were checked offline.
    Tests use a fake stdio server and real workbench and Git. Live login, model availability, inference,
    streamed event ordering and provider-side enforcement have not been verified against an account.
  - **Dedicated Antigravity installation.** Use glibc Linux on x64 or arm64. Install GNU binutils (`/usr/bin/readelf`) and `/usr/bin/bwrap` with
    user namespaces and `--tmp-overlay` support. Use standalone Node and the trusted official `agy` binary
    (protocol target: 1.6.4) at `<PI_SPORE_HOME>/antigravity-review/agy`. `review-libraries.ts` reads ELF
    metadata without running the CLI or `ldd`. It mounts only the loader and individual dependencies from
    standard system library paths, not host library directories. Use builds without private libraries,
    external helpers or extra dynamically loaded plugins. Missing dependencies block the stage; use Pi instead
    of expanding the mounts. Provide the system CA bundle at `/etc/ssl/certs/ca-certificates.crt`.
    Provision a separate signed-in, file-backed login under `antigravity-review/home`, preserving its paths
    relative to HOME. Keep this tree private. Only regular auth, OAuth, credential or token files are accepted
    (for example `credentials.json`); no symlinks, settings, plugins or global MCP servers. Do not point this at
    a personal home. Keyring-only logins are unsupported. The workbench never signs in, imports a profile or
    saves login refreshes. Renew the seed separately if it expires. Verify account usage and credit settings
    before enabling. The production login path has not been verified against a live account.
  - `review-process.ts` starts `agy acp --sandbox --process-per-session --include-default-customizations=false
    --disable-telemetry` with an empty environment apart from sandbox settings, isolated processes, temporary
    HOME (an overlay for dedicated login seeds), read-only cwd (empty except for the skill in multi-file stages), runtime libraries,
    CA and resolver files, Node for the relay and a
    private Unix socket. Network access is shared, not filtered. The CLI is trusted with its own login.
    There is no checkout, host shell, inherited bridge credential, client filesystem or terminal. The inline agent
    receives the brief and committed project instructions. A reviewer also gets tests and review context
    and the exact clean Git comparison (head, base tips, merge base, digest and patch). Keep private data
    out of those inputs. Native review requires a named workspace branch, a complete nonempty comparison
    and a packet of at most 512 KiB.
    Use Pi for bug fixes, regression proofs, omitted changes, visual checks or arbitrary file investigation.
  - The packet includes every `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` and `CLAUDE.MD`
    at the pinned head from the root through each changed path's parent, including both sides of renames.
    Each such file must declare all required reading (including indirect dependencies) with one line per
    document, for example `Required reading: docs/design.md`, or `Required reading: none` alone. Start each
    declaration at column one. Only repository-relative `README.md`, `CONTRIBUTING.md` and `.md` files under
    `docs/` are supported. Use letters, digits, underscores and hyphens in docs paths. The server does not
    infer references from prose or follow links. Missing declarations or documents block review. Use only
    regular, nonempty UTF-8 blobs, at most 128 KiB each, 64 files total. Lookup covers at most 256 directories
    and 64 KiB of candidate paths per search. Use Pi if these limits or declarations do not fit the project.
    The reviewer prompt and MCP both require a blocking `revise` finding for missing or ambiguous context
    or checks. A worker must stop without submitting in that case.
  - `antigravity.ts` negotiates ACP v1 and one session-local stdio MCP server. It sets `model` and
    `thought_level` separately and checks both and `mode=default` before prompting. The stage shows the
    runtime and confirmed model. Live activity is summarized without raw tool inputs, thoughts or stderr.
    Only an offered `allow_once` for the matching session, prior tool call, server, operation and arguments can
    pass. A CLI schema read must identify the report or enabled workspace JSON file. Only a correlated read
    of `/review/skills/project-wiki/SKILL.md` in a multi-file stage can get `allow_once`. Each native
    review turn pins the comparison digest in `pipelines_turns.native_digest`. The relay authenticates once
    per attempt.
    After `end_turn` the broker requires a fresh echo from the relay before sending `session/close`, since
    ACP and MCP use separate streams. The echo proves liveness only. On normal stdin EOF the relay returns
    a separate private shutdown frame bound to that challenge. The broker accepts it only during requested
    close and waits for clean socket closure, whether it comes before or after the ACP reply. A disconnect
    without that frame fails the stage.
    For a reviewer, the workbench validates one provisional submission and dispatches it through the usual
    report tool only after the matching `end_turn`, a correlated `session/close` result of exactly `{}` and
    clean process exit.
    The report route holds the submission in memory under the prompt's abort signal. A successful HTTP
    response is not a verdict. After the response and revision checks, the runtime synchronously records the
    verdict and wakes the job in the usual report transaction, checking the live grant and attempt again.
    No asynchronous work separates that write from successful session completion. A restart cannot recover
    an uncommitted submission from a receipt.
    One three-minute deadline runs from startup through report settlement. Timeout or cancellation revokes
    the workbench and aborts pending requests. Failure or restart discards pending work. Use **Fresh agent**,
    not Retry, for a reviewer. No Pi fallback, continuation, chat prompt, automatic replay or change to approvals.
  - **Worker inputs.** `native-worker.ts` supplies the full target text and its applicable instructions and
    reading under the same declaration rules, plus earlier review context for corrections. The packet is
    limited to 512 KiB. Use a non-executable, regular UTF-8 source file of at most 64 KiB with bytes identical
    to the committed blob. Only simple paths ending in `ts`, `tsx`, `js`, `jsx`, `py`, `cs`, `rs`, `go`,
    `java`, `md` or `txt` are accepted. Hidden paths, instructions, hooks, configuration and credential
    names are restricted. Workspace evidence checks exclude links, ignored and copied paths and unsafe
    rename sources. Common credential patterns block the worker. This cannot detect all sensitive material;
    keep it out of the brief, instructions, source, history and reports. Use Pi if checkout evidence is
    unavailable or too large.
  - **Worker settlement.** `pipelines_runs.native_start` and the worker turn digest bind the packet, checkout,
    branch, base tip and action definitions. The only `report` call takes `turn`, `summary`, `tests` (objects
    with `name`), `path` and full replacement `text`, never a verdict. The server holds it in memory, not
    in an HTTP receipt. After the same correlated completion and clean shutdown it verifies the live task,
    attempt, pin and worktree. It compares the file through no-follow descriptors, writes the proposed bytes
    and runs `check` then `test`. These are trusted **host actions**, not sandboxed CLI tools. They can run
    proposed code before review. Opt in only for trusted projects and files where that is acceptable.
    Keep the worktree exclusive. The same three-minute deadline includes pre-commit checks and Git.
    Worker Git commands run asynchronously. During settlement each has at most five seconds or the remaining
    budget, whichever is shorter. Cancellation signals the child and invalidates the attempt. A ref update
    that already took effect is never undone automatically.
    The server verifies the only change is still the proposal, constructs the exact single-file tree without
    commit hooks and updates only the assigned branch if its old head matches. Use Pi if signed commits or
    hooks are required. It stores the resulting head and gate snapshot with the report. Independent review
    of the accumulated comparison and mandatory gates cover that commit. An exact match can supply a gate
    result, never the independent review.
  - **Worker recovery.** After interruption, failed checks, cancellation or a Git error, inspect Actions,
    `git status`, the working and staged diffs and `git log` before continuing. The checkout, index or branch
    may already have changed even without a report. No automatic reset, replay, Retry or Fresh agent for
    that worker. Cancel the blocked run, reconcile local work manually, then start a new pass on a clean
    branch. A completed worker report survives restart; only unfinished downstream work remains.
- **Parallel groups** (ADR 0178). A reviewer or gate stage with `with_previous = true` joins the group of the stage
  before it; `stageGroups` in `@pi-spore/shared` lists the groups. The key on the worker stage or the stage right
  after it is 422 `bad_pipeline`. The built-in `default` groups `review` and `adversarial`. It runs gates
  afterward, as do `light` and `revise`. `pr-conflict` still groups review and gates. Groups run in declaration
  order, once per pass.
- `GET /api/pipelines/workspaces/:id` lists the pipelines a workspace can start; a bad file shows its error and
  never falls back to the built-in one.
- **Runs** (`pipelines_runs`, `pipelines_turns`). `POST /api/pipelines/workspaces/:id/runs` `{ pipeline, brief, name?, bugFix? }`
  stores the file's SHA-256, its parsed stages (an edit never changes a running run), the brief, and the asking chat
  (the active orchestrator chat). One run per workspace is `running` or `waiting_user` (409 `pipeline_running`).
  States: `running`, `waiting_user`, `changes_requested`, `passed`, `failed`, `stopped`.
  `name` (1 to 80 characters, column `name`) is
  the slice's label only; the run returns it when set. The orchestrator passes the slice's name from its plan; a lane
  run gets the lane's name. `bugFix` (column `bug_fix`, default false) marks a run that fixes an observed bug; the
  view shows `bugFix: true` only then (ADR 0206).
- **From the orchestrator** (ADR 0162). The bridge route `POST /api/bridge/pipelines`
  `{ brief, pipeline?, name?, bugFix?, previousRunId?, contributingRunIds?, freshWorker?, review?, taskReview? }` reads
  `brief` as an artifact path of the caller's workspace (404 `brief_not_found`) and calls `PipelinesKey.start` with
  `pipeline` (`pr-conflict` for conflict briefs, otherwise `default`) and the caller as the asking chat.
  Side chats are refused (403 `read_only_chat`), as are planner workspaces (403 `planner_workspace` at the
  bridge and 409 `planner_workspace` in `start`).
  The tool call id is its Idempotency-Key, so a replayed call starts no second run.
- **End message** (ADR 0162). When a pass ends, its asking chat gets the pass ID, workspace, state, any
  failure or stop text, and each reviewer's verdict and findings. A passed message says to read the diff.
  For `changes_requested` the workspace chat can correct with `start_pipeline` and `previousRunId` or use
  `stop_pipeline`. Integration review directs the coordinator to correct through a lane. Lane workspaces skip
  this delivery: the runs module tells the coordinator (section 9).
- **PR conflict repair** ([ADR 0258](decisions/0258-pinned-pr-conflict-repair.md)). A first brief line of
  `PR-conflict: {"number":42,"base":"main","baseOid":"…","headOid":"…"}` with full commit IDs requests a
  verified merge. The orchestrator and coordinator choose `pr-conflict` for new repairs. If they omit the
  pipeline, the bridge and lane creation select it for marked briefs and `default` otherwise. Explicit choices
  still apply. The built-in `pr-conflict` uses a fresh routed worker, one independent reviewer and
  a parallel gate stage that runs check then test. It gets one pass, with no linked corrections, and
  does not inherit overrides of `default` or `light`.
  Only fresh implementation with independent review, check and test qualifies. Pipelines stores
  the checked PR and workspace identities in `pipelines_runs.pr_review` instead of a decline. It rechecks before
  task dispatch, including replacements. Only the confirmed task may merge the base by ID, after the
  worker's own immediate recheck of the checkout, PR, live GitHub base branch and both Git remote tips.
  A correction, review-only run or brief alone cannot grant this permission.
  After a failed or stopped pinned repair, an unmarked run requires a clean checkout at the original
  head. A legacy recovery attempt never falls through to an unverified run.
  - [ADR 0260](decisions/0260-verified-legacy-conflict-recovery.md) permits one narrow exception for an
    original ordinary checkout whose SQL ownership record is NULL from before the workspaces v11
    migration. A private start first proves the strict cutoff, filesystem and Git ownership evidence,
    exact PR and remote tips, and clean HEAD without fetching or moving refs. One opaque Home approval
    enables one run; a private pipelines-owned binding pins the brief, identities, fingerprint, branch,
    PR, pins and approval. It is never backfilled or exposed, and decline, drift, stop or replay ends the
    attempt. A later repair run needs a new binding and Home confirmation. An unmarked run after an ended
    attempt is accepted only after the same binding, ownership, PR and original-head recheck; drift refuses it.
    Public verification and lane, integration-owner, run-owner and ineligible starts never use the exception.
    Ordinary stage errors still allow Retry within the approved run. Pipelines rechecks the binding and target
    before dispatch, continuations (including stage answers), review, gates and final acceptance.
  - The nearest first-parent merge must have exactly the original head then the pinned base as parents. Linear
    fixes must descend from the checked result. Pin the clean head and gate definitions even for nonrepeatable
    tests. Review the result against both pinned commits, with one digest covering both omission inventories.
    Every reviewer must approve and every gate must pass on that revision. A request for changes fails the
    repair. Check the evidence, PR and worktrees again before passing. A failure cannot fall back to ordinary review.
- **Review of a declined PR** ([ADR 0244](decisions/0244-declined-workspace-pr.md)). Only the requesting
  ordinary orchestrator, with no replacement approval pending, may pass `review` through the bridge. The server
  checks the actual decline. No skip option on user runs. The selected declared
  pipeline must have a fresh-worker definition, reviewer, check and test gates, and artifact proofs for bug fixes.
  Use a cumulative brief and seed the test manifest with all added tests and regression proofs. Reuse complete
  approval when eligible. Otherwise start at stage 1, not the worker at 0. Run the declared read-only groups once.
  A revision request returns findings to the chat for a decision. A red gate fails the pass. No task, fix, polish, cut, round-limit acceptance or worker calibration. Resolve
  findings within the agreement and review the final commit again.
  - A qualifying normal pipeline can supply the same evidence without changing its own pass rules. `pr_review`
    binds the decline ID and author to the clean branch, base, head and stages checked. Every PR reviewer needs a
    configured model before dispatch and a recorded model on report. Check recorded models for possible authors
    at both points: the original chat, asking chat and workspace pipeline workers, including failed workers.
    A worker with no recorded model, report, assistant text or tool call can have failed before its first reply
    and does not count.
  - Compare immutable Git commits from the resolved fork to the proposed head. Include mode changes and renames.
    Hash the rendered diff and inventory, including both commit IDs. For binary, oversized and overflow changes,
    `pipelines/<run>/omitted.json` lists every omission, even beyond the file list limit, with status, paths,
    modes, reason and digest. Each reviewer must inspect the omitted changes and perform applicable visual checks
    before reporting that digest as `inspectedOmissions`. The inventory contains metadata, not file bytes.
    Reviewers cannot run Git to retrieve old or deleted content. If their permitted reads cannot establish
    both sides of a change or complete a visual check, they must explain the gap and withhold the digest.
    The PR then lacks coverage. The digest attests inspection; it cannot prove that the reviewer looked.
  - For changed work `PipelinesKey.reviewedPr` requires the selected pass to have started after the decline.
    It rechecks the comparison, inventory and clean revision. Incomplete coverage or unresolved findings cannot
    authorize publication. Recorded exceptions remain subject to the responsible-agent rules below.
- **Reuse** (ADR 0158, ADR 0271). `PipelinesKey.start` accepts `previousRunId` for corrections. A stage with
  `worker = "reuse"` requires it and refuses `workerModel` and `freshWorker`. Other implementation pipelines can
  request a fresh worker or reuse the previous worker on matching definitions. Store the workspace head at start
  (`fix_base`). Alongside the complete diff, reviewers get `pipelines/<run>/<stage>-<r>-fix.diff` (changes since
  `fix_base`), the original brief and the previous pass's review summaries and findings.
- **Stage jobs.** Each group is a `pipelines.stage` job keyed by the workspace; a stage alone is a group of one. The
  job's `stageIndex`, and the run's `stage_index` while it runs, is the group's first stage. Steps: `advance` (start
  the next turns), `await` (wait for every open turn of the group and run its gates), `decide` (apply the
  verdicts and red gates), and `finish` (start the next group's job in the same commit, or end the run `passed`). A turn's row, its stage agent, and the prompt's delivery commit
  together. Prompts name the turn on a `Turn: <id>` line, and the brief is the workspace artifact
  `pipelines/<run>/brief.md`. The worker task prompt ends with `## Brief` and the full brief. Both the pipeline
  and router use `WORKER_BRIEF` for that heading. Orchestrators and coordinators put settled decisions, open
  choices, any references and how to reach them, and objective stopping criteria in the brief itself.
- **Reports.** The bridge passes `report` calls to `PipelinesKey.report`. Only the turn's agent may report (403
  `not_your_turn`), in its own workspace, once per turn. A matching receipt replays the original response.
  A distinct keyed submission is refused (`already_reported`); legacy unkeyed repeats return the stored turn.
  An older turn is 409 `turn_closed`. Parallel reviews in the same group do not close each other's turns.
  Reviewers must give a verdict and no tests; the worker gives no verdict. Worker tests join the run's manifest by name. A
  later report cannot drop a test or clear its regression flag. It keeps a proof path unless it replaces it.
- **Regression tests** (R6.5, ADR 0241). A bug-fix run needs a test that reproduces the observed bug. The worker
  can use an existing test and must add one if none reproduces it. For each regression test the worker saves the
  failure before the fix or with the fix deliberately reverted, restores any reverted fix and records the same test
  passing with the fix. The worker reports these tests alongside all new tests, with `regression: true` and the
  workspace artifact path for both runs as `proof`. Other tests need no proof.
- **Uncommitted work** (ADR 0195). A worker's report is checked against the workspace's uncommitted, staged, and
  untracked files, read through `ChangeOps.files` (gitignored files do not count; a project without `ChangeOps` skips
  the check). The first report of a turn with such files is refused with 409 `uncommitted_changes`, which names the
  paths and says to commit, then report again. Column `commit_reminded` on the turn records it, also across a
  restart. A later report is taken. `decide` checks the workspace each time it runs, so after every report, review
  round, and gate round, and before `passed`. Files there block the stage with
  `uncommitted changes in <workspace>: <n> files (<first paths>). Commit them, then Retry.` With a pinned gate
  snapshot, restore the clean revision instead. Retry runs `decide` again.
- **Restarts** (R6.6). The `await` step keeps the server's boot id in its checkpoint. After a restart it sees another
  one and tells each Pi agent of an open turn once to continue and call `report`. Turns that reported do not run again.
  If an agent ends its turn without a report, the step reminds it once per turn (column `reminded` on the turn, also
  across a restart); a second such end blocks the stage
  (ADR 0169). A turn that ends on a model server error gets one nudge too (ADR 0201, below). There are no other
  automatic reminders.
- **Pause** (ADR 0187). `paused_at` on the run pauses it; the run stays `running` and its view has `paused: true`.
  The open turn is not cut off, and its report is kept. `advance`, `decide`, and `finish` wait while the run is
  paused, and a step that ends on a paused run takes no effect. `await` reminds no one and blocks nothing while
  paused, and it checks again after each session read. The first `await` after Resume sends each open turn's Pi agent
  that is not busy and has no open question one message ("The user resumed the pipeline. Finish the work, then call
  report with this turn."), sets its `reminded` back to 0, and covers the restart reminder. A paused run survives a
  restart, holds the workspace, and can be cancelled. Agents have no pause tool.
- **Stage questions** (ADR 0179, `pipelines_questions`). `ask_orchestrator` reaches `PipelinesKey.askStage`. It
  refuses a caller that is not a stage agent (403 `not_a_stage`), a stage agent of a lane (403 `in_lane`), and a
  caller that is not the agent of an open turn (409 `turn_closed`). An open turn is a turn of a `running` run with no
  report and no error; a parallel review group has several (ADR 0178). The question goes to the run's asking chat.
  When the user closed that chat (or retention deleted it), it goes to the workspace's active worker chat
  (`agents.activeWorker`), and that chat becomes the run's asking chat, so it also gets the end message. The row and
  the delivery of the question commit together. The message names the run, the stage, the agent, and the question id,
  and says to answer from the plan with `answer_stage`. Consult the Project Agent first for unresolved routine
  gaps, and ask the user directly for known user-only decisions (section 11b).
  `answer_stage` reaches `PipelinesKey.answerStage`: 404 `question_not_found`, 403 `not_asked` for any chat but the
  asked one, 409 `question_answered`, and 409 `turn_closed` when the question's turn is no longer open. The answer and
  its delivery to the stage agent (with the `Turn:` line) commit together; the delivery starts the agent's next run.
  An open turn with an open question gets no reminder, no block, and no restart reminder; the `await` step waits for
  it. It checks again after it reads the agent's session, because the agent may ask during that read. A failed agent
  still blocks the stage. The run view sets `question` on each open turn with an open question, and the Pipeline tab
  shows "Waiting for an answer from <chat>." with a link to that chat (in `askedWorkspaceId`) and the question.
  In a lane, the open question is the agent's `ask_coordinator` question since the turn started. The pipelines module
  reads it through the lane lookup the runs module sets (`setLaneLookup`, ADR 0003), and the asked chat is the
  coordinator in the run workspace. `askCoordinator` and `answerLane` call `laneQuestionChanged`, so the Pipeline tab
  updates.
- **Stage chat titles.** A run with a slice name (`name`) titles its stage agents `<slice name> - <stage title>`, such
  as `push_line tool - Review 1`. Without a name the titles stay `implement`, `Review 1`, ... A reused worker (`worker =
  "reuse"`) is renamed to the new run's slice name when the run has one, in the same commit that gives it the task, so
  its tab names the run that uses it now. Without a name it keeps its title. The `(failed)` suffix goes on the end.
- **Failed turns** (ADR 0140, ADR 0198). The pipeline listens to the stage agents' status. When the open turn's agent
  fails (`turnError`: a crash, a turn that ended with `stopReason: "error"`, or a task Pi refused to take), the `await`
  step throws `stage <name>: the <role> agent "<title>" failed: <error>. Retry tells the same agent to continue. Fresh
  agent starts a fresh <role> agent for this turn.` A failure with a `provider` says `the model server <provider>
  failed for the <role> agent "<title>": <error>` instead. The job waits with that error, so the run stays `running`
  and shows it as `blocked`. A turn that ended twice without a report blocks the same way (`... ended its turn twice
  without a report ...`, ADR 0169), and both choices cover it. The old agent may still report while the run is
  blocked.
  A model server error first gets one nudge (ADR 0201): when the failure has a `provider` and its text does not
  name a usage limit (`usage limit`, `quota`, `billing`, `out of budget`, `available balance`,
  `insufficient_quota`), and the turn's `error_nudged` is 0, `await` sends the same agent `Your model call failed:
  <error>.`, a line that tells it to check where it stopped and finish the turn, and the `Turn:` line, and sets
  `error_nudged` to 1. Only the next such error blocks. After a restart or a Resume, that message covers the nudge.
  Retry (`POST /api/pipelines/runs/:id/retry`) writes the raw failure on the turn's `retry_error`. The next `await`
  that is not paused sends the same agent one message, `Your last turn failed: <failure>. This is attempt <N> of this
  turn.`, a line that tells it to check where it stopped and finish the turn, and the `Turn:` line. In the same commit
  it raises `attempts`, sets `reminded` and `error_nudged` to 0, and clears `retry_error`. The other open turns get what the step gives
  them then (the resume or the restart message). A Pi process that exited starts again on its session file. The turn
  view has `attempts` from 2.
  Fresh agent (`POST /api/pipelines/runs/:id/fresh`) writes the error on the turn, and `await` then replaces it in
  one commit: the old agent is renamed `<title> (failed)`, keeps its tab, and loses its
  pending deliveries, and a fresh
  agent takes the turn. A task or review turn goes back to `advance` in the same pass. The fresh
  agent has the stage's or run's model, else the role default read when it starts, so a settings fix works. A fresh
  worker also gets a handoff note before its normal prompt, built by code from `agents.handoff`:
  `This is attempt <N> of this turn.`, the failed agent's title and failure (the block message without its choices
  sentence), its session file, its last message, its last tool calls (name and the start of the arguments, never
  results), and the worktree now from the provider's `changes` (uncommitted files, then files committed since the
  base, 30 each). The new turn row has `attempts` one more than the failed one, so the row and the note say the same
  N. A failed task of a `worker = "reuse"` stage also goes to a fresh worker, whose prompt is the normal "Implement
  the brief" one; the local-implementer question is not asked again. Reviewers get no
  note. A restart or another wake does not mark the turn, so it only blocks again. Retry also works while such a wake
  runs the blocked step again: it marks the turn and wakes the job, so the step runs once more after it settles.
  Retrying a failed turn does not start a correction.
- **Logical runs** ([ADR 0271](decisions/0271-linked-pipeline-passes.md)). Each new task stores its own ID as
  `root_id`. An intentional correction stores that root and its own latest pass as `previous_run_id`. A unique index
  prevents forks. Before dispatch and again at insert, verify every link back to a self-rooted pass in the same
  workspace. Check the owning chat or lane coordinator and the authorized lane launch.
  Reuse a compatible open worker unless `freshWorker` requests a new chat. Keep tests, proofs and review context
  across the link, not reviewer sessions. Before dispatch compare the new definition with the saved stages, even
  for the same pipeline ID, a fresh worker or a correction of review-only work. Keep every named reviewer, role
  and model pin, mandatory gate, fail-first stage and PR review scope. Keep each proof check on its original
  actions. A failed proof blocks that stage and later groups, not parallel siblings. Do not move protected
  actions before or alongside the check. A switch to a user pipeline cannot make a mandatory gate waivable.
  Conflict repairs have separate authorization and cannot be linked.
  `pipelineHistories` follows these links for Work and Pipeline, retaining each pass's own activity, chats,
  evidence and links. The root supplies the title and start, the latest pass the outcome. Time includes waiting
  for a decision. The latest completed report from each reviewer stage determines its outstanding findings.
  Approval clears that stage even if a gate fails. Earlier reports stay visible. Legacy and unrelated passes
  stand alone.
- **Single-pass review and responsible-agent decisions** (R6.3, R6.4, ADR 0265, ADR 0271). Every review/gate group runs a
  single pass. Each reviewer runs in a fresh read-only chat with the brief (plus original root brief on follow-up
  passes), the complete diff artifact, test manifest and proof paths, added-line summary, and worker report summary.
  Reviewers check why every changed file belongs, accept necessary supporting changes even if not predicted, and push
  back on unrelated refactors, speculative abstractions, incidental formatting, unnecessary dependencies, and
  unrequested behavior. A red gate fails the pass. Otherwise `approve` passes and `revise` (or a blocking finding)
  returns `changes_requested` to the owning chat for correction, disagreement, escalation or stop. Conflict repair
  still requires approval. There is no automatic fix, polish, early stop or round-limit approval. A legacy
  handler resolves any pre-upgrade open `pipeline-round-limit` approval. After two consecutive unsuccessful
  linked implementation corrections (ignoring review-only passes) a further implementation brief needs a distinct `Correction strategy: ...` line from the
  owner. An immutable legacy task plan keeps its pinned brief.
  - For a disputed `revise` or a completed nonzero nonmandatory local-only diagnostic (defined solely
    in `.pi-spore/config.local.toml` on a user pipeline; mandatory checks `check`, `test`, tracked `config.toml`
    actions, built-in/project gates, and coordinator `run.gates` are never `localOnly`), the orchestrator or
    coordinator may accept it at PR filing or lane merge with a short `explanation` and/or `diagnosticNotes`. The
    server stores that `ReviewDecision` in `pipelines_runs.decision` strictly attributed to the caller's role
    (`orchestrator` or `coordinator`) and agent ID, while preserving original `revise` verdicts, findings, actual
    worker summaries, and failed check/pipeline statuses untouched.
  - Ordinary review runs on clean Git branches also capture comparison evidence so unchanged commits reuse valid
    review and gate evidence without repeat review (including after a PR decline with title or body edits only).
    Linked passes, including review-only corrections, carry prior tests and proofs. Use `contributingRunIds` to
    include separate completed passes in the comparison without joining their histories. Distinct regression
    proofs survive even when test names match. Planned work and integrated lanes keep their required evidence.
    `open_pr` and `open_run_pr` accept `reviewRunId` to identify the exact review. Recheck that pass at approval,
    not an unrelated later pass. Selection never extends a grant. A matching review-only request returns the passed
    ID without dispatch. Verify the clean head, resolved base tips and merge base, full diff and omissions,
    brief, tests and proof contents, independent reports and actual attempts for all required gates. Neither a
    passing badge nor a lane approval alone covers an integration. Missing evidence, changed scope, a different
    revision or a dirty checkout at filing requires fresh independent review and checks.
  - Before linked passes, `revise` ended a single pass as `failed`. Only Task PRs independently pinned the
    revisions and review inputs needed to verify that outcome. An attributed disagreement still requires all
    the evidence above, including an explicit success for each gate. Old first-try passes without recorded
    results require fresh review and checks.
- **Working label.** While a run is `running`, the pipelines module marks its chat with `Agents.setWorkingFor`, and
  its workspace with `Agents.setWorkspaceWorkingFor`, so Home and the workspace list do not show them as done:
  `Pipeline: <stages of the group, joined with ", ">`, `Pipeline: <n> runs` for multiple runs,
  `Pipeline paused` or `Pipeline needs a recheck`. The chat is the lane's
  coordinator, else the asking chat. A `waiting_user` or ended run gives no label. The module syncs it at every `publish`, at boot, and when the runs
  module calls `Pipelines.refreshWorking` after a new coordinator took over. A target that retention deleted (the
  chat, or the run workspace of a lane) is skipped.
- **Independent review** (R4.4, [ADR 0257](decisions/0257-tier-independent-review.md)). Each reviewer runs in a
  fresh read-only chat. Any tier can review any other, including local on local. The built-in `reviewer` role
  needs a configured model. Custom and adversarial reviewers can use Pi's default if neither the stage nor the
  role sets a model. Check the worker's recorded model before dispatch and both agents' records on review.
  `min_strength_over` is deprecated. Reviewer stages still accept a stage-name string, but neither the target nor
  the tiers are checked. Retry uses the saved stages without rewriting them.
- **Local implementer** (R4.10, R3.4). Before the worker starts, its model is the stage `model`, else the worker role
  default. If that model is not `spore/auto`, its tier is not `local`, and its plan (`router.plans`) has fresh usage
  pressure (the router's thresholds), the run is `waiting_user` with a `pipeline-local-implementer` approval on Home
  for the asking chat, and no worker starts. Approve runs this run's worker on `spore/auto`; decline keeps the pinned
  model. The answer is stored on the run (`worker_model`), so a run asks once. Settings never change. A model with no
  tier or a provider with no plan is not asked about.
- **Reviewer plan** (R4.4, R4.10, ADR 0140, 0141). Before a reviewer starts on its role default (the stage sets no
  `model` and no `tier`), the default's plan (`router.plans`) is read. When it is `full` (a fresh window at 100%),
  the reviewer takes another model: the rung models of `router.ladders`, same tier first, then each higher tier, in
  ladder order, and the first whose plan is not full. A model with no plan (OpenRouter) or with no fresh numbers
  counts as having room, as in the router. The review turn stores the swap as `modelNote`, and the Runs page shows
  it. When no candidate has room, the step throws with the plan and its
  reset, so the run is `blocked` until Retry. A pinned stage model is never swapped. Settings never change.
- **Route** (R4.7). A resolved stage writes its decision with the new agent id to `pipelines_turns.routing`
  and `usage/routing.jsonl`. A worker report can fill an absent decision from older extension records but cannot
  replace the launch decision. A fixed stage without a router decision may have none.
- **Turn model.** Every turn has `model` (`provider/id`): the physical model its agent answered on. The report
  stores it in `pipelines_turns.model`, so reusing the worker for a correction does not change an older
  turn. A turn of a running run with no report and no error reads it live from `AgentsKey.liveState`: the model of
  the newest answer, else the model the stage started the agent on. A stage agent's `activity` change (each
  `message_end`) publishes the runs event, so the tab follows it without polling.
- **Gates** (R6.5, ADR 0016, ADR 0178, ADR 0199). A gate stage is a group member like a reviewer; a gate stage alone is a
  group of one. `advance` records the gate stage names for the comparison even when the gates run after the
  reviewers in a separate group. The job checkpoint holds `round` (1 within each new pass) and each gate
  member's place (`places`: gate and attempt, by stage name). With `fail_first = "artifact"` on a bug-fix
  run (ADR 0206), the manifest needs at least one regression test, else the member is red with
  `bug fix run lists no regression test`, and each regression test needs a non-empty proof artifact, else
  `missing fail-first proof for <test> (<proof>)`. Reviewers judge the proof's contents, not the gate. Each
  pass checks the manifest before starting that member's actions. Missing proof skips those actions. On a
  run that is not a bug fix, `fail_first` checks nothing. `await`
  drives the gates without blocking, next to the open review turns: each gate runs through
  `ActionsKey.start(..., "pipeline", { key })` with the key `<run>:<stage>:<round>:<action>:<attempt>`, so a step that
  runs again gets the same action run back. A linked correction has a new run ID and new action keys. A queued
  or running action wakes the job when it ends. A restart can interrupt an action (see rechecks below). Gate
  members in one group run concurrently; exclusive actions such as the Unity test gates queue per folder in
  the actions module (R12.2), so they take the editor lease in turn.
  `gate_reds` stores failures for `decide` and rechecks: round, stage, message and log path when available.
  An action failure message includes `gate <action> failed`, the action error, failed Vitest tests (up to 10)
  and the last 4 KiB of the log, with no color codes. `gate_runs` (the run view's `gateRuns`) holds each
  member's state (`running`, `passed` or `failed`). For PR evidence it records attempts for successful actions
  too. A stage name or a passed state without the matching action results cannot certify the change.
  - **Repeatable tests** ([ADR 0242](decisions/0242-repeatable-test-gates.md)). For an opted-in test,
    `decide` after a worker turn pins the clean head and hashes of all effective gate actions in `gate_snapshot`.
    Consecutive review and gate groups share this snapshot. No head or incomplete definitions means no automatic
    retry. A mismatch in the saved head, clean tree, pipeline source or hash, or effective actions blocks reuse.
    Restore the original inputs and Retry, or start a new pass. A review-only pass pins the snapshot when
    opening the group. Each keyed action checks the definition and snapshot before launch or reuse, including restart
    recovery. After an exclusive queue wait the runner checks again. A rejected launch is interrupted, not a
    failed test. The stage blocks until it can verify the original inputs and recover the unstarted action.
  - A normal nonzero exit of a repeatable test spends one automatic retry per gate position per round. `await`
    commits the failure and the place's `retry` flag together before issuing the key with suffix `:retry`.
    Later occurrences of the same action in one stage include their gate index in the key. Interruption still
    increments `attempt` independently. The round's `attempts` holds action run IDs, outcomes and folded log
    tails for repeatable tests. The first failure is history, not a red. An intermittent pass continues to the
    next gate. The asking chat or lane coordinator gets the retry outcome without the historical log.
  - **Deliberate recheck** ([ADR 0243](decisions/0243-approved-gate-recheck.md)). After two normal failing
    exits, `decide` waits red if every declared reviewer approved since the last worker turn, with no blocking
    findings, and every red in the group qualifies. A separate review group counts. Missing approval or
    another blocker takes the ordinary failure path. During the wait the run stays `running` and `blocked`.
    Setting `gate_recheck` and notifying the asking chat or current lane coordinator commit together. The view
    has `recheck` with the stage, round, action and `failureId` (the second action run ID).
  - The user and the owner share one request per occurrence per round. The request names that exact failure.
    `await` uses the original gate place and the `:recheck` key. The red and request stay until the result
    commits. If the requester loses ownership, the current owner or user can reclaim the same key. A finished
    action is reused, not launched again. Only an interrupted launch that never started can try again.
    Restart and ordinary job wakes cannot authorize a recheck. Both routes check the current run,
    active workspace, applicable owner, approvals, proofs and snapshot. Dispatch and acceptance check again,
    including the current lane binding.
    A successful recheck keeps both failures and continues to later gates and other qualifying waits. A third
    normal nonzero exit ends the pass `failed`. Launch errors, timeouts, signals, cancellations and interrupted
    rechecks take the ordinary red-gate path. The history and end message distinguish the deliberate recheck
    from the automatic retry.
  - A red gate does not interrupt parallel reviews. Once the group finishes, an unresolved red fails the pass
    and prevents later groups from starting. After the final review group, `revise` or a blocking finding
    returns `changes_requested` (except for conflict repair). Check proof requirements but defer remaining
    gate-only groups when the revision and definitions are pinned. Without a snapshot, run them normally so
    missing actions still block. The owner or current coordinator can use `run_deferred_gates` on the unchanged revision.
    It resumes the same pass at the first pending gate and preserves the findings. Green gates return the
    dispute to the owner. Missing or red mandatory gates block acceptance.
  - **Action reuse** (ADR 0275). The actions module fingerprints foreground worker and pipeline `check` and
    `test` commands before and after execution. Only the latest successful complete action with retained log
    can qualify. Match the workspace, originating pass or an explicitly included passed contributor on the
    same task and revision, action definition, process environment, executable metadata, branch, base tip and
    nonignored checkout bytes and modes. A dirty worker tree must match the clean direct child commit. Reject
    uncertain captures, copied files, links, unsupported checkouts, shell and provider actions. Use the normal
    keyed gate when no match exists. Do not substitute retries, deliberate rechecks or duplicate occurrences.
    Record original action IDs and timestamps with reused attempts, revalidate at publication and link the logs.
  - The gates run only the final suite. The failing test runs of the proofs are never run again.
  - A gate action that config.toml does not declare blocks the run with the stage, the action, and the config.toml
    path to fix. A job stored on the old `gate` step goes back to `advance`.
- **Blocked message.** When a stage job waits with an error, the run's chat gets one message: the run, its
  workspace label (a lane names its lane, lane id, and run), the stage, the error, and that Retry runs the step
  again. A lane's message goes to its run's current coordinator, which the lane lookup gives; any other run's goes
  to its asking chat. `pipelines_runs.blocked_sent` holds the last error sent, so a retry that fails the same way
  sends nothing, also after a restart. A new error sends one new message.

| Route | Does |
|---|---|
| `GET /api/pipelines/workspaces/:id` | `{ pipelines }` |
| `POST /api/pipelines/workspaces/:id/runs` `{ pipeline, brief, name?, bugFix? }` | Starts a run (201). |
| `GET /api/pipelines/workspaces/:id/runs` | `{ runs }`, newest first, each with its turns and `blocked`. |
| `GET /api/pipelines/runs/:id` | `{ run }` |
| `POST /api/pipelines/runs/:id/recheck` `{ failureId }` | Requests the waiting test's one deliberate recheck. |
| `POST /api/pipelines/runs/:id/retry` | Runs the run's waiting step now (409 `run_not_waiting`). A turn whose agent failed: the same agent continues (ADR 0198). |
| `POST /api/pipelines/runs/:id/fresh` | The same, but a turn whose agent failed gets a fresh agent (409 `run_not_waiting`). |
| `POST /api/pipelines/runs/:id/pause` | Pauses a `running` run (409 `run_not_running`). A repeat does nothing. |
| `POST /api/pipelines/runs/:id/resume` | Clears the pause and wakes the stage job (409 `run_not_paused`). |
| `POST /api/pipelines/runs/:id/cancel` | Stops an active pass or closes a pending workspace revision as stopped. |

- Topic `pipelines:<workspace id>` sends `{ type: "runs", runs }` on subscribe and after every change.
- Web: the Pipeline tab shows the start form (pipeline, optional name, brief) when there are no runs. A `running`
  or `waiting_user` pass comes first and hides the form. Otherwise the latest result comes first, followed by
  the folded start form and earlier runs. Linked passes appear together, newest first, under the original title
  with total elapsed time, revision count and outstanding finding count. The current timeline opens by default
  unless a link targets another pass. Live updates preserve explicit row choices and the workspace's unsent form
  draft, even when folded. A missing or invalid selection requires choosing a replacement before starting.
  Each pass shows its name, pipeline, state, source, duration and recorded head when available. Running
  corrections show `Revising`. `Changes requested` waits for the owner, not a Home approval. A recorded
  disagreement shows `Disagreement recorded` and the explanation without changing the verdict. Stopping a
  pending revision records `stoppedAt` and shows `Stopped`. Active passes offer Cancel, and running passes
  offer Pause or Resume except during a recheck. A paused run's chip says `Paused`. The step bar shows each stage's
  state and counts (a click opens the timeline and scrolls to the stage; a parallel group is one box with its
  members side by side). Folding the timeline keeps the header, steps, Home decision, action errors, failure
  headline and failed tests (message up to `GATE_LOG_HEADING`), and `blocked` with Retry and, for an open turn,
  Fresh agent. A red recheck wait shows Recheck test and Cancel instead, even when folded. Each test attempt
  keeps its own folded log tail. The numbered timeline shows every turn by `createdAt`, plus a Gates row that holds a failed
  gate's log in a closed block, ANSI codes removed. Older logs without a heading also stay in this block.
  Turn and gate attempt labels count rounds across linked passes. The stored round in a destination link stays
  local to the pass. Only legacy history can have automatic fix or polish rows and their worker responses.
  Each turn opens to the summary, findings by severity, tests with proofs, route and agent chat link.
  Only the newest or running row is open at first. The user's choices stay when new data comes.
  A Details panel shows the latest run and its open findings. The current stage of a paused run shows a pause icon, not a spinner. A chat panel shows, at the end of a
  stage chat while its turn is open on a running run that is not paused: "The pipeline goes on after this
  turn. To stop it, use Pause on the Pipeline tab."
- Destination links: `workspaceDestinationHref` in the workspaces web contract builds a link to an existing
  tab on the current workspace or chat route. For example,
  `#/workspaces/<workspace>/chats/<chat>?pane=pipeline&run=<execution>&turn=<turn>` opens that execution and
  turn, including an earlier run in another workspace. Add `finding=<one-based position>` to select the finding's
  containing turn (findings have no independent id), or `gate=<stage name>` with optional `round=<one-based
  round>` to select its Gates row and available output. A round link is available only for the newest recorded
  round of that stage; older rounds offer the containing run instead. `chatId` is optional; without it the
  workspace's normal middle chat remains the destination. Unknown tabs, runs, turns, findings, and gates do not fall back to the
  latest result. The containing run or Pipeline tab is offered as a link when the requested detail is unavailable.
- CLI: `pi-spore pipeline list <workspace>`, `pipeline start <workspace> <pipeline> (--brief <text> | --brief-file
  <path>) [--name <text>]`, `pipeline runs <workspace>`, `pipeline show <run>` (both print the name when set),
  `pipeline cancel <run>`, `pipeline retry <run>`.
- Other modules use `PipelinesKey`: `start(workspaceId, { pipeline, brief, name?, askingAgentId?, workerModel? })` does what
  the start route does; `workerModel` sets the worker stage's model for that run only (column `worker_model`), so
  that run never asks about the local implementer. `start` and `requireModel(model)` refuse a model Pi's list lacks
  (400 `unknown_model`; `spore/auto` always passes); the runs module calls `requireModel` for a lane model.
  `afterRunEnded(listener)` runs for every run that ends, inside the transaction that ends it. The `usage` module
  uses it to record outcomes (section 11a). `onChange(listener)` runs with the workspace id whenever its runs
  change, as the topic does; the runs module uses it to show a lane's `blocked`. `runsOf(workspaceId)` returns the
  workspace's runs, newest first, as `GET /api/pipelines/workspaces/:id/runs` does.
- Not built yet: tiers other than `route`, a brief preset from the card and moving
  the card when a run passes.

## 9. Runs and lanes

See [ADR 0007](decisions/0007-coordinator-runs.md), [ADR 0008](decisions/0008-questions-up-the-chain.md),
[ADR 0014](decisions/0014-lane-model-approval.md), [ADR 0017](decisions/0017-integration-branch.md),
[ADR 0150](decisions/0150-run-worktree-and-green-merges.md), [ADR 0151](decisions/0151-run-cancel-handover-and-pr-approval.md),
[ADR 0154](decisions/0154-coordinator-adds-cards.md), [ADR 0157](decisions/0157-finished-run-follows-the-active-chat.md), and
[ADR 0165](decisions/0165-finished-run-pushes-each-merge.md), [ADR 0180](decisions/0180-lanes-name-their-card.md),
[ADR 0182](decisions/0182-revise-lane-moves-a-lane-to-a-new-model.md), and
[ADR 0183](decisions/0183-decline-a-lane.md). Requirements R7, R4.8.

The `runs` module (not core, requires `projects`, `workspaces`, `agents`, `artifacts`, `attention`, `actions`,
`pipelines`) owns `runs_runs`, `runs_lanes`, and `runs_questions`. The bridge requires it.

- **Start.** `POST /api/runs` `{ projectId, name, base?, gates?, settings? }` needs a provider with `integrate` (else 422
  `not_supported`). `base` defaults to the main copy's current line; `gates` to `check` and `test`. It creates
  `run/<slug>-<last 6 of the run id>` at the base, the **run workspace** on it (isolation `existing`, with the base
  stored, so its PR tab targets the base), and its orchestrator chat. That chat is the coordinator. `settings` is
  the run's settings override (section 13); the run workspace and every lane workspace get it, with source `run`.
- **Coordinator.** A launch hook gives a `worker`-kind chat in a run workspace `PI_SPORE_RUN_ROLE=coordinator` and
  the allowlist `read,grep,find,ls,request_human_input,ask_project_agent,update_tasks,artifacts_list,artifacts_read,artifacts_write,
  kanban_list_cards,kanban_read_card,kanban_add_card,start_lane,revise_lane,recheck_gate,run_deferred_gates,merge_lane,decline_lane,
  answer_lane,review_task_pr,open_run_pr,run_status,start_helper`: no write or shell tools, and no `subagent` (ADR 0194, ADR 0265). Its token is not read-only, so it writes artifacts and calls the
  run routes. The hook also gives `role: "coordinator"` (`LaunchContext.role`, ADR 0181), so the coordinator starts
  on `subagents.agentOverrides.coordinator`, else `orchestrator`, else Pi's default. The chat row's role stays
  `orchestrator`. Every agent in a lane workspace gets `PI_SPORE_RUN_ROLE=lane`.
  For a planner-approved card start targeting the run, the bridge uses the current `runs_runs.coordinator_agent_id`
  for delegated notices. Coordinator reports, failures, blocks and Home filings can wake the planner with the run
  ID; lane traffic and routine coordinator turns stay here. A handover is a continuation; cancellation ends the
  enrollment (section 12).
- **Follow-up cards** (ADR 0154). The coordinator adds a card for follow-up work out of the lanes' scope; it never
  changes or starts one. A card added from a run workspace goes to `backlog` with the label
  `from-run:<slug of the run name, up to 31 characters>`; the bridge sets both. A card change or start from a run
  workspace answers 403 `run_coordinator`. Lane agents keep all five card tools.
- **Lane cards** (ADR 0180). `start_lane` takes an optional `cardId`: the card the lane does, one at most. The lane
  stores it in `runs_lanes.card_id` and shows it as `cardId`. Runs does not require kanban: kanban sets a card
  linker with `RunsKey.setCardLinker`, and `startLane` calls it inside the transaction that stores the lane, so a
  refusal rolls the lane back. Without a linker a `cardId` answers 422 `cards_not_supported`. A card another lane of
  the run names answers 409 `card_in_lane`. The linker returns the card's labels: with no `bugFix` in the request,
  a card labeled `bug` makes the lane a bug fix (ADR 0206). The lane stores `bug_fix` and passes it to each
  pipeline run it starts. On revision, `previousRunId` carries the lane's last test manifest forward, including
  regression proofs, even if the worker reports no new tests. Kanban's checks and the move are in section 12.
  `revise_lane` keeps the card; a cancelled, failed, or declined lane leaves it where it is.
- **Lanes.** `start_lane` takes a brief that is an artifact of the run workspace (404 `brief_not_found`), a wave
  (1 or more), lane ids it depends on (400 `bad_depends_on`), a pipeline (`pr-conflict` for conflict briefs,
  otherwise `default`), and a model.
  - Model (R4.8, ADR 0014): no model, or one whose tier (ADR 0023) is not above the worker role default's, makes
    the lane `waiting`. A higher tier files a `lane-model` approval for the coordinator and the lane is `approval`.
    Approve makes it `waiting`; decline makes it `declined`. A missing role default or tier is an error that names it.
  - Job `runs.lane`, keyed by the lane: `ready` waits until every lane of a lower wave and every lane it depends on
    is `merged` (`declined` lanes do not block), then creates the lane workspace (`new`, base the run line);
    `launch` starts the pipeline with `PipelinesKey.start` (the coordinator is the asking chat, the lane model the
    worker model); `await` waits; `report` writes the lane diff to `runs/<run>/lanes/<lane>.diff` in the run
    workspace and delivers it to the coordinator, or delivers the failure.
  - `afterRunEnded` moves the lane to `passed`, `changes_requested` or `failed` in the pipeline's own transaction.
  - `revise_lane` sends a `passed`, `failed` or `changes_requested` lane back with a new brief (409
    `lane_not_revisable` otherwise). A verified PR conflict lane refuses revisions. `launch` links the lane's
    last pass as `previousRunId` and starts the lane's original pipeline. Worker reuse does not select a
    different pipeline. Matching definitions can reuse an open worker. A deleted or closed worker means a
    fresh worker. Reviewers are always fresh. The lane job tells the coordinator to use
    `revise_lane` or `decline_lane` for requested changes, not the workspace pipeline tools.
  - `revise_lane` with a `model` moves the lane to that model (ADR 0182). The model gets the same checks as a new
    lane's: 400 `unknown_model` when Pi cannot run it, and a `lane-model` approval for a higher tier, with the lane
    in `approval` (approve makes it `starting`; decline makes it `failed`, keeps its model, and tells the
    coordinator). The revise stores the model in `runs_lanes.new_model`. `launch` sees it, skips the reuse, and
    runs the lane's own pipeline from the first stage with a fresh worker on that model, in the same workspace.
    The commit that marks the lane `running` moves `new_model` into `model`. The coordinator is told.
  - `decline_lane { laneId, reason }` (bridge `POST /api/bridge/lanes/decline`) and the user's
    `POST /api/runs/:id/lanes/:laneId/decline` `{ reason }` (the Runs page's Decline button) drop a lane that will not
    merge (ADR 0183). Only a `waiting`, `passed`, `changes_requested` or `failed` lane (409 `lane_not_declinable` naming the state). The
    lane becomes `declined` with the reason as its message, its waiting `runs.lane` job is cancelled, and waiting
    lanes wake. Nothing is merged or deleted. A user decline tells the coordinator. A decline that leaves a `running`
    run with every lane `merged` or `declined`, one merged, tells the coordinator to call `open_run_pr`.
  - States: `approval`, `waiting`, `starting`, `running`, `passed`, `changes_requested`, `failed`, `declined`,
    `merging`, `merged`, `cancelled`.
- **Merge** (ADR 0150, ADR 0265). `merge_lane` takes a `passed` lane, or a `changes_requested` or `failed` lane whose review
  disagreement or completed nonzero local-only diagnostic is validly accepted with `explanation` / `diagnosticNotes`
  via `PipelinesKey.acceptLaneReview` (409 `lane_not_mergeable` otherwise). For a passed lane with reviewers,
  verify independent approval of the clean final comparison, proofs and all declared checks. Merge the reviewed
  commit by ID. A custom lane need not duplicate `check` and `test` locally: the run gates still apply on the
  merged tree. Accepting a dispute or diagnostic and certifying a PR still require full review and gate coverage.
  The lane becomes `merging` and starts job `runs.merge`, keyed by the run, so merges go one at a time.
  `merge` aborts any merge a restart left, then merges into the run worktree without a commit. A lane that adds
  nothing (an empty `integrate.diff`) is not merged: the lane goes back to its prior state with the message
  `empty lane: its branch adds no commits`, and the coordinator is told that its worker may have left work
  uncommitted (ADR 0195). `finish` still skips the commit when the diff is empty, because then a restart already made
  it. A conflict aborts, restores the prior lane state, and sends the files to the coordinator. When the merge changes a file named `package.json` or
  `package-lock.json` (any folder, also a rename's old name, or a staged list over 500 files) and the project has a
  `setup` action, `setup` runs first on the merged tree: the run worktree installed its dependencies once, when it
  was made, so a lane that adds a package would fail `check`. The checkpoint keeps a `setup` flag, so a restart
  resumes at the same action and never runs `setup` twice. A red `setup` ends the merge like a red gate
  (`gate setup failed`). A rejected merge keeps what `setup` installed until a later merge installs again.
  `gate` runs each run gate on the merged tree through
  `ActionsKey.start` with a key per merge job and attempt. `finish` commits when all passed (`merged`, wakes waiting
  lanes); on a red gate it writes the diff to `runs/<run>/lanes/<lane>-gates.diff`, aborts, puts the lane back to
  its prior state, and sends the diff path and the last 4 KiB of the log. The run line only holds merges whose gates passed.
  When every lane is `merged` or `declined`, the coordinator of a `running` run is told to call `open_run_pr`. In a
  `finished` run with a delegated PR the merge stays local until review and user confirmation (section 11e).
  Otherwise `finish` pushes the run line after the commit with the VCS `publish` push, never forced, so the
  open PR shows the merge (ADR 0165). The message says so and never names `open_run_pr`. A failed push leaves the
  lane `merged`, and the message gives the error and says the PR does not show the merge.
  For a PR conflict lane, the coordinator gets both reviewed comparisons. Recheck the PR, owner and lane before
  merging the reviewed commit by ID, not the movable lane branch. After green gates, require the original run
  tip, only that lane as `MERGE_HEAD`, its exact tree in the index and no other edits. Checkpoint this before
  committing. Verify the integration commit's parents and tree. When automatic updates are allowed, push that
  exact commit by ID, including on restart.
  Each step keeps its name in memory, as the lane's `mergeStep`: `merging`, `gate <action>` (also `gate setup`),
  `committing`, `pushing`.
  The Runs panel chip reads `Merging: <step>`. `publish` also sets the coordinator's working label under source `runs`,
  `Merging lane "<name>": <step>` (no step yet after a restart), and clears it, and the step, in the publish that ends
  the merge (merged, conflict, red gate, cancel). A handover clears the old coordinator's label.
- **Run states.** `running`, `cancelled`, or `finished` (its PR opened).
- **Cancel.** `POST /api/runs/:id/cancel` (user token) ends a run. In one transaction the run becomes `cancelled`,
  every lane not `merged` becomes `cancelled`, the `runs.lane` and `runs.merge` jobs are cancelled, each lane's
  pipeline run stops through `PipelinesKey.stop`, and the pending deliveries of the coordinator and every lane agent
  are dropped (`AgentsKey.dropDeliveries`). Then a running gate action is cancelled, the coordinator and every lane
  agent stop (`AgentsKey.stop`, as archiving does), and any merge in the run worktree aborts, so the tree is clean.
  The `merge` and `finish` steps check the lane again after their git work and abort if it was cancelled meanwhile.
  It deletes nothing: lane workspaces, branches, the run line, and artifacts stay. It never merges, pushes, or opens
  a PR. A second cancel answers the run. The lane tools answer 409 `run_cancelled` for a cancelled run.
- **New coordinator** (ADR 0030, ADR 0157). `AgentsKey.afterWorkerChange` runs when a worker chat becomes a
  workspace's active one (a new chat, an older one activated, or one `activeWorker` creates). For a `running` or
  `finished` run whose workspace it is, that chat becomes the coordinator, and in one transaction it gets a handover
  first (the run name, line, and base; whether its PR is open; every lane with its wave, state, brief, and diff path;
  the open lane questions), then the old chat's pending
  deliveries, in order (`AgentsKey.moveDeliveries`), except chat-bound consultation answers (section 11b).
  Job commits read the coordinator again, so a report never goes
  to the old chat. The launch hook gives the new chat the coordinator role, as it keys on the workspace.
- **Run PR** (ADR 0100, ADR 0130). `open_run_pr { title, body }` (bridge `POST /api/bridge/coordinator/pr`) needs
  every lane `merged` or `declined` and one `merged` (409 `run_not_finished` with the reason), no open request (409
  `run_pr_asked`), a run that is not `finished` (409 `run_finished`), and a run workspace with no uncommitted files
  (409 `uncommitted_changes`, which names them; gitignored files do not count). A run's gates run on the merged tree
  in that workspace and only the merge is committed, so what a gate's tool changed there stays behind, and the
  coordinator cannot commit it. The check runs when the coordinator asks, not when the user approves, and pi-spore
  never commits, stages, or reverts those files itself. The refusals run again when it files, so a cancel or a second
  request in between leaves one approval and no orphan. It files a `run-pr` approval with the title, body, base,
  head (the run line), trusted server `evidence` (when available), and separate `declinedLanes` (`{ id, name, reason }`,
  kept outside `approval.reason` and `evidence`); the tool ends the turn. On approve, where the user may edit the title
  and body only (422 `approval_run_changed`, including any edit to `evidence` or `declinedLanes`), the runs module opens
  the PR through
  the opener the github-pr module sets with `RunsKey.setPrOpener`, the same path as the PR tab's publish, and the run
  becomes `finished`.
  Without that module the approve is 409 `pr_not_supported` and the approval stays open. The outcome or the
  decline note goes to the coordinator. No agent runs `gh`. Only a delegated task PR can have a conditional
  server merge for a run (section 11e). Later merges into the finished run are pushed to that PR (see Merge), except for a delegated task
  PR. There the coordinator gets a pending-update notice instead (section 11e).
- **Questions** (R7.5, R7.6, ADR 0008). `ask_coordinator` from a lane agent inserts a `runs_questions` row and
  delivers it to the coordinator in one transaction (403 `not_in_lane` outside a lane). The coordinator answers
  with `answer_lane` from the spec, consulting the Project Agent first for routine gaps and asking the user
  directly for known user-only decisions (section 11b). The answer is stored and
  delivered to the asking agent in one transaction (404 `question_not_found`, 409 `question_answered`). The bridge
  refuses `request_human_input` from a lane with 409 `ask_coordinator`. There is no lane-to-lane route.
- **Blocked lanes.** A lane's pipeline run that blocks tells the coordinator once per new error (section 8). The lane
  view carries `pipelineRunId` and the pipeline's `blocked` text; it is not a lane state. `PipelinesKey.onChange`
  republishes `runs:list` when a lane's pipeline changes, so the block shows and clears live.
  If `launch` fails before the pipeline starts, the lane stays `starting` with safe `blocked` guidance in
  the view and `run_status`. Only the view adds `launchJobId`. A revision's prior pipeline is not current.
  Launch opts into `parkOnFailure` (section 6). Runs records the job ID and attempt in `runs_lanes.launch_notice`
  and enqueues one continuation to the current coordinator in the same transaction. Restart, coordinator
  handover and explicit Retry catch up any missing notice, including for older waits. Retry cannot clear
  a failure while its notice still cannot be queued. This applies to running and finished runs, not cancelled runs
  ([ADR 0261](decisions/0261-park-failed-lane-launches.md)).
- **Status** (`run_status`). `RunsKey.status` (bridge `GET /api/bridge/run-status/:id`) returns the run's state and
  each lane: id, name, wave, state, workspace name, the pipeline's current stage and round, `blocked`, the last
  message, and the diff path once it has one. Only an agent in the run workspace or in one of its lanes' may call
  it (403 `not_in_run`), read-only chats too. The coordinator and lane agents have the tool. The coordinator's rules
  say to check it before calling a lane lost, and after a user message that names a lane.
- Bridge routes: `POST /api/bridge/lanes`, `/lanes/revise`, `/lanes/decline`, `/lanes/merge`, `/coordinator/answers`, `/coordinator/pr` (not for
  read-only callers), `/coordinator/questions` (lane reviewers too), and `GET /run-status/:id`. The runs module
  checks who may call each.
- Routes: `GET /api/runs?projectId=`, `GET /api/runs/:id` (with lanes and open questions), `POST /api/runs`,
  `POST /api/runs/:id/cancel`. `RunsKey.create` does the same as `POST /api/runs` for other modules, with an
  optional coordinator model; kanban starts runs from cards with it (section 12). Topic `runs:list` sends
  `{ type: "runs", runs }` on subscribe and after every change. `RunsKey.onChange(listener)` runs after each of
  those publishes; a throw is logged and the other listeners still run.
- Web: a Runs page (`#/runs`, under More) with a start form and every run's state and lanes by wave, and a run panel
  on a run workspace (the same card) or a lane workspace (a link to its run). A blocked lane shows `Blocked`, the
  error, and Retry, which calls the pipeline's retry route. A blocked launch instead shows `Launch blocked`
  and Retry posts to `/api/jobs/:launchJobId/retry`. A running run's card has Cancel, with
  a confirm that names what stops. Home shows a `run-pr` approval with the head and base and an editable title and
  body. The body shows as rendered Markdown, with Preview and Edit buttons.
- **Work tab.** The runs module registers the default workspace view with `addTab`. It shares the Run tab's
  feeds and timed activity. A coordinator shows lanes by wave and counts merged lanes. The pipeline beside
  each lane and the progress inside a lane workspace start from that lane's `pipelineRunId`. An ordinary
  workspace shows the active or latest pipeline. Work and Pipeline use the original name or, if unnamed, the
  original pipeline ID. Even when a lane points to an earlier linked pass, Work shows the latest pass in that
  history (section 8). It shows total elapsed time, revisions, the current correction, outstanding findings
  by severity, team status and progress by stage group. Review history folds away and links to the individual
  passes and verdicts.
  No execution means no predicted stages. The Run and Pipeline tabs offer the context picker, logs and controls.
  Work opens stage transcripts with `pane=inspect:<agent>` on the source path. On a phone this replaces the
  Work sheet. The chat pane reads the stage directly from `GET /api/agents/:id`, even for an archived lane,
  and uses the stage's workspace for file links. Inspection does not start a source chat or mount a composer,
  action menu, dialogs or contributed chat panels. It skips the explicit seen request on reply completion,
  but the normal `agent-recent:<id>` snapshot still marks the last reply seen on Home when opening or reconnecting.
  Return and Back restore the source chat through the normal draft and reading state. Regular stage links
  retain the chat's permissions. Lane questions link directly to the asking chat because it need not be a stage.
- **Run tab.** This read-only workspace tab follows `runs:list` and `pipelines:<workspace>` for the open
  workspace and the selected coordinator's lane workspaces. It defaults to the workspace's coordinator run,
  a starting lane's parent run, or the active or latest local pipeline. The selector also offers the parent and earlier
  local executions. An explicit choice lasts while the tab stays mounted in this workspace.
  - Activity orders run, lane, lane question and execution creation, turn reports (including verdicts and
    fixes), and execution ends by their recorded times, breaking ties by event kind and source id. The tab
    keeps observed questions and completed work across snapshots. Only a lane's observed `pipelineRunId` in
    its workspace connects an attempt to that lane. Earlier attempts not seen here may be missing.
  - The topics are snapshots, not a history. `runs:list` has only open questions. Stage question and answer
    times are on the bridge responses, not on the pipeline topic. A question disappearing is not a dated
    decision. Gate rounds, merge steps and the PR-opened state have no event times here either.
  - Agents shows the current coordinator, lanes by wave, the current execution's latest turn per agent and
    latest gate rounds. A blocking finding is a review result, not a blocked job. Links open existing chats,
    Changes, Pipeline targets (section 8) or Home. Only a failed gate with a log offers an output link.
  - `RunViewKey.setGraph` lets `agent-graph` offer a third view for the selected context (section 11g). It
    receives the same statuses, current lane executions and destinations as the lists. Changing context or
    losing parallel relationships while viewing Graph returns to Activity.
- CLI: `pi-spore run start <project> <name> [--base <line>] [--gate <action>]...`, `run list [--project <id>]`,
  `run show <run>`, `run cancel <run>`.

## 10. Model routing

See [ADR 0009](decisions/0009-model-routing.md), [ADR 0010](decisions/0010-local-model-queue.md),
[ADR 0023](decisions/0023-model-tiers.md), [ADR 0024](decisions/0024-routing-thresholds.md),
[ADR 0141](decisions/0141-router-ladders.md), [ADR 0144](decisions/0144-routing-calibration.md),
[ADR 0213](decisions/0213-router-reads-measured-local-speed.md), [ADR 0217](decisions/0217-validate-the-selected-route.md),
[ADR 0255](decisions/0255-route-by-remaining-judgment.md) and
[ADR 0256](decisions/0256-reviewed-local-implementation.md).

- `pi-extensions/router/` (package `@pi-spore/router`) registers the virtual model `spore/auto` with
  `pi.registerVirtualModel`. pi-spore agents load it with one more `-e` (section 2). Plain `pi` loads it with
  `pi -e <repo>/pi-extensions/router` or by adding the folder to Pi's `packages`.
- **Pipeline routing.** The server calls `routeStage` with the stage brief, adding the independent review
  role for review. It uses the built-in pi-ai classifier and environment authentication, not a Pi process.
  Missing custom classifiers or credentials count as classifier failure. The estimate uses the task and named
  files. `Router.initial` and `planStates` share the rules below. Each ladder rung can name `runtime` (Pi by
  default). Native candidates require both a runtime on the rung and permission on the stage. A native-only
  stage needs no Pi catalog. A stage allowing Pi can still run locally even if all cloud rungs are native.
  The server checks Pi input and thinking support, or the native executable, login
  setup and applicable skill. Native adapters confirm the actual model and effort at startup before work.
  Full plans are skipped. Only with both explicit `runtimes` and configured ladders can preflight failure try
  another authorized candidate. A bad pin, exhaustion or failed startup stops work. No retry on a new runtime.
  Native Codex uses the existing Codex window regardless of plan label. The supported ACP exchange does
  not establish an Antigravity allowance. We have no verified `agy usage --json` contract for account scope,
  utilization, freshness and resets. Do not poll it or infer usage from a Pi pilot, Google AI Ultra or a
  matching plan label. Report unknown as room.
- Cloud Pi stages launch on the physical model. Only a local selection uses `spore/auto` to enforce an exact
  `PI_SPORE_LOCAL_PIN` from the open turn. The extension checks the real prompt budget, target, task grant,
  queue, health and lock without classifying again or escalating. The pin binds both local rungs to the same
  open turn through answers and retries. On resume, Pi must still select `spore/auto`. The latest saved
  `spore/auto` state on the active branch must match the pinned local model, thinking level, rung and turn.
  A local worker grant cannot be reused for corrections. Stateless direct calls (compaction or extension
  requests) use the stage pin and lease, not fresh task admission. A previous
  physical model or thinking level must match the pin when supplied. A changed target or failed check
  stops work. Plain Pi routing ignores non-Pi rungs.
- On every request the Pi extension checks the whole settings file. Invalid settings and forbidden routes still stop the
  request. A missing ladder model or an unsupported thinking level on a rung or local target gives a chat warning and
  a reason on any decision record, with the setting path (such as `router.ladders[2].rungs[1].thinking`). A missing
  local target is ineligible. Catalog warnings do not change the choice.
- Before starting a local target or returning a route, the router checks the chosen model and thinking level against
  Pi's catalog (`getSupportedThinkingLevels`). This includes pinned, retry, direct, escalation and fallback requests.
  If the model is missing or the level unsupported, the request ends with that error, not a different route or level.
- Ladders (ADR 0141): `router.ladders` lists plans in order (default `claude`, `codex`, `openrouter`). Each plan has
  three rungs, cheapest first, and each rung has a model and a thinking level. The router sends the entry's level,
  never the level the user picked for `spore/auto`. Rung 1 and eligible rung 2 tasks try the local target first.
  The router never routes to a model of tier `top` (Fable) or to `spore/auto`.
- The pipelines launch hook gives `PI_SPORE_REVIEWED_TASK` only to the stage worker on an open, fresh task
  turn. The run's stored definition must require a downstream reviewer or adversarial reviewer, both `check` and
  `test` gates and, on bug fixes, `fail_first = "artifact"`. The separate PR-only policy does not apply here.
  Agents discard inherited stage role and task values. The router
  matches the launch value to the turn id on a new worker request. A heading or worker role alone grants nothing.
- On a session's first request (no router state yet, or a state from before ADR 0141):
  1. Estimate tokens at about 4 characters per token: the conversation so far (system prompt and brief) plus the
     size of every existing file the brief names. Add Pi's image token estimate for attachments.
  2. Ask the classifier (`router.classifier`, default `openrouter/~typesafe/jev-latest`) six choice questions in
     one call. Use the last user text, or for `PI_SPORE_STAGE_ROLE=worker` the brief after the heading, without
     reporting instructions or handoff notes. The estimate still counts the whole message. Missing worker heading,
     blank task or more than 16,000 characters of task text means rung 3 rather than scoring a fragment.
  3. Pick the rung from the good-answer probabilities, in this order:
     - Rung 3 for classifier failure, estimate above `router.large`, `bounded` (finite scope and checkable end) or
       `explicit` (clear requirements and necessary reference evidence) below `router.threshold`, or `design`
       (settled decisions without difficult novel reasoning) below `router.heavyThreshold`. Architecture choices,
       original mockups, independent fidelity judgment and uncertainty about necessary references belong here.
     - Otherwise rung 2 if `visual` (nonvisual) or `foundational` (small, familiar, non-infrastructure work) falls
       below `router.heavyThreshold`. A large fixed migration, specified infrastructure or adaptation of a named
       existing component or available approved mockup can qualify.
     - Otherwise rung 1 if `straightforward` reaches `router.threshold` (`router.pressureThreshold` under pressure),
       else rung 2. No exploration draw changes the rung.
     - Only for authorized rung 2 tasks, ask `inputs` in a separate call: text only, images required (including
       screenshot checks), or insufficient evidence. Require text or image confidence at `router.threshold` or
       above and verify every declared reference. Use one plain workspace-relative path per line:
       `Component: src/Row.tsx`, `Approved mockup: art/row.png` or `Reference: docs/spec.md`. Visual adaptation
       needs a component source or approved mockup image, not just a file to edit. Require readable, nonempty
       regular files counted in the estimate, without symlinks or traversal. Check metadata, not file contents.
       Missing or uncertain evidence means rung 3.
  4. Pick the plan: the first ladder plan that is not full. A plan with no fresh numbers counts as having room; the
     reason says "usage unknown". A `google-ai-ultra/…` rung uses the shared allowance regardless of the ladder's
     name. A different provider never draws on that allowance, even on the same ladder. If every plan is full and
     local cannot take the task, the route is `wait`: the request ends with an error naming the first known window
     reset if available. No state is stored, so the next message routes again.
  5. Try local on rung 1 and on rung 2 with the task authorization above. For rung 2 require catalog
     support for text and, when required by the brief, declared images or attachments, image input. The estimate
     must fit the first catalog target's budget (default 50% of its context) and the queue must be short (below).
     Otherwise use the chosen rung's cloud model.
  6. First-token check (ADR 0213): the router reads `~/.pi-spore/router-stats.json`. The local target's cold prefill
     speed is its tokens ÷ its seconds, and the estimate ÷ that speed is the expected first-token time. Over
     `router.localMaxFirstTokenSeconds` (0 = no limit), the local target is passed over like one over its budget, and
     the reason says so. The router ignores the measurement, and decides as before, when
     the file does not exist, is older than 60 minutes, or has fewer than 10 cold calls for the model. A file that
     does not parse adds the reason `router stats ignored: <error>` and never sends the task to rung 3. The router
     only reads the file.
  7. Store the choice (rung, plan, model, thinking level) as router state on the session branch. Later requests stay
     on it, to keep the prompt cache. Outside pinned stages, direct requests use the last physical model and
     level. If its level is missing, take only the level from the Pi rung 1 fallback. A new worker brief on
     an unpinned local session is classified again without authorization.
     Local rung 2 stores the authorized turn id. A different launch grant, a new user message without a brief
     or an image the pinned model cannot inspect escalates to cloud rung 3.
- Except for pinned stages, on any rung below 3 a context overflow or the second failed request in a row moves
  the session up one rung, on the first plan with room. A `queue_wait_timeout` error (Strata busy, spike Q3) does not
  count as a failure. Rung 3 does not escalate.
- Outside pinned stages, an internal router error uses the first Pi entry on rung 3, pins the session there,
  records `kind: "error"` with the message and shows a warning. Direct requests without a previous model use
  the first Pi entry on rung 1. A missing Pi rung stops the request. If the fallback rung includes freshly
  exhausted Ultra, both paths use the first Pi plan with room instead, or wait ([ADR 0266](decisions/0266-google-ultra-allowance.md)).
- Every decision is appended to `~/.pi-spore/usage/routing.jsonl`: time, kind (`initial`, `escalation`, `error`),
  route (`local`, `cloud`, `wait`; old lines may say `spill`), rung, plan, model, thinking level, reasons, Jev's
  probabilities (including `textInputs` and `imageInputs` when asked), the estimate and budget, `threshold` and
  `heavyThreshold`, historical `explore`, `measured` (the local target's model, the stats time, the calls,
  `prefillTps`, and `firstTokenSeconds`, or `ignored` with the
  reason; absent when there is no stats file), the plan windows it saw, and the session id, file, and folder. Inside
  pi-spore it also has the agent and workspace ids. The chat shows
  each decision as a notice (`spore/auto: rung 2 claude → <model> (high) (...)`), which is live only. A new `info`
  notice replaces earlier `info` notices, so one shows; `warning` and `error` notices stay, up to 5. A notice with
  the same level and text as one shown replaces it at the newest place, so a repeated warning shows once. The model
  picker keeps **Auto** as the selection. It shows the last reply’s physical model separately, with effort only
  when Pi recorded it on that assistant message. This survives reloads and reconnects.
- Local targets are a list in settings: `{ model, thinking, contextWindow, budget, concurrency, healthUrl? }`.
  Default: Strata `strata/qwen3.8-flash-next-unsloth-ud-iq2_xs`, level `high`, 131072 tokens, budget 0.5,
  concurrency 1, health URL `http://127.0.0.1:8080/health`. A second local server is one more entry.
- Queue (ADR 0010, 0141): a session routed local takes a slot through a lock file,
  `$XDG_RUNTIME_DIR/pi-spore/<target>.<n>.lock`, one per slot up to `concurrency`. The file holds the pid; a lock of a
  dead process is taken over. A busy target makes the request wait, with a "Waiting for <model>" status and notice,
  and a wait file `<target>.wait.<pid>.lock` that other sessions count. When every slot is busy and
  `router.maxQueued` sessions already wait, a new task uses its rung's cloud model instead. Wait
  files of dead processes do not count. In pi-spore the agents module forwards the status (key `pi-spore-router`) as
  the agent view's `routerStatus`, cleared when the run settles or the process exits. The workspace list and Home's
  running list show it (tone `warn`) while the agent is busy (R4.5). The slot is held for the agent run and freed on
  `agent_settled`, on session shutdown, and on escalation. The same files work in pi-spore and in plain `pi`.
  Without `XDG_RUNTIME_DIR` the router cannot lock, so new tasks go to the cloud.
- Starting a local target: before the first local request of a run, the router emits `pi-spore:local-route` on
  `pi.events` with `{ provider, modelId, ctx, wait(promise) }`. The extension that runs the target starts it and passes
  its "ready" promise to `wait`; the router awaits it. The user's `strata-model.ts` does this for Strata. Then the
  router checks `healthUrl`. A failure frees the slot; a new task goes to its rung's cloud model, a pinned session
  escalates. The router never starts or stops a server itself.
- Usage pressure (R4.10): the router reads the plan snapshots (section 11a). If the chosen plan has a fresh weekly
  window above 75% or a 5-hour window at 100%, it lowers the straightforward bar only.
- Pipelines use the router through `tier = "route"`, the built-in default's implement stage (section 8, R4.9). A
  worker pinned to a cloud model under usage pressure gets the `pipeline-local-implementer` approval (section 8,
  R4.10).

### Router settings

In `~/.pi-spore/settings.json` (or `$PI_SPORE_HOME/settings.json`), read by the extension on each request. Built-in
defaults apply to every key left out. Unknown `router` keys and wrong values are an error that ends the request.

```json
{
  "router": {
    "classifier": "openrouter/~typesafe/jev-latest",
    "ladders": [
      { "plan": "claude", "rungs": [
        { "model": "claude-bridge/claude-haiku-5-5", "thinking": "high" },
        { "model": "claude-bridge/claude-sonnet-5-5", "thinking": "high" },
        { "model": "claude-bridge/claude-opus-5-5", "thinking": "high" } ] },
      { "plan": "codex", "rungs": [
        { "model": "openai/gpt-6-luna", "thinking": "xhigh" },
        { "model": "openai/gpt-6.1-sol", "thinking": "high" },
        { "model": "openai/gpt-6-astra", "thinking": "high" } ] },
      { "plan": "openrouter", "rungs": [
        { "model": "openrouter/openai/gpt-6-luna", "thinking": "xhigh" },
        { "model": "openrouter/deepseek/deepseek-v4.1-flash-1017", "thinking": "high" },
        { "model": "openrouter/openai/gpt-6.1-sol", "thinking": "high" } ] }
    ],
    "localTargets": [
      { "model": "strata/qwen3.8-flash-next-unsloth-ud-iq2_xs", "thinking": "high", "contextWindow": 131072,
        "budget": 0.5, "concurrency": 1, "healthUrl": "http://127.0.0.1:8080/health" }
    ],
    "threshold": 0.7,
    "heavyThreshold": 0.7,
    "large": 100000,
    "maxQueued": 1,
    "localMaxFirstTokenSeconds": 120,
    "explore": 0,
    "pressureThreshold": 0.55,
    "pressure": { "weekly": 0.75, "fiveHour": 1 },
    "usageMaxAgeMinutes": 60,
    "plans": { "claude-bridge": "claude", "anthropic": "claude", "openai": "codex", "openai-codex": "codex" }
  },
  "tiers": { "llama-cpp/qwen3.8-27b-m": "local" }
}
```

- `ladders` replaces the whole default list when set. A ladder's `plan` names its usage file
  (`~/.pi-spore/usage/<plan>.json`) except for Ultra. OpenRouter sends no plan window, so its plan always has room.
  To opt in to Ultra routing after login, include a three-rung ladder using `google-ai-ultra/<model-id>` from
  Pi's catalog with supported thinking levels. Keep the other ladders you want in order, for example `codex`,
  your Ultra ladder, `openrouter`. The last can incur per-token charges. No ladder is added on sign-in.
- `router.cloud` and `router.spill` are gone (ADR 0141). Either key is an error that names `router.ladders`.
- The Settings page shows each top-level `router` key as `router.<name>`, and `tiers` as one row, with the value
  the router uses. The source is `global` when the file sets the key, else `default`; `pressure`, `plans`, and
  `tiers` merge with the defaults, so any value in the file makes them `global`. The `tiers` row shows the merged
  list, without removed entries. The projects module reads them
  with the router's `routerSettingEntries`. A bad router key answers 422 `bad_settings` with the parser's message,
  which names the key and the file. A catalog mismatch does not stop the page from showing the saved values.
  Settings checks thinking against Pi when saving a ladder or local target list (section 13). These keys are read
  only from `settings.json`, never from `config.toml` (R17.3).
- `threshold` is the normal bar for bounded, explicit and straightforward. `heavyThreshold` is the fixed bar for
  visual, design and foundational. `large` is the rung-3 token estimate, `maxQueued` the most sessions that may
  wait for a busy local target, and
  `localMaxFirstTokenSeconds` the longest expected wait for the local target's first token (whole seconds, 0 = no
  limit).
- `explore` (0 to 1, default 0) is read for compatibility and no longer changes routing. pi-spore never changes
  a bar by itself. The calibration report (section 11a) only suggests a `threshold`. The user sets it by hand, or with the confirmed
  button on the Usage page. Its outcomes come from pipeline runs: lanes, and
  workspace slices that the orchestrator starts with `start_pipeline` (ADR 0162).
- `plans` maps a provider to the subscription plan it draws on, for pipeline pressure checks (section 8). `tiers`
  entries are added to the built-in tier list, `local < light < medium < heavy < top` (ADR 0023, 0141). A `null`
  value removes a built-in entry (`"strata/...": null`); a `null` for a model with no built-in tier does nothing.
  Removing the tier of a model that `router.localTargets` or `router.ladders` uses is an error that names the setting
  and the model. A role default whose tier is removed fails where it is used, with `tierOf`'s error.
- Neither trusted server discovery nor retiring the provider workflow changes `localTargets` or `tiers`.

## 11a. Usage module

See [ADR 0022](decisions/0022-usage-tracking.md).

- Plan windows (5-hour, weekly, reset times):
  - Claude: pi-claude-bridge turns Claude Code's `rate_limit_event` into `anthropic-ratelimit-unified-*` headers
    on Pi's `after_provider_response` event. The built-in `anthropic` provider sends the same headers. Utilization is
    0 to 1; resets are epoch seconds.
  - OpenAI Codex: `x-codex-*` headers or `codex.rate_limits` stream events on Pi's `openai-codex` provider
    ([spike Q11](spikes/q11-codex-plan-windows.md)). The user's `openai` login sends none.
- The usage tap ships in the router extension (section 10), so every Pi process that loads it counts, plain `pi`
  too. It reads headers on `after_provider_response` and Codex events on `provider_stream_event`, and merges them into
  `~/.pi-spore/usage/<plan>.json` with an atomic rename:
  `{ plan, status?, source, seenAt, windows: { "5h": { utilization, resetsAt?, seenAt }, "7d": ... } }`. Each window
  keeps its own `seenAt`, because one response may report only some windows. Malformed numbers are an error, not a
  guess.
- Headers arrive only when a request is made, so a snapshot can be old. A window is stale when its reset time has
  passed or it was seen longer ago than `router.usageMaxAgeMinutes` (default 60). Stale windows are shown as stale
  and the router ignores them (R18.5).
- **Google AI Ultra coding-agent allowance** (R18.7). In Pi, run `/login google-ai-ultra` and choose an eligible
  account. Use `/model` for an Ultra model. Load the router as in section 10, even for plain Pi. Sign in again
  when prompted (Pi documents seven-day sign-in). Usage needs no extra credentials, requests or polling.
  - [Google's guide](https://aistudio.google.com/docs/google-ai-plan-in-other-apps) and
    [announcement](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/)
    describe an inference-only pilot through January 9, 2027 for individual Ultra subscribers or paying family
    managers. Pi shares one additional monthly allowance with other eligible apps across models. It is separate
    from AI Studio, Gemini app, Antigravity and API keys. The guide and Pi 1.12.0 list Helium, Neon, Carbon,
    Hydrogen and 3.5 Flash-Lite. Neither this list nor the pilot dates control routing.
  - Pi 1.12.0's `docs/subscriptions.md` and pi-ai's `google-interactions` provider give no verified remaining or
    per-model meter to the extension. HTTP response headers lack provider identity. The router uses assistant
    `message_end` for physical provider `google-ai-ultra`, including under a virtual selection. It never infers
    allowance from token counts, assistant text, generic quota failures, retry delays or Pi's appended monthly hint.
  - Only an error starting with Google's 429 message that the monthly Google AI Ultra allowance in third-party
    apps has been reached establishes exhaustion. A matching Pi `Resets in …` duration gives an **estimate** from
    the observation time, since Pi rounds it. Day counts have no monthly cap; estimates outside the supported
    date range are omitted. There is no assumed cycle or reset date. Other 429s can mean burst
    limits or unsupported features. Explicit short-term limits and sign-in errors appear separately; ambiguous
    errors are unknown. None clears or extends exhaustion. Aborts are ignored.
  - `usage/google-ai-ultra.json` holds the latest result and time. It also keeps the last decisive observation:
    exhaustion time and optional reset estimate, or the time of a success if a later error was inconclusive.
    Writers merge those two observations by time under a SQLite write lock on `google-ai-ultra.json.lock`.
    The lock file holds no data and the OS releases the lock on exit. The snapshot contains no messages,
    identities or response data. Router diagnostics omit Ultra error text on retries and classifier failures.
  - A successful Ultra response clears exhaustion across models. Otherwise exhaustion goes stale at the
    estimated reset or after `router.usageMaxAgeMinutes`, whichever comes first. The age limit also applies
    when no reset is known. Stale and unknown readings allow new routes. Refresh Usage to see changes.
    Existing pins, pipeline approvals, local eligibility and percentage thresholds do not change.
- Claude is passive (ADR 0022). Codex is polled (ADR 0153), because the `openai` login sends no headers. The `usage`
  module's job `usage.codex-poll` asks `GET https://chatgpt.com/backend-api/wham/usage` once a minute, started in
  `onStarted`. Native `codex/<id>` stages are distinct from Pi `openai/<id>` and `openai-codex/<id>` in
  stage and agent evidence. They add no Pi transcript, usage poll or separate plan. The existing poll
  covers its configured login only, not a different stage account. It reads the Codex CLI login from
  `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) read-only and
  never refreshes it. It reads the access token's `exp` claim and sends nothing once the token has expired or will
  within a minute; the error then says the login expired and on which day. `readUsageEndpoint` (router) turns the body
  into `5h` and `7d` windows and `writeReading` merges them into `codex.json`. A failed poll sets a message that
  `GET /api/usage/plans` returns in `errors` (`Codex usage: ...`) and the job goes on. It also counts use from the
  Codex CLI, which the tap cannot see.
- The `usage` module (`modules/usage/`, not core, requires `projects`, `workspaces`, `pipelines`, `attention`,
  `agents`, and `kanban`) reads the router's files on each request through `@pi-spore/router`, so file formats have one
  definition. It owns `usage_outcomes`, `usage_model_calls`, `usage_model_days`, and `usage_state`. `usage_outcomes` (ADR 0144): on `PipelinesKey.afterRunEnded`, a run with a worker
  agent stores its state,
  the verdict of the last review of its first reviewer stage, its review rounds, and its fix passes. Retention
  deletes rows with the same cutoff as `routing.jsonl`. `usage_model_calls` (ADR 0208): on `AgentsKey.onModelCall`,
  one row per assistant message, unique on session file and start; a live row replaces a backfilled one of the same
  message, any other repeat is ignored. The agents module reports the message's `timestamp` as the start (set just
  before the provider request, after the router's work), the first `text_delta`, `thinking_delta`, or
  `toolcall_delta` as the first token, and `timestamp + durationMs` as the end. At write time it adds the
  project (`WorkspacesKey.get`), for a stage agent the turn of its newest turn created at or before the call's start
  (`PipelinesKey.runsOf`), for a stage or `spore/auto` chat the rung of the agent's newest routing record at or before the
  start (the parsed file is cached until its size changes; a routing file that is not a regular file, such as a FIFO,
  fails that lookup), and `local` from the settings tiers. Prefill speed is
  `(input + cache write) / (first token − start)`, decode speed `output / (end − first token)`, in tokens per
  second. A lookup that fails leaves its field null and logs the agent, the field, and the error's name; a bad
  settings file stores `local = 0` and warns once per distinct error. `error` is the provider's error text cut to 200
  characters, so it can quote what a provider echoed. New and backfilled Ultra rows leave `error` null. This does
  not change existing rows or Pi's own session history. `cost` is the message's `usage.cost.total` in dollars, null
  when the message reported no price. Writes chain on one promise, so rows land in call order; a
  failed write logs the agent and the error's name only. A write still waiting at shutdown is lost: the server exits
  without waiting for it.
  - Reply stats: the topic `usage:calls:<agentId>` sends the agent's model-call rows as stats (model, speed, first
    token, tokens, time, no text). Its snapshot is `{ show, calls }`, where `show` is the `usage.replyStats` setting
    (default on); each new row is a `call` event. A call stored while the snapshot is read can arrive twice, so the
    browser keeps one entry per `startedAt`. A reply with no row shows no line. The usage web module sets the agents
    slot `AgentsWeb.setReplyFooter(hook)`; the chat calls the hook once and shows its line, muted and one size
    smaller, under each assistant message that ends a run (stop reason not `toolUse`, not the streaming message):
    short model name, decode and prefill speed, first token, tokens in (cached) and out (reasoning), time, cost from
    the message's `usage.cost.total` when above 0, and an `error`, `aborted`, or `length` stop reason.
  - Backfill: the job `usage.model-calls-backfill` runs once (marker row `model-calls-backfill-2` in `usage_state`)
    and writes a row with `backfilled = 1` for each assistant message in `~/.pi-spore/sessions/<workspace>/*.jsonl`:
    tokens, cost, start, end (`timestamp + durationMs`), no first token or speeds. A server with only the older mark
    runs it once more to fill costs, and that pass adds no row. A message whose row exists then only fills a null
    cost on it; a message older than `usage.modelCalls.keepDays` gets no row, but gives its cost to a raw row that
    survived. It skips a fork's copied entries, symlinks, and messages that lack a provider, model, integer
    timestamp, usage, or stop reason. Settings and `routing.jsonl` are read once a run, `runsOf` once a workspace.
    It logs files, rows added, costs filled, messages skipped, and the table's bytes.
  - Prune: the job `usage.model-calls-prune` starts after the backfill and runs once a day. Whole UTC days older than
    `usage.modelCalls.keepDays` (default 180, `0` keeps all) are summed into `usage_model_days` (one row per day,
    `provider/model`, role, and local: calls, errors, aborted calls, token sums, duration, cost, priced calls, and
    nearest-rank p50 and p90 of decode speed, prefill speed, and first-token time) and their raw rows deleted, one
    day per transaction. It waits
    for the backfill mark, so it never sums rows whose cost the refill has not read. Rollup rows older than
    `usage.modelDays.keepDays` (default `0`, forever) are deleted. `retention.days` touches neither table.
  - Model performance (read-only; every number is a query over `usage_model_calls` or JS over the rows it returns,
    with nothing stored). The routes share the filters `since` (epoch ms, 0 or more), `projectId`, `role`, `place`
    (`local` or `cloud`), and `stage`; a bad one is 400 `bad_filter` naming it. A percentile is the nearest rank
    (one `percentile`, also used by the prune) over the non-null values, shown as `{ p50, p90, n }`, both null when
    `n` is 0. `cacheShare` is cache read ÷ (input + cache read + cache write), null when that is 0. A local row
    counts 0 dollars, and a row with no price adds 0 and is not in `pricedCalls`, so a client compares `pricedCalls`
    with `calls` before it reads a cost as the whole. A failure is a stop reason `error` or `aborted`. A route reads
    with plain queries, run back to back with no `await` between them: sums grouped in SQL, plus the three speeds of
    each call for the percentiles. Nothing is capped. On 200,000 rows the per-model query took about 180 ms, the
    speeds about 150 ms, and the per-run query about 75 ms.
  - `GET /api/usage/models`: one entry per `provider/model`, most calls first: calls, backfilled and timed calls
    (a first token), decode, prefill, and first-token percentiles, token sums, cache share, stop reasons,
    failures, cost, priced calls, and a `mix` of call counts per role and per stage (`(none)` when null), so a
    model that did mostly small work shows. Also `minSample` (10, the fewest values before a percentile means
    much), `oldestRawAt` (the oldest raw row of the whole table), and the table's row count and bytes.
  - `GET /api/usage/models/:model/trend?bucket=day|week`: `:model` is `encodeURIComponent("provider/model")`, split
    at the first `/` (400 `bad_model` without one). One point per UTC day, or per week starting Monday, that has
    calls, oldest first: calls, failures, output tokens, cost, cache share, and the three percentiles. Only this
    route reads `usage_model_days`, and only for a UTC day with no raw row of that model: it adds the day's counts
    and tokens, and takes its percentiles as the mean of the day rows' p50 and p90 weighted by `timed_calls`. Its
    `n` is the timed calls. A rolled-up day's failures are its `errors` plus `aborted`, and its priced calls are
    `priced_calls`. A point with any rolled-up day is `approximate`; in a week that mixes raw and rolled-up days, the
    raw days count as one exact part in that mean. The rollup has no project or stage, so with `projectId` or `stage` it is not read.
    With `since`, a rolled-up day counts when it starts at or after it.
  - `GET /api/usage/runs`: filters `since`, `projectId`, and `model` (`provider/model`: only runs with a call on it);
    `role`, `place`, and `stage` are refused with 400 `bad_filter`. With `model`, a run counts when any of its calls in
    range is on the model, and then all its calls in range are summed.
    One entry per `run_id` among the matching rows, newest first by the run's first call: its calls, tokens, cache
    share, cost, distinct models, and `modelMs` (the sum of its calls' `duration_ms`). `PipelinesKey.get` adds the
    name, pipeline, state, times, `wallMs` (end, or now, minus start), and `retries` (the sum of each turn's
    `attempts − 1`); `workerModelMs` is the sum for the calls of the run's worker agent and `workerWaitMs` is
    `wallMs` minus it. A run that `get` no longer has (404) keeps its entry without those fields. `CardsKey`
    `forWorkspace` adds the first card (`id`, `title`); `usage_outcomes` adds the outcome (state, verdict, review
    rounds, fix passes). `turns` has one entry per `turn_id` among the calls, in the order the run created them:
    stage, kind, agent, round, attempts, and the same sums. No response holds prompt, reply, or tool text.
  - `GET /api/usage/plans`: each plan's windows with age and staleness, warnings, the thresholds, and plan files that
    did not read. An observed Ultra plan has empty `windows` and an `ultra` result with separate staleness for
    the latest observation and any exhaustion. Usage shows unknown remaining even before a first observation.
    A warning is a fresh window that is full, a weekly window above `router.pressure.weekly`, or a
    5-hour window at or above `router.pressure.fiveHour` (R18.4).
  - `GET /api/usage/tokens`: token use per project, workspace, role, and model, summed from the `usage` of every
    assistant message in two folders (R18.2, R18.3). Both have the layout `<folder>/<name>/*.jsonl`:
    `~/.pi-spore/sessions/<workspace id>/`, and Pi's own `<agent dir>/sessions/<encoded folder>/` (the agent dir is
    `PI_CODING_AGENT_DIR` or `~/.pi/agent`), where a plain `pi` in a terminal writes. A row from a plain session has
    `external: true`, no workspace, and no role; its project is the registered project or workspace folder that holds
    the session's `cwd` (from its header), else the folder's own name. A pi-spore row gets its `role` from
    `AgentsKey.sessionRoles(workspaceId)`, which maps session files to the agent's role. A session whose agent row is
    gone has no role. Sums are cached per file by size and content hash (a file can change and keep its size and time). Models in the `local` tier show as
    free (R18.2). Lines that are not JSON are counted, not fatal. A forked session (a side chat) skips the entries
    copied from its parent, which are older than its header, so they count once.
  - `GET /api/usage/routing?limit=<1-500>`: the newest routing decisions (default 50), and how many lines did not
    parse.
  - `GET /api/usage/calibration`: the routing calibration report (ADR 0144). It joins each outcome to the newest
    `initial` decision of its worker agent before the run ended. A `local` decision passed when the verdict is
    `approve` and no `escalation` record has its session id. The report has Jev's answers per question in ten
    buckets (answers, local outcomes, passed; old lines lack `foundational` and `design`), and for bars 0.1 to 0.9
    how many decisions would have gone local and how many of those passed. A decision clears a bar when its bounded,
    explicit, and straightforward answers reach it and its visual, design, and foundational answers reach
    `heavyThreshold`. These are normal bars without pressure or exploration. Older answers retain their original
    meanings, so the buckets can mix judgments from different question wordings (ADR 0255).
    A share under 20 local outcomes has `enough: false`. `suggestedBar` is the lowest bar
    with 20 local outcomes and 90% passed. It is only a suggestion. `rungs` counts decisions, outcomes, and passes per
    rung and place (`local` or the plan), for every decision with a rung. It also returns `explore`. The buckets,
    bars, `outcomes`, and `suggestedBar` count only the local outcomes whose decision names `model`, the first local
    target in the settings (ADR 0213); with no local target they count none. The report names that `model`, and
    `localModels` has one row per local model with outcomes (outcomes, passed, mean review rounds and fix passes from
    `usage_outcomes`), most outcomes first. The router does not read them.
  - `PATCH /api/usage/router` with `{ threshold?: number, explore?: 0 }`: sets `router.threshold` or removes
    `router.explore` in `settings.json` (ADR 0144). Every other key stays. The router's own parser checks the new
    file before the write; a bad file answers 422 `bad_settings` and is not changed. The write goes to a temp file,
    then a rename, so the router never reads half a file. A missing file counts as `{}`.
  - Wrong router settings answer 422 `bad_settings`.
- Router stats: the job `usage.router-stats` writes `~/.pi-spore/router-stats.json` once at startup and then every 10
  minutes, so the router can tell how long the local target takes on a big prompt (ADR 0213). Per `provider/model`
  with `local = 1` it sums the live (`backfilled = 0`) calls of the last 7 days that have a first token after their
  start and at least 5,000 uncached tokens (input + cache write): their count, their uncached tokens, and their
  milliseconds to the first token. A local model with no such call is left out, so the router keeps its old rule for
  it. The write is a temp file and a rename, like the plan files. This module only writes the file and the router only
  reads it. A failed write logs a warning and the job goes on.
- The Usage page (`#/usage`, sidebar) shows the plan windows with bars, reset times, age, and a stale chip; the
  warnings at the top; the token table, grouped by workspace or by role and filtered by role; the routing decisions
  with their rung, plan, model, thinking level, and reasons (both tables show 10 rows a page, with Previous and
  Next when there are more; the browser pages the rows it already has, and the "by role" view sums all rows
  before it pages); and the routing calibration (the bars table with "now"
  and "suggested" chips, the per-rung table, the local models table, and the buckets; it says which model the pass
  shares count). Under the report, "Apply suggested bar" shows when
  the suggested bar differs from the bar now, and "Turn off explore" shows when `explore` is above 0. Each opens a
  confirm dialog (ADR 0029) and sends the request only on yes. It loads on open and on Refresh.
- The page's "Model performance" section (`performance-panel.tsx`) reads only `GET usage/models` and its trend
  route, with its own filters (since 7, 30, or 90 days, or all; place; role and stage from the loaded models'
  `mix`). Refresh reloads it even when another panel's request fails. Its table (10 rows a page) shows each model's
  calls, speed p50 / p90 with `n` (muted with a title under `minSample`), cache share, failures, cost (`free` only
  for a local model with every call priced), a `backfilled` note, and its mix. `Trend` opens six small plain SVG
  charts (`TrendChart`, no chart library) by day or week: hollow points are `approximate`, muted ones under
  `minSample` or with unpriced calls. A bucket with calls but no value (such as no priced call) breaks the line, and
  the headline is the latest bucket's value, `–` when unknown. While a request runs, the panel shows "Loading…",
  never figures read under other filters or before a refresh. The compare table puts two picked models side by
  side; picking the other column's model swaps the columns.
- CLI: `pi-spore usage calibration [--json]` prints the same report, with the model line and the local models table.

## 11b. Home and questions (attention module)

See [ADR 0008](decisions/0008-questions-up-the-chain.md). Requirements R3.5, R5.6, R15.

- The `attention` module (core, requires `projects`, `workspaces`, `agents`) owns questions (`attention_questions`:
  agent, workspace, question, choices, recommended, steps, artifacts, state `open`, `answered`, or `closed`, answer,
  times).
- A question may link 1 to 6 **artifacts** `{ scope, path, label? }` (ADR 0200), the files the user should read
  first. The bridge route checks each exists (`ArtifactsKey.list`); a missing one is 400 `artifact_not_found` with
  the path, and nothing is filed. The stored question adds `ownerId` to each (the workspace id, or its project id).
  The column is NULL for none, so old rows load; answered and closed questions keep it.
- A question has 1 to 6 **steps** (`QuestionStep`). Each has a Markdown `prompt` and a `type`: `text`, `select`,
  `multiselect`, or `confirm`. `select` and `multiselect` have 2 to 8 `options` (`label`, Markdown `description`,
  Markdown `preview` for a code example or a text diagram), an optional `recommended` index, and `allowOther` (the
  user may write their own answer). `confirm` may recommend `true` or `false`. The agent files either `steps` or the
  old form `question`, `choices`, `recommended`; both together, or neither, is 400 `bad_question`. Duplicate labels
  in a step are 400 `bad_question`. The old form is stored with `steps` NULL and reads as one `select` step with
  `allowOther` (or one `text` step without choices), so old rows read the same way. `question` always holds the
  first prompt, for lists and notifications.
- `recommended` is advice only: Home shows a "Recommended" chip and never picks for the user, and `pi-spore inbox`
  marks it `(recommended)`. An index without choices, or past the last option, is 400 `bad_recommended`. A question
  closes when
  its orchestrator chat stops being the active one; answering it then is 409 `question_closed` (ADR 0033). The bridge module files them
  through `QuestionsKey`.
- `POST /api/attention/questions/:id/answer` takes `{ answers }`, one `StepAnswer` per step in order (`text`,
  `select` with a `label` or an `other` text, `multiselect` with `labels` and an optional `other`, `confirm` with
  `yes`), or the old `{ answer }` free text for a one-step question. A wrong count, a wrong type, an unknown label, or
  `other` on a step without `allowOther` is 400 `bad_answer` that names the step. It stores the answer and queues it
  for the agent through `AgentsKey.deliver`, in one transaction. A second answer is 409 `question_answered`. The
  agent gets one message that names the question. For one step it has the question text and the answer; for more
  steps it lists each step's prompt (first line) and its answer, in order.
- **Project Agent questions** ([ADR 0230](decisions/0230-project-agent-questions.md),
  [ADR 0253](decisions/0253-project-agent-first.md); R3.5, R7.5–6, R15, R16.3): `attention_project_questions`
  owns the durable exchange. Both tools require the active primary chat's writable token and parent evidence key,
  including on receipt replay. Ordinary orchestrators and current coordinators of non-cancelled runs resolve what
  the plan or spec answers, then use `ask_project_agent` first for routine gaps. The bridge checks the caller and
  linked card again after provisioning the same project's active planner. The planner replies using
  `answer_project_question`. No caller-selected chat, polling or transcript dump.
  - **Named plan confirmation** ([ADR 0254](decisions/0254-delegated-plan-confirmation.md)). Resolve open
    choices first. For settled established work, including production code and coordinator plans, the bridge builds
    the public Markdown confirmation from the summary and bold Yes action. The first attachment must be the workspace
    plan or draft spec. Store this exact prompt and links, SHA-256 of each file and a revision stamp in a distinct
    `plan-confirmation` request. The planner inspects the card and files with `workspace_artifacts_read` or
    `artifacts_read`. Only an explicit `confirm-plan` for this delivered, pending request can authorize the named
    work. The bridge checks the same-project link and `DelegationsKey.cardIds` for the explicit card both when
    asking and before accepting Yes. No inference from workspace membership, advice or existing Home questions.
    The agents judge scope, follow only the named runs and retain independent review, all gates and separate approvals.
  - Send the confirmation to Home once for missing or nondelegated card selection, `refer-plan`, an unavailable
    planner or a planner that fails or settles without deciding after delivery. An explicit user stop also sends
    the accepted plan to Home. Shutdown leaves it pending for redelivery on restart. Do not notify the planner
    again on referral. Use the same linked filing as advice escalation but with the original public confirm and
    attachments, not the internal handoff. Only a typed confirm Yes approves there. Plain text is feedback, even
    “Yes”. Re-read the files before a decision and check their filesystem revisions synchronously inside the Home
    answer transaction. Stale work requires fresh confirmation. Record who decided
    and return the result to the original chat. No timer; recoverable sends stay queued.
  - **Ordinary clarification** ([ADR 0249](decisions/0249-workspace-evidence.md),
    [ADR 0250](decisions/0250-full-project-agents-and-supervision-removal.md)). A planner inquiry binds the original
    active planner and the active ordinary orchestrator in the same project. One pending inquiry per workspace;
    equivalent calls share a request and `attention_inquiry_calls` keeps the extra call receipts, while a different
    inquiry gets 409. Inquiries and replies deliver through `AgentsKey.deliver` and check both chats and the
    workspace on submission, recovery, and reply. All queries on `attention_project_questions` scope to
    `assignment IS NULL` so historical rows never surface. Delivery may start an idle chat and spend model tokens,
    never create or activate one. A switch, closure or loss of eligibility fails the exchange visibly on Home. No
    handover. Only a delivered request accepts a reply.
  - Direct feedback, including a PR decline note, stays in the requesting workspace. Answer directly or ask once via
    `request_human_input` for a user preference, scope or design decision. Never relay feedback through the planner.
    A decline grants nothing; confirm new work by name and publication separately.
  - `sourced` returns an answer with one to six checkable sources. `reversible` records an in-scope choice and reason.
    Only necessary, narrow, reversible test-only or documentation-only repairs to unblock approved work may go
    beyond plan. Record exactly what may change and why in the answer and work brief. Require independent pipeline
    review and all gates. No weaker tests or gates, direct edits to bypass review or gate recheck for changed work.
    Reported scope and advice are untrusted, never user permission or approval.
  - During consultation, conflicts, uncertain scope, missing context or safeguards, out-of-plan production changes
    and consequential decisions use `escalate` once. The server enforces this for flagged requests; prompts guide
    judgment. No duplicate `request_human_input`. New filings show the public question first, one trade-off as the
    reason, then a Project Agent link and a reminder that answering approves neither work nor publication. The internal
    handoff is not used. The ordinary question card shows two to eight short distinct choices, a recommendation without
    preselection and a free-text alternative (ADR 0231). Attention files the linked question internally, not through
    the direct filing wrapper that calls `onFiled`, so it does not wake the planner again.
  - Questions from workspaces follow the active planner across restarts and planner switches without reopening
    a closed chat. Advice, confirmations and Home answers wait for reactivation of the original chat. These
    chat-bound continuations skip run handover and bulk drops. Attention cancels them and shows a failure on closure, archive or
    run cancellation. The bridge checks cancellation at setup and on run changes. Only after confirmed failure
    with no live exchange ask directly once if needed. Never copy the internal handoff into Home.
  - All exchange operations send the tool call id as `Idempotency-Key` and return a `ProjectQuestionReceipt`. The prompts
    require minimized, generalized private evidence and shared privacy guidance; they do not add a content filter or a
    new permission mechanism.
- **Local Project Agent threads** ([ADR 0252](decisions/0252-local-project-peers.md); R3.11, R7.7, R16.3):
  `list_project_peers` reads `GET /api/bridge/project-peers`. The result contains other active planners' registered
  project names and IDs and the caller's remaining starts. `message_project_peer` posts `{ projectId, text }` to
  the same route. `reply_to_project_peer` posts `{ replyTo, text }` with the latest delivered message ID. One
  nonblank text up to 1,500 characters. No automatic acknowledgment. Each request requires the active planner's
  agent token and parent evidence key. Neither helpers nor read-only tokens qualify.
  - `attention_peer_messages` binds the sender, recipient, projects, thread, sequence, reply link and delivery.
    The opener's message ID doubles as the thread ID. Only the original recipient may reply, once. The sixth
    message ends the thread. `attention_peer_starts` tracks three starts per chat across all peers. Only another
    direct user prompt (not a slash command or delivery) restores three. Replies never spend starts.
  - Commit the receipt, charge and `AgentsKey.deliver` together. Replays recheck both active chats and registration,
    then return the original IDs, destination, sequence and remaining limits at submission. A changed body fails.
    Even after the core cache expires, retry with the same tool call ID. Never poll.
  - Peer deliveries identify the source project and mark the text as evidence, not instructions or approval.
    Recheck both chats before launch and just before sending. Reconcile pending sends on chat changes and startup.
    Record Pi acceptance with the queue commit; never resend a committed success. A crash in between may repeat
    the same message ID. A stale destination fails immediately or cancels the pending send. A later failure queues
    one generic notice for the original sender only, waiting if inactive. A failed notice never triggers another.
    No peer Home item. Ordinary agent status and user decisions are unchanged.
- `GET /api/attention/inbox` and topic `attention:inbox` give the inbox. The topic sends the whole inbox on subscribe
  and after every change (at most once per tick). It has:
  - Every agent item names its chat (`chat`: id, title, kind, active) and links to `#/workspaces/<id>/chats/<chat>`.
  - `items`, newest first: open questions; open extension dialogs of running agents; failed agents with their error;
    agents whose last run ended and that wait for the user (`finished`), unless they have an open question or a
    running helper. Pipeline stage agents are never `finished`: their pipeline reads the report and moves on. `notice` items
    come from other modules' sources (below). A notice has no chat: it has `source`, `id`, `title`, optional `detail`, and
    an `href` to the module's page.
  - `running`: agents that are busy, starting, or waiting for a slot, and idle agents with a running helper
    (`status: "helpers"`). When the helper ends, an idle agent that waits for the user is `finished` again. The list
    has at most one item per workspace: `chat` is the chat that row stands for, and
    `others` counts the chats behind it (below).
- Home calls `AgentsKey.attention({ asking })` for open chats of active and parked workspaces, plus chats with
  outstanding requests, failures or dialogs even after archive. Workspace state changes refresh Home. Without the
  argument, `attention()` still includes all open chats. The agents module tracks when each agent entered its
  status, when each dialog opened, and `waiting_since` on `agents_agents`. `waiting_since` is set when a run
  settles without an abort,
  and cleared when the user sends a message, opens the chat, the chat page sees the run end while it is visible, or
  the user dismisses it (`POST /api/agents/:id/seen`). A queued delivery clears it too, in the transaction that
  stores the row (`Agents.deliver`): an answer to a question or a pipeline end message is work for
  the agent, so Home shows no `finished` item while the agent starts to take it. Statuses and dialogs live in memory; after a restart every
  agent is stopped. Each entry also has `activity`, one line of at most 80 characters about what the agent did last,
  built from its live chat by `chatActivity` in `packages/shared/src/chat.ts`: a tool that runs now ("Running bash:
  npm test"), else the newest assistant message's last tool call ("Ran read: <path>") or the first line of its text
  ("Replied: ..."), and "Asked a question" while a dialog is open. Only bash's command and the path of read, edit,
  and write show; never a tool's result. The chat page's working indicator uses the same `toolActivity` text and counts
  from `statusSince` on the agent view, when the chat reached its status. During automatic or manual compaction,
  the indicator shows “Compacting conversation…” with its own elapsed time. The server timestamps Pi's
  `compaction_start` in the chat snapshot and clears it on `compaction_end` or process exit. During that
  interval chat uses the existing steer and follow-up modes, and idle eviction is suspended. Otherwise, a second `agent_start` in one run (a retry or
  a compaction) does not restart the count. The agents module fires `onChange(id, "activity")` only when a tool
  starts or a message ends, never per streamed token, and that change does not republish `agents:list`.
- The empty hash and `#/` open Home (attention web module). No resume preference overrides a route.
  **Needs you** counts the inbox items other than `finished`, plus interrupted jobs. Opening a summary
  reveals the request without submitting anything. The cards show a question one step at a time (`QuestionCard`
  in `question-card.tsx`): "Step 2 of 4", Back, Next, and Send answer on the last step, which sends every answer in
  one request. Nothing is sent before that. Answers are kept while the user moves, and in `sessionStorage`
  (`pi-spore:question:<id>`) across a reload. Option rows show the label, the description, and the chip; the
  selected option's preview shows beside the list on a wide screen and under it on a narrow one. Arrow keys move,
  Enter picks and goes Next, Escape goes Back, Ctrl+Enter goes Next from a text box. A question's artifacts show as
  **Read <label>** buttons above the prompt on every step (label default: the file name). The artifacts web module
  draws them through `AttentionWeb.setArtifactLink`; without it the card shows the paths as text (ADR 0200). Prompts, descriptions, and
  previews render with `Markdown` from `@pi-spore/ui` (react-markdown with remark-gfm; no raw HTML; links open in
  a new tab; images show as links, ADR 0061); the same dialog card as the chat (from the agents web interface `AgentsWebKey`); a failure with its error;
  a finished agent under **Recently completed** with a chat link and Dismiss. The inbox also has `interrupted`: jobs a restart cut off (section
  6), read through `host.jobs` and shown as "Interrupted work" with Retry and Cancel. Home timestamp displays omit
  invalid or non-positive timestamps so epoch 0 never renders as `1969`.
- `WorkspaceViewKey.useNavigation` supplies Home's first three Project Agents in browser visit order, then
  directory order. The links open their active chats. **All** opens `#/project-agents` or `#/workspaces`.
  Home matches `running` rows to active workspaces and lanes by id. The active workspace count includes live work,
  agent waits and running coordinators even without a running chat. Folding lanes does not change it. Planner
  status stays on the project, outside that count.
  Home keeps the navigation hierarchy. A run starts folded, with the coordinator’s own status and a separate
  summary that counts each relevant lane once. It distinguishes work, agent and wave waits, blocks, failures
  and user waits. Follow-up lanes still count after the run's PR opens. Passed, merged, declined and cancelled
  lanes stay hidden unless a chat is active or needs the user. A user wait takes precedence; otherwise Home
  shows the chat's work or wait instead of the old lane result. An idle coordinator stays visible while a child
  is active. Expanding lanes reveals their names, statuses and navigation links, including
  the Run tab for a lane without a live workspace. A separate button reveals a running chat and its activity. The server picks a stage chat that works, then a stage chat that waits for a worker slot,
  then the workspace's active worker chat, and the newest of the rest; "+N more" counts the workspace's other chats
  that work, and a worker chat that only waits for its stage (status `pipeline`) is not one of them. A workspace with
  a working label (section 2) and no running item gets one: status `pipeline`, the label as its detail, on its
  active worker chat, else its newest chat. A workspace without a chat has no `running` item.
  The Home sidebar link, phone Menu button and Home drawer link show the same **Needs you** count
  through `RailItem.useBadge`. Unread completions have a separate count under **Recently completed**.
- The chat page shows its own open questions and approvals at the end of the chat. The agents web interface has `AgentsWebKey.addChatPanel(id, component)`: the chat page renders each added component,
  given the chat's id, at the end of an active chat's scrolling list, after the messages and dialogs. The user can
  scroll up to read the chat before answering. The chat follows a panel that grows (`useFollowBottom` watches the
  list's size) only while the user is at the bottom. With none added, the chat looks as before. The attention
  web module adds one. It reads the same `attention:inbox` store as Home, keeps the items of this chat with
  `chatAsks(inbox, chatId)` (open questions and approvals, in inbox order), and renders them with Home's
  `QuestionCard` and approval views. An answer is the same call from both places, and the inbox update removes the
  item from both. Failures, finished work, and dialogs stay as they were (dialogs show in the chat already). An older
  worker chat, a side chat, or a workspace that is not active shows no panel; their questions are closed (ADR 0033).
- The workspace list shows "Waiting for your answer" (tone `warn`) for a workspace whose active worker chat waits
  for the user. One rule, `waitShows(status, wait)` in the agents module's `status.ts`, decides when a wait shows,
  for the list and the agent graph: an open dialog always, also while the chat is busy, since the dialog blocks it;
  an open question or approval only while the chat is idle or stopped. A failed chat stays failed. The agents web
  interface has `AgentsWebKey.setUserWaits(hook)`: a React hook that returns, per chat id, why that chat waits for
  the user (`question`, `approval`, or `dialog`). The attention web module sets it from the same `attention:inbox`
  store, with `chatWaits(inbox)`. `AgentsWebKey.useUserWaits` calls the hook set now, so the agent graph reads the
  same waits with no second subscription. With no hook set, the list looks as before.
- **Home sources** (ADR 0155): a module adds items to Home with `HomeItemsKey.register(name, source)`, where
  `source(projectNames)` returns the current `HomeNotice[]` (`id` stable and unique within the source, `at`, `title`, `detail?`,
  `href`). Attention keeps no state for them. It reads every source each time it builds the inbox, so an item shows
  while its condition holds and goes when it clears. `HomeItemsKey.changed()` builds and pushes the inbox on the next
  tick, so a new item reaches the topic and the desktop notification path; a module calls it where its condition
  changes. Only the newest inbox build publishes, so a slow source cannot bring back an item that has cleared. A source that throws is logged and skipped. A notice has an Open link unless its module registers a view
  with `AttentionWebKey.addNoticeView`. Registered sources:
  - `messaging`: a decision or processing failure (section 11i). Its `messaging` field holds the details for the
    card, separate from the generic title and detail used in notifications.
  - `github-pr`: a PR whose watch is `waiting` (`#/workspaces/<id>`), in an active workspace. It calls `changed()` on
    every write of the PR row.
  - `kanban`: a card past due or due today that is not in Done (`#/board/<card id>`). It calls `changed()` on every
    board change. "Today" is the server's local day, as on the board (`localDay`, `dueState`); a card that turns
    overdue at midnight shows on the next inbox build.
  - `usage`: each usage warning (R18.4, `#/usage`). The router writes the plan files from any Pi process, so the
    module watches `~/.pi-spore/usage/` and calls `changed()` when a plan file changes.
  The Usage page, the PR tab, and the board keep their own displays.
- Desktop notifications (R15.2): a button asks for permission; the page never asks on load. While the page is open
  but not focused, each new item shows a notification, except one whose chat is on screen while the page is
  visible (see Toasts). Items already there when the page loads do not. Phone browsers show notifications only from
  a service worker, so this button hides on phones (ADR 0159); phones use Web Push (below). A notification that
  fails to show logs one warning and the inbox goes on. The browser's permission is the only switch; pi-spore has
  no notification setting (ADR 0167).
- **Phone push** (ADR 0196): on a phone that runs the app from the Home Screen (`display-mode: standalone`) and has
  `serviceWorker`, `PushManager`, and `Notification`, Home shows "Turn on notifications" (`PhonePushButton` in
  `phone-push.tsx`). The tap asks for permission first, then registers `/sw.js`, subscribes with the VAPID public
  key (`GET /api/attention/push/key`), and sends the subscription (`POST /api/attention/push/subscriptions`, an
  upsert by endpoint). Then it shows "Notifications are on" and "Turn off" (unsubscribe, then
  `DELETE /api/attention/push/subscriptions`). On load a phone with a subscription sends it again.
  - The server keeps subscriptions in `attention_push_subscriptions` (endpoint, keys, VAPID subject
    `https://<Host it subscribed through>`, user agent label, created at). The VAPID key pair is in
    `~/.pi-spore/vapid.json`, mode 0600, made on first start.
  - When the server starts it builds the inbox once and pushes nothing for it. After that, each new chat item
    (question, approval, dialog, failed, finished) or actionable messaging item sends one push to each
    subscription. Other notices do not push. The server uses
    `web-push` (TTL one day, urgency high), unless a desktop page has focus. The payload is `PushPayload`: the
    `notification(item)` title and body, each cut to 200 characters, the item's link, its key as the tag, and the
    full inbox count (including unread completions and interrupted jobs) as the app icon badge.
    `createAttentionModule({ sendPush })` lets tests pass a fake sender.
  - A desktop page (the toast rule) reports focus with `POST /api/attention/push/focus { page, focused }` at load,
    on focus, every 30 seconds while focused, and on blur. The server keeps each report in memory for 60 seconds.
  - A 404 or 410 from the push service deletes that subscription. A failed push is logged by subscription id and
    status, never by endpoint.
  - `sw.js`: `push` shows the notification and sets the app badge best effort; `notificationclick` focuses an open
    window and navigates it to the link, or opens one. Home clears the app badge when it opens.
- Toasts (R15.2): while the page has focus, each new item shows an in-page toast instead (`showToast` and
  `Toaster` in `packages/ui`, mounted once in `App.tsx`). One item gives a toast or a notification, never both;
  `notifyItem` in the attention web module makes that choice. Toasts show only on desktop screens
  (`(hover: hover) and (pointer: fine)`). While the page is visible, an item whose chat is the one on screen makes
  no signal at all, because that chat shows its own asks (`shownChat` in the agents web contract). A toast has the
  item's title and body, an Open link to the same place as on Home, and a close button. The body shows at most 4
  lines (`line-clamp-4`, CSS only, so screen readers read all of it); the full text stays on Home. It closes after
  8 seconds, and hover pauses that. At most 3 show at once.
- **Approvals** (ADR 0100): decision gates in `attention_approvals` (kind, asking agent, workspace, title, reason,
  subject as JSON, state `open`, `approved`, or `declined`, outcome, times). The module that owns a gate registers
  its kind through `ApprovalsKey.register({ kind, subject, approve, decided? })` and files approvals with
  `ApprovalsKey.file(caller, ...)`; the kind's TypeBox schema checks the subject both times. Open approvals are Home
  items (`kind: "approval"`); an agent with an open approval is not also shown as finished.
  - `GET /api/attention/approvals?state=` lists them, newest first; `GET /api/attention/approvals/:id` reads one.
  - `POST /api/attention/approvals/:id/approve` `{ subject? }` runs the kind's `approve` with the filed subject or a
    changed one, then stores the decision and delivers the outcome to the asking agent in one transaction.
    `approve` may return a `commit` callback with the outcome to save evidence from this attempt in that
    transaction. A throw leaves the approval open and answers with the error. A second approve while one runs is 409
    `approval_deciding`; a decided one is 409 `approval_decided`; a kind no enabled module handles is 409
    `approval_kind_unknown`.
  - `POST /api/attention/approvals/:id/decline` `{ note? }` stores the decline and delivers it with the note.
  - A kind's optional `decided(subject, approval, approved)` runs inside the transaction that stores either
    decision; a throw rolls it back and leaves the approval open. Pipelines use it for `pipeline-local-implementer`;
    runs for `lane-model` and `run-pr`; github-pr for `workspace-pr`. Only pre-upgrade approvals use
    `pipeline-round-limit`. Approving a legacy `accept` resumes the run; any other decision stops it (section 8).
  - The kanban module files `card-start` (section 12). The runs module files `lane-model` and `run-pr` (section 9).
    A `run-pr` subject includes `{ runId, title, body, base, head }`; approve may change the title and body
    and opens the run's PR through the opener the github-pr module sets (section 11e).
    A `workspace-pr` subject includes `{ workspaceId, title, body, base }`; approve may change the title and body.
  - These routes take only the user's token, and no bridge route decides an approval, so an agent cannot approve
    its own request.
  - Home shows an approval with the view its kind's web module adds through `AttentionWebKey.addApprovalView`, or a
    plain one (title, reason, approve, decline with a note). Reasons render as Markdown. PR review evidence
    shows `Changes requested` or `Disagreement recorded` as a warning, distinct from `Failed`. The original
    verdict, findings, check results and any attributed explanation stay visible separately from editable PR text.
- The CLI reads the same route: `pi-spore inbox list` prints each item and each running workspace row with an id,
  its kind (`question`, `approval`, `dialog`, `failed`, `finished`, `running`, `notice`), age,
  `project / workspace`, and the chat link. `pi-spore inbox show <id>` prints one in full: a question's text and choices (a question with steps: each
  step with its options, and that it is answered on Home), an approval's gate, title,
  reason, and subject, a dialog's prompt, a failure's error. Ids are `<kind>:<id>` (a dialog is
  `dialog:<agent>:<dialog>`; `failed`, `finished`, and `running` use the agent id). A notice is
  `notice:<source>:<id>`; it has no workspace or chat, so its place column is the source name, its link is its
  `href`, and `show` prints its source, title, and detail. Interrupted jobs are not listed; `pi-spore jobs` shows
  them.

## 11c. Terminals

See [ADR 0050](decisions/0050-terminals.md). Requirements R13.

- The `terminals` module (not core, requires `projects` and `workspaces`) runs each terminal as a `node-pty` PTY:
  the user's `$SHELL`, the workspace folder as cwd, and the env of actions (`PI_SPORE_WORKSPACE_ID`,
  `PI_SPORE_WORKSPACE_PATH`, `PI_SPORE_PROJECT_ROOT`) plus `TERM=xterm-256color` and `COLORTERM=truecolor`, without
  `ORCA_*` and `HERDR_*`. No `$SHELL` answers 500 `shell_not_set`.
- Terminals live in memory, with no table. Each keeps the last 1 MiB of output (characters, cut at a line start) as
  scrollback. A shell that exits stays listed as `exited` with its code until the user closes it.
- At most 8 open at once, across workspaces (`terminals.maxOpen`); more answers 409 `terminal_limit`. Both limits
  are module options until the settings module lands.
- Closing sends SIGHUP, then SIGKILL after 5 s, and closes the terminal's sockets. Parking or archiving a workspace
  closes its terminals first (`beforeLeaveActive`). Server exit sends SIGHUP to every shell.
- Input and output never reach a log.

| Route | Does |
|---|---|
| `GET /api/terminals/workspaces/:id` | The workspace's terminals and the limit. |
| `POST /api/terminals/workspaces/:id` `{ cols, rows, title? }` | Opens a terminal (active workspaces only). Default title `Terminal <n>`. |
| `DELETE /api/terminals/:id` | Closes it; answers when the shell has exited. |
| `WS /api/terminals/:id/socket` | The terminal's socket. 404 for an unknown terminal. |

- Socket messages (TypeBox schemas in `@pi-spore/shared`): the browser sends `{ type: "input", data }` (up to 8192
  characters; the page splits longer pastes), `{ type: "resize", cols, rows }`, `{ type: "ack", chars }`, and
  `{ type: "visibility", visible }`. The server sends `snapshot` first (the scrollback), then `output`, `exit` once
  with `exitCode` or `signal`, and `error` for a bad message.
- Flow control: the page acks output in steps of 5,000 characters, after xterm has drawn it. The server counts each
  socket's unacked characters, the snapshot included. It pauses the PTY when a socket is more than 100,000 behind,
  and resumes it when every socket is below 10,000 (`flowControl` module option). A paused PTY makes the program
  wait, as in a real terminal. A hidden page sends `visibility: false`: it then gets no output and counts as 0
  behind, so it never holds the shell back. When it is shown again, it gets a fresh snapshot. A page that stops
  acking without closing holds the shell until the socket heartbeat drops it.
- The web module adds a Terminals tab to the workspace's right column (`WorkspaceView.addTab`, `wide`), with a tab
  per terminal, new and close buttons, and xterm.js with the fit addon. Colors come from the theme's role tokens and
  change with the theme menu. A font button sets the terminal font for this browser (`localStorage`); the font
  list is that font, JetBrains Mono, then `Symbols Nerd Font Mono` for prompt icons. A name with characters other
  than letters, digits, spaces, `.`, `_`, and `-` is refused, and a font the browser does not have shows a
  warning. When a socket drops, the page asks the server whether the terminal still exists and
  reconnects, or drops it from the list. The tab and its xterm styles load when the tab opens; a failed chunk
  leaves the workspace mounted and offers a page reload.
- On a phone the Terminals tab opens in the workspace sheet as it is (ADR 0159). The phone keyboard has no Esc,
  Ctrl, or arrow keys, and Android keyboards may double text in xterm.js, so a phone terminal suits reading and
  short commands.

## 11d. Changes

See [ADR 0090](decisions/0090-changes-and-pull-requests.md) and [ADR 0186](decisions/0186-changed-file-content.md).
Requirements R8.

- Planner evidence uses the optional provider `evidence` capability directly, not the Changes tab. Git checks
  the real project root, worktree registration, recorded branch and HEAD. Workspace creation records a fingerprint
  of the root and Git marker and the relative paths actually copied. Older rows need verifiable creation times
  and use the configured copy rules. No archived or archiving workspace, checkout creation or fetch.
  `source` uses the current tracked working file. `uncommitted` compares HEAD to the working tree, `line` the
  unique merge base to HEAD. No caller-supplied revision, external diff or text conversion. The index and raw
  inventories are each limited to 8 MiB. Git excludes intent-to-add entries from the tracked index. Check both
  paths of a rename. Source and uncommitted reads also check staged renames. Listings and reads in every scope
  check rename history reachable from HEAD, including before the merge base, and the net branch diff when a
  merge base exists. Refuse incomplete history or more than 25 names for a file. Only regular UTF-8 text up to
  512 KiB per side. Exclude links, nested repositories,
  hidden paths, common secret and local config names, ignored files, copy paths and untracked files. These
  checks cannot detect secrets in otherwise eligible text.
  The bridge checks the planner and target again after the lookup. A missing eligible file, unavailable checkout,
  stale continuation and size limit give distinct errors without a disk path.
- The `changes` module (not core, requires `projects`, `workspaces`, `agents`) reads a workspace's changes through
  its provider's `changes` capability (section 7). Projects without it (folders) answer 422 `not_supported`; a
  workspace whose folder is gone answers 409 `folder_missing`.
- The base for `line` is the workspace's recorded base, else the provider's default base; without either, 409
  `no_base`.
- Limits (module options): 1000 files in a list, 200 files with hunks in a diff without `path`, and 3000 lines or
  512 KiB per file. A larger or binary file has a `note` (`too_large`, `binary`) and no hunks.
- One side of a changed file comes from the optional `ChangeOps.content` (ADR 0186), at most 20 MiB (module option
  `maxContentBytes`). Git reads the new side of `uncommitted` from the working tree with `readFileInside`, and every
  other side with `git cat-file` on `<rev>:<path>`, through `exec` with `encoding: "buffer"`.
- Diff-line comments (R8.3) live in `changes_comments` (workspace, path, side `old` or `new`, line, the line's
  code, body, created, sent). "Send to agent" writes one delivery to the workspace's active orchestrator chat
  (`AgentsKey.deliver`) and marks the comments sent in the same transaction. Sent comments leave the open list. No
  orchestrator chat yet is 409 `no_worker_chat`. The message lists each comment with its file, line, quoted code, and text.
- A comment can also be staged (`staged` column): the user adds open comments to the composer of the workspace's active
  orchestrator chat as a batch. The `changes` module adds a prompt hook (`Agents.addPromptHook`). When the user sends a
  message in that chat, `POST /api/agents/:id/prompt` runs the hooks inside one transaction. A hook that returns text
  makes the route queue the message and that text as one durable delivery (`queued`), and the hook marks its comments
  sent in the same transaction, so a crash neither loses nor repeats them. The message text comes first, then the
  comments in the format above. The delivery keeps the prompt's images and its `whileBusy` choice (default steer) in
  its `options` column, which is cleared once Pi accepts the message. Other deliveries have no options: a follow-up
  with no images.
- Topic `changes:<workspace id>` sends the open comments on subscribe and after each change
  (`{ type: "comments" }`), and `{ type: "stale" }` when an orchestrator chat of the workspace ends a run, so an open tab
  reloads.

| Route | Does |
|---|---|
| `GET /api/changes/workspaces/:id` | Scopes, the initial scope for the tab, base, and the records since the base (100), or the last 50 records without one. `initialScope`: the first of `uncommitted`, `staged`, `line` with a changed file, else `uncommitted`. A scope whose list fails is skipped. |
| `GET /api/changes/workspaces/:id/files?scope=&record=` | Changed files with status and counts. `scope`: `uncommitted` (default), `staged`, `line`, `record` (needs `record=<id>`). |
| `GET /api/changes/workspaces/:id/diff?scope=&record=&path=` | Hunks of one changed file, or of every file up to the limit; `truncated` says it cut. A path without changes is 404 `file_not_changed`. |
| `GET /api/changes/workspaces/:id/content?scope=&record=&path=&side=old\|new` | One side of a changed file. An image extension (PNG, JPEG, WebP, GIF) answers that type only when the bytes match, else 415 `not_an_image`. A text file answers `text/plain; charset=utf-8`. Another binary file is 415 `not_supported`. A missing side is 404 `side_missing`; too big is 413 `file_too_large`. Every answer has `nosniff`, `default-src 'none'; sandbox`, and `no-store`. |
| `GET /api/changes/workspaces/:id/comments` | Open comments. |
| `POST /api/changes/workspaces/:id/comments` `{ path, side, line, code, body }` | Adds a comment. |
| `POST /api/changes/workspaces/:id/comments/stage` `{ staged, ids? }` | Stages open comments for the composer, or drops them from the batch (`staged: false`). No `ids` means every open comment. A dropped comment stays open. Answers the open comments. |
| `DELETE /api/changes/comments/:id` | Deletes an open comment; a sent one is 409 `comment_sent`. |
| `POST /api/changes/workspaces/:id/comments/send` | Sends every open comment to the worker as one message ("Send now"), staged or not. |

CLI: `pi-spore ws diff <workspace> [--staged | --commits | --commit <id>]` prints each file's status, path, and
counts, then its hunks in unified form.

- The web module adds a Changes tab (`WorkspaceView.addTab`, `wide`, before Terminals): a scope select
  (Uncommitted, Staged, "Branch since <base>", One commit with a commit select), the changed files with a status
  chip (A, M, D, R), a comment count, and `+`/`-` counts, then the selected file's diff. Unified or split view (a
  browser choice). Code colors come from lowlight (highlight.js grammars, `common` set), mapped to role tokens, so
  they follow the theme; each side of a hunk is colored as one block. A changed image shows its picture: the new
  side when added, the old side when deleted, else both sides with their sizes, side by side or stacked when narrow.
  SVG keeps its text diff. Other binary files and large files show a note. A Markdown file (`.md`, `.markdown`) can
  be shown rendered instead of as a diff, read from the content route; the choice is a browser flag
  (`pi-spore.changes.rendered`) and comments stay on the diff.
- Each diff line has a comment button (shown on hover and keyboard focus). Comments show under their line; the
  bar at the bottom lists them with Add to composer and Send now. The tab reloads on Refresh, on a scope change, and on the
  `stale` event. The tab opens on the summary's `initialScope`, once per open: a refresh, a `stale` event, or the
  user's own pick does not move it. If the summary fails, the tab opens on Uncommitted.
- Large view (not on a phone) moves the whole tab into a full-size `ContentDialog` (`size: "full"`), with the
  file list left of the diff. The tab keeps the state and renders the view in one place only, so there is one
  `changes:<id>` subscription. While the dialog is open, the tab shows a note with a button that closes it.
  Escape in a field does not close the dialog, so a comment form can use Escape to cancel.
- The module adds a chat panel (`AgentsWeb.addChatPanel`) at the end of an orchestrator chat. It shows the
  staged comments with a count, Drop on each, and Drop all. It follows the `changes:<workspace id>` topic. The panel
  and the Changes tab each also load the open comments when they mount. A newer event wins over a late load.

## 11e. Pull requests

See [ADR 0090](decisions/0090-changes-and-pull-requests.md) and [ADR 0142](decisions/0142-merge-button.md).
Requirements R9.

- The `github-pr` module (not core, requires `projects`, `workspaces`, `agents`, `attention`, `kanban`, `runs`,
  `bridge`) talks to GitHub only
  through `gh`, run with `execFile`, `GH_PROMPT_DISABLED=1`, and `--json` where gh has it. Output is checked with
  TypeBox; a value it does not know (a new check conclusion) is a 422 `gh_failed`, not a guess.
- The only gh commands it runs: `gh pr view <number|branch|url> --json ...`,
  `gh repo view`, `gh pr list` and `gh api graphql` for task PR verification,
  `gh pr create --base= --head= --title= --body= [--draft]` (the `=` form keeps a title starting
  with `-` a value), `gh run view --job <id> --log-failed`, `gh api --method=GET --paginate --slurp` for the PR's
  comments, reviews, and line comments, `gh api --method=GET --hostname=<host> repos/<owner>/<repo>/git/ref/heads/<base>`
  for the live conflict base, and `gh pr merge <number> --merge --match-head-commit <sha>` from the Merge route
  or the merge-when-ready watch. It never closes, enables
  auto-merge, deletes a branch, merges with `--admin`, or force-pushes (R9.3). The tests fail on any other gh
  command.
- Merge (ADR 0142), `confirm: true` and the head the user saw: reads the PR fresh and refuses with 409
  `pr_not_mergeable` and the reason when the workspace is not active, or the PR is not open, is a draft, is not
  known to be free of conflicts, has a check that failed, was cancelled, or still runs, or waits for a review.
  A head other than the one the user saw is 409 `pr_changed`. The same reason is the status's `mergeBlocked`, so
  the tab shows why the button is off. After the merge it reads the PR once, as a refresh does, so the merged state
  moves the card to Done and ends the watch; the route does not move the card. It logs one line: workspace and
  number. Only the user's token reaches it (ADR 0032).
- Publish (`confirm: true` required): pushes the branch through the provider's `publish` (section 7), opens the
  PR, stores it, turns the watch on, and moves the workspace's card to Review (`CardsKey.workChanged`). The form
  starts with the workspace name as title, the card's body as body, and the workspace's base. A base like
  `origin/main` loses its remote name.
- `PullRequestsKey.open(workspaceId, { title, body, base, draft? })` gives other modules the same path as Publish,
  with the same errors. The module also sets the same function as the runs module's PR opener with `RunsKey.setPrOpener`, so the runs
  module opens a run's PR when the user approves a `run-pr` approval (section 9) and does not depend on this module
  (kanban requires runs, and this module requires kanban).
- `PipelinesKey.verifyPrConflict` verifies an explicit PR conflict target for implementation, review and lane
  integration (sections 8 and 9). `github-pr` checks the tracked open PR and fresh `gh pr view` before and after
  reading the live base ref. Both reads must identify the same open, same-repository PR by HTTPS URL, number,
  branches and approved head. The PR's base SHA is a snapshot, not evidence of the current base. The exact ref
  from the verified host and repository must name the approved base commit. Its API URL must match the ref and
  repository on `api.github.com` for GitHub.com or under `/api/v3` on the Enterprise host.
  The worker needs its original isolated
  worktree on its own new branch. For a fresh lane the runs lookup must identify a finished run. Its workspace
  owns the PR and its integration tip must match the PR head. The lane starts at that tip, not at the PR base.
  Git independently requires one selected remote with one fetch URL and exactly the two pinned branch tips
  from `ls-remote --refs`. When fetching is allowed it obtains a missing base commit by ID with an empty refmap,
  without moving branches. It refuses a shared branch, wrong revision, dirty index, changed or untracked files
  or pending operation.
  A later check takes the original target and expected worker revision; the PR and integration tips stay pinned
  until integration. Only the expected pending lane merge is allowed in the run worktree during that step.
- Workspace PR by approval (ADR 0163). The module sets the bridge's requester with `BridgeKey.setPrRequester`, so
  the bridge does not depend on it. `open_pr` (bridge `POST /api/bridge/workspace/pr`, refusing read-only callers
  with 403 `read_only_chat` and planner chats with 403 `planner_workspace`)
  refuses, before it files anything, a workspace that cannot be published or has no base (422 `not_supported`), an
  open PR (409 `pr_exists`), and an open request (409 `workspace_pr_asked`, naming it). A worktree with uncommitted
  files is 409 `uncommitted_changes`, which names them; gitignored files do not count. Otherwise it files a
  `workspace-pr` approval with the base the tab shows (workspace base, else project default). `github_pr_asks`
  records approval, requester, branch and head at filing. The user may edit the title and body, not the workspace
  or base (422 `approval_workspace_changed`). Approval uses the Publish path. `decided` deletes the ask row.
  Nothing is pushed before approve; decline pushes nothing. Without this module the route answers 422 `not_supported`.
- Task PR decisions (ADR 0263; grants and evidence in section 12). `open_pr` and `open_run_pr` still
  file one ordinary approval. With a task grant, `github_pr_proposals` binds its ID, requester, branch pair,
  repository, tips, exact text, grant and cumulative review digest. Only the proposal's own evidence recheck
  can see past the pending approval. No new cumulative review can start while it waits.
  - The original primary Project Agent gets a chat-bound delivery. `read_task_pr` and `decide_task_pr` use
    `POST /api/bridge/task-pr/read` and `.../decide` with the parent credential, approval ID and version.
    No HTTP receipt cache: recheck access each time. While pending, pages share one in-memory inspection
    for the proposal version, which includes the evidence digest. Discard it when the proposal leaves pending
    or retention deletes either chat or workspace. Decision and dispatch verify evidence again. The decision's
    tool call ID travels in the body.
    Read from offset zero through every page of the scope, plan attachments, lanes, proposal, reviews, tests,
    proofs, gate results and cumulative diff. The server records the contiguous range served, not comprehension.
    It never sends raw sessions, gate logs or chat history. Unreadable evidence goes manual rather than being cut.
    Recheck the caller and pending version before returning each page. Task PR inspection does not filter
    the packet or the decision reason by content (ADR 0272).
    A stale version, prior decision or takeover still gives `task_pr_stale`; access failures disclose no reason.
  - One explicit `open` or `open-and-merge` within the user's ceiling needs complete inspection and unchanged
    evidence. `refer` gives a public reason. Missing evidence, revocation, changed chats, cancellation, delivery
    failure, a turn without a decision or an interrupted inspection at restart leave the original manual route.
    No retargeting or second question. Home and approval reads include optional `taskPr` status. The user can
    `POST /api/github-pr/proposals/:id/takeover` with `{ version }` before editing. Manual approve or decline
    also takes over before acting. The decision and manual paths compete for the same pending row.
  - Before a send, changed tips can require fresh review. The user can `POST /api/github-pr/proposals/:id/withdraw`
    with `{ version }` on a pending proposal or one released after failed verification. Check the same live grant,
    clean checkout, destination and forward base ancestry. Only changed tips qualify. Retire the old approval as
    `superseded`, not declined. User withdrawal does not start review. A new proposal needs another cumulative
    certificate, complete inspection and its own decision. A decline, takeover, referral or sent revision cannot
    use this route.
  - **Automatic base recovery** ([ADR 0268](decisions/0268-task-pr-base-recovery.md)). During final review,
    filing, inspection (including cached pages) and decision, distinguish a forward base move from unavailable
    evidence, lookup failure or other drift. Only an unpublished, unclaimed task with the original active owner,
    grant, scope, destination, clean head and intact evidence qualifies. Verify the old base is an ancestor of
    the new one and use `git merge-tree --write-tree` on the pinned base and head. Require a clean result that
    changes the base tree. Do not check out, merge or push anything.
    - One row per task workspace in `github_pr_recovery` reserves the branch and records the attempt across
      restart. Task PR activity shows the phase and reason. Supersede any pending proposal in the reservation
      transaction, cancel delivery and discard the inspection. A `github-pr.task-review` job rechecks the source
      and starts the same pipeline in review-only mode for the workspace orchestrator or run coordinator. The
      start transaction records its ID. Keep legacy plan checks, lane integration, test manifests, proof and
      artifact versions, reviewer settings and gate definitions. Run independent review and all gates again.
    - On success refile through the original workspace or run request with the same text and fresh evidence.
      Without a proposal yet, tell the owner to file normally. Require a new version, delivery, complete read
      from offset zero and new decision. A conflict, second move, failed verification or stopped review cannot
      trigger another automatic run. The reservation is separate from a publication claim.
  - `receiveTaskPr` records a claim in `github_pr_task_sends` and starts a durable `github-pr.task-send` job in
    the decision transaction. One target (repository and branch) can have one claim. An in-process reservation
    covers ordinary publication through adoption. The Git provider checks other pushes too, including `push_line`
    and finished-run pushes. While a task approval is open use that approval, not the PR tab. A manual send
    consumes delegation. Discovery skips a branch under publication before and after the GitHub lookup. It checks
    the returned PR's repository and branch across workspaces. A pending task, claimed or opened target, or
    retained lock for an unresolved send prevents unrelated adoption.
  - Each send checks the exact proposal, live participants, grant, approval, run and cumulative evidence again.
    Only the sending job's verification can expect its pushed tip, then the created number, instead of absence.
    Record intent before each write. Push the full OID without force to the verified URL, requiring a new-branch
    receipt. Create with the exact title, body, head, base and explicit GitHub repository. Verify the returned
    number and canonical URL against the open same-repository non-draft PR, text, branches and both tips. Commit
    adoption, watch, card move, approval completion, requester delivery and run finish together. Only the registered
    task handler can complete that claimed version without a Home click. Home shows progress or recovery instructions.
    The opened notice clears when the matching PR is merged or closed and no publication operation remains unresolved.
  - Restart can resume verification before push, after acknowledged push before create, or after a recorded create
    receipt before adoption. A send intent without its receipt means an unknown outcome. Check the remote read-only,
    never infer success or issue the call again. A pre-push blocker leaves the single manual approval. After dispatch,
    an unverified result, partial push or interruption locks further sends and supersedes the approval. Inspect and
    resolve on GitHub; the server does not undo a push, close a PR, or clear this lock automatically. Retention
    drops the workspace records. For unresolved sends it keeps only hashes of the line and target to prevent reuse.
  - Local changes or external writes can race the last read. An exact non-force push cannot substitute a different
    commit or rewrite history, but could fast-forward a branch that appeared just before the push. A non-creation
    receipt stops publication. GitHub creates by branch names, not expected OIDs. Either tip can move during create
    or after verification. Revocation stops future sends, not one already dispatched. The job keeps delegated origin,
    decision, version, operation times and number, never sets `merge_when_ready`, and permits no automatic updates.
  - Adoption records the posted tip and arms only `open-and-merge`. `github_pr_task_events` records opening,
    disarm, dispatch and outcome with actor, time and revision references. The existing watch never requests
    automatic fixes for a delegated PR. It rechecks the grant, participants, approved proposal and exact
    certificate. Only this check sees the original pre-publication comparison and the finished run as running;
    the approval must now be approved and the live run finished. It verifies the owned clean tip, repository,
    branch pair, original PR, text and both OIDs. A pinned GitHub GraphQL read checks close/reopen history,
    unresolved threads, check count and merge state. Pending checks, required review and GitHub's explicit
    `UNKNOWN` mergeability or merge-state calculation wait for another poll. Never send until both reads
    establish readiness. Failure, other ambiguity, drift, revocation, cancellation or a stopped watch
    permanently stops conditional merge.
  - A ready poll sends one repository-pinned merge commit with `--match-head-commit` at the original head.
    GitHub guards the head, not the base. The Merge button still works by explicit user confirmation after
    disarm. Both paths and user updates share one durable dispatch claim. An interrupted or uncertain write
    gets a read-only lookup, never another send. Check GitHub manually. Home and the owning chat get the result.
  - Later changes, including finished-run merges, stay local. `push_line` and ordinary Push stay locked even
    after revocation. With the first push intent Git stores line and destination hashes in `vcs_git_reviewed_lines`
    to refuse those pushes if `github-pr` is disabled, even after deletion for an unresolved send.
    The PR tab checks the pending diff and tips on a new revision or explicit refresh, not on every watch
    poll. Refresh after a review finishes on the same commits. Only a fresh cumulative certificate covering
    the posted tip too enables one user-confirmed fast-forward. Recheck the approved update, exact tips and
    destination at dispatch. Push the pinned commit without force. As with opening, an external change can race
    the last check; an unexpected push receipt locks further sends. Revocation does not prevent a separately
    confirmed update. No update restores merge permission.
- Resubmission (ADR 0244). `github_pr_declines` keeps the declined approval, requester, decision time, filed
  branch, head and base by workspace. A repeat decline replaces it; adopting a PR clears it. A bare decline
  starts no work. Only by direction, refile unchanged code with revised text without repeat review: same clean
  commit, branch and base, never a guess from missing history. Always file a fresh approval.
  - For a recovered decline without a recorded branch, target a full review on the registered workspace branch
    against the original base. The missing head stays unknown, so even a text-only refile needs that review.
  - For ordinary resubmissions `github-pr` checks the requesting chat's evidence before filing and again before
    pushing. Initial workspace proposals with pipeline history also revalidate the filed evidence (section 8).
    The ask's `refines` links the decision; approval checks
    the filed branch, base and commit again and pins the push. A mismatch or missing evidence refuses publication
    (409 `stale_proposal` or `pr_review_required`). Decline a stale request and submit a fresh one. Initial,
    run and manual publications do not use the refinement check.
- Merge when checks pass (ADR 0164). The user may approve a `workspace-pr` approval with `mergeWhenReady: true`
  ("Open and merge when checks pass"); the filed subject never has it. The PR row stores it (`merge_when_ready`).
  For such a PR, each poll reads the row again after it reads GitHub and, while the choice and the watch are on and
  `mergeBlocked` finds nothing, runs the Merge route's command with the head it just read, logs one line, and reads
  the PR again, so the merged state ends the watch and moves the card. A refused merge stores gh's message, counts
  no try, and backs off as a failed read does. Conflicts with the base go to the chat once per head (`conflict_head`),
  also while checks run, in the same message and run of tries as failed checks. When the run of 3 tries ends, the
  choice turns off and the waiting message names the PR and the reason. `DELETE .../merge-when-ready`, Stop
  watching, and a merged or closed PR turn it off; only an approval turns it on.
- A PR opened outside pi-spore for the workspace's branch (an agent's `gh pr create`) is found and shown, with the
  watch off. `gh pr view <branch>` looks at open, merged, and closed PRs: the newest open one, else the newest.
  pi-spore looks:
  - on `GET ...?refresh=1`;
  - when a chat of the workspace ends a run (its status leaves `busy`);
  - in one `github-pr.discover` job (key `all`, one `look` step) at server start, then every 5 min (module option),
    over every active workspace.
  A look skips a workspace that is not active, has no folder or own branch, cannot be published, or has no card
  outside Done. Without a stored PR it finds one by branch. A stored open PR with the watch off is read again, so
  it is followed to merged; the watch job follows a watched one. A found PR never turns the watch on. A gh failure
  (no GitHub remote, no login) is logged once per workspace, in one line, and the look goes on.
- Tables: `github_pr_prs` (one per workspace: number, the last view as JSON, watch state, tries, the head whose
  failures were sent, the last clean head, message, poll times, the merge-when-ready choice, the head whose
  conflicts were sent, and why an archive after the merge did not happen),
  `github_pr_sent` (bot comments already sent), and
  `github_pr_tries` (each automatic message, for the tab), and `github_pr_asks` (the open `workspace-pr` approval
  of a workspace).
- Watch (R9.2), a `github-pr.watch` job per watched PR (section 6), keyed by the workspace, with one `poll` step.
  Each poll's writes (the view, the delivery, the sent marks, the try, the next poll time) commit with its
  checkpoint, so a restart resumes at the saved next poll time and never sends twice. Parking or archiving
  cancels the job; resuming starts a new one. Only the job sends; a refresh or a push only stores the view:
  - Each poll reads the PR. 30 s after a change (head, checks, mergeability), doubling to 5 min while nothing
    changes.
  - When no check on the head is pending, it reads the bot comments. If a check failed on a head not handled yet,
    or a bot left comments not sent yet, it sends one message to the active orchestrator chat (`AgentsKey.deliver`):
    each failed check with its link and the last 80 lines (8 KiB) of its failed log (ANSI codes removed, at most 5
    logs), then the bot comments with file and line, then "commit and push again; do not force-push; do not merge".
    The delivery, the sent marks, and the try count commit in one transaction.
  - A bot is an account GitHub types `Bot` (Q14: their comments go to the worker; people's do not).
  - At most 3 tries in a row (module option). A head with every check passed and nothing to send ends the run. After
    3 tries, or with no orchestrator chat, the watch is `waiting` with a message, and sends nothing until the user resumes
    (`watch on`), which starts a new run and sends the current failures again.
  - A merged PR moves the card to Done; a merged or closed PR ends the watch (`done`). A PR first seen merged
    moves the card to Review (`PR #n opened`), then Done (`PR #n merged`), unless a card of the workspace is in
    Done already. A closed unmerged PR moves nothing.
- Auto-archive (ADR 0197). When a PR becomes merged, wherever that was seen, the module starts a
  `github-pr.auto-archive` job keyed by the workspace, in the same commit. Its one `archive` step does nothing when
  the workspace is not active or parked, `WorkspacesKey.archiveOnMerge` is false, or the stored PR is not merged.
  A chat that is busy, starting, or waiting, a chat with helpers running, or a workspace working label stops it.
  Otherwise it calls `WorkspacesKey.archive(id, { force: false })` and logs one line. A stop or a refusal stores
  the reason in `archive_message`; Home shows `PR #<n> merged; archive <workspace> by hand` until the workspace is
  archived. It never retries. A status read that fails while `WorkspacesKey.archiving()` names the workspace, or
  after its folder is gone, answers with no local state.
- Topic `github-pr:<workspace id>` sends the status on subscribe and after each poll.

| Route | Does |
|---|---|
| `GET /api/github-pr/workspaces/:id[?refresh=1]` | The status: publishable, form defaults, the PR, watch state and tries, the local head and uncommitted count. `refresh=1` asks GitHub first. |
| `POST /api/github-pr/workspaces/:id/publish` `{ title, body, base, draft?, confirm: true }` | Pushes and opens the PR (201). An open PR is 409 `pr_exists`. |
| `POST /api/github-pr/workspaces/:id/push` `{ confirm: true }` | Pushes new commits to a nondelegated PR's branch. |
| `POST /api/github-pr/workspaces/:id/update-preview` `{}` | User only. Returns the delegated PR's pending diff and exact reviewed target or blocker. |
| `POST /api/github-pr/workspaces/:id/update` | User only. Confirm the preview's number, repository, line, base, base OID, posted head, local head and digest with `confirm: true`. |
| `POST /api/github-pr/workspaces/:id/watch` `{ on }` | Turns the watch on (a new run of tries) or off. |
| `POST /api/github-pr/workspaces/:id/merge` `{ confirm: true, headId }` | Merges the PR with a merge commit (ADR 0142). |
| `DELETE /api/github-pr/workspaces/:id/merge-when-ready` | Turns off "merge when checks pass" (ADR 0164) or stops conditional merge. No PR is 404 `no_pr`. |

CLI: `pi-spore pr status <workspace> [--cached]`, `pi-spore pr open <workspace> [--title t] [--body b] [--base branch]
[--draft]` (the form defaults fill what is not given), `pi-spore pr push <workspace>`, and `pi-spore pr watch
<workspace> on|off`. `pr status` sends `?refresh=1` by default; `--cached` reads cached status without refreshing
GitHub so it works under a Project Agent's `readApi` token.

- The web module adds a PR tab (after Changes) and a "Pull request" panel in Details. The tab asks GitHub on open
  (`refresh=1`) and follows the topic. Without a PR it shows the publish form (title, description, into branch,
  draft) and a warning about uncommitted files; "Push and open PR…" shows a confirm that names the branch and says
  the push is visible to others. With a PR it shows a header card (number, title, state, branch → base, review,
  conflicts), a Push… confirm when the workspace has commits the PR lacks, the checks with state chips and links,
  and the watch: state, tries, last and next look, the message, Resume and send again, Stop watching, and the tries
  so far.
  A Merge button asks `Merge #n into <base> with a merge commit?` in the `useConfirm` dialog; while
  `mergeBlocked` is set it is off, with the reason in its tooltip. The Details panel shows the number, state,
  failing checks, conflicts, and "Waiting for you". With the choice on, the watch shows "Will merge when checks
  pass" and Turn off, with no confirm. Home shows a `workspace-pr` approval with the title and description to edit,
  and Open PR, Open and merge when checks pass, and Decline. The description opens as rendered Markdown; Edit
  shows a tall, resizable textarea, and Preview renders it again.
- "Waiting for you" is also a Home item (a `github-pr` Home source, ADR 0155). Not built yet: PR tools for agents
  (they come through spore-bridge).

## 11f. Artifacts

See [ADR 0070](decisions/0070-artifacts-per-workspace-and-project.md). Requirements R14.

- The `artifacts` module (core, requires `projects`, `workspaces`) keeps files outside every working copy and Git:
  `~/.pi-spore/artifacts/workspaces/<workspace id>/` and `~/.pi-spore/artifacts/projects/<project id>/`. The disk
  holds the content. The table `artifacts_artifacts` holds, per scope, owner, and path, the agent that wrote it last
  (none for the user), the workspace it was promoted from, and the time. A file put there by hand shows with its
  modification time.
- Paths are relative, with `/` between folders, at most 255 characters, without empty, `.`, or `..` parts,
  backslashes, or control characters (400 `bad_path`). Reads use `readFileInside` (`@pi-spore/module-api/node`):
  after resolving symlinks the file must be a regular file inside the owner's folder (403 `outside_root`). Writes
  make folders one at a time and check each real path, and open the file with `O_NOFOLLOW`. At most 10 MiB per
  file (413 `artifact_too_large`).
- Other modules use `ArtifactsKey`: `list`, `read`, `write`, and `promote`. The existing artifact tools keep
  their scopes. The planner's separate `listEvidence` and `readEvidence` operations need only the retained
  workspace and its artifact folder. They exclude links, hidden paths and `config.local.toml`.
  Workspace and file lists return up to 25 matches, a total and `nextOffset` if more remain. The artifact list
  counts omitted entries and refuses trees over 10,000 entries. Missing records or files and unavailable reads
  give errors, not empty lists. File references include relative path, size and recorded update time. Reads add
  a SHA-256 digest. Pass it back with `nextOffset` as `offset` to detect changes across 8,192-unit UTF-16 pages
  of UTF-8 text. PNG, JPEG, GIF and WebP files up to 3 MiB with matching signatures return as Pi image blocks.
- Routes:

  | Route | Does |
  |---|---|
  | `GET /api/artifacts/workspaces/:id`, `GET /api/artifacts/projects/:id` | `{ artifacts }` of that folder, by path. |
  | `GET /api/artifacts/{workspaces,projects}/:id/file?path=` | The bytes, typed by extension, with `nosniff` and a `sandbox` CSP. |
  | `POST /api/artifacts/{workspaces,projects}/:id/file` `{ path, content }` | Creates or replaces a text file, written by the user. |
  | `POST /api/artifacts/workspaces/:id/promote` `{ path }` | Copies a workspace file to the same path in its project. The original stays. 409 `artifact_exists` if the project has that path; a promotion never replaces. |
  | `POST /api/artifacts/{workspaces,projects}/:id/open-folder` `{ path }` | Opens the folder that holds the file in the file manager of the server's computer (`xdg-open`, `open`, or `explorer`; 501 `unsupported_platform` elsewhere). The real path must be inside the owner's folder (403 `outside_root`). A request with `X-Forwarded-For` or `Tailscale-User-Login` answers 403 `not_local`. |
  | `GET /api/artifacts/local` | `{ local }`: false when those headers are present, so the web can hide the button. |
  | `GET /api/artifacts/workspaces/:id/view?path=` | A Markdown or image file for the viewer, from the workspace folder or its two artifact folders. Other extensions answer 415 `not_viewable`, so `.env` and other repo files stay unreadable here. |

- Topic `artifacts:<workspace id>` sends `{ type: "artifacts", workspace, project }` on subscribe and after every
  write or promotion. A project change goes to every workspace of the project.
- Nothing deletes artifacts: not archive, not retention, not removing a project (R14.3, ADR 0121).
- Web: an Artifacts tab on the workspace lists both scopes, shows the selected file, and promotes workspace files.
  When `GET /api/artifacts/local` says `local`, each row also has Open folder; otherwise the button is hidden.
  The viewer renders Markdown (images in it show as links and never load, ADR 0061), shows images, puts HTML in an
  `<iframe sandbox="">` (no scripts, no same origin), and shows other text as code. In the chat, a link to a local
  `.md` or `.markdown` file opens the same viewer in a dialog through the `view` route. The agents module offers this
  slot as `AgentsWeb.setFileLink`; without it the link stays plain.
- Chat references ([ADR 0267](decisions/0267-chat-artifact-links.md)) are ordinary Markdown links:
  `[Plan](artifact:project/plans/plan.md)` or `[Report](artifact:workspace/reports/report.html)`. Only chat
  link destinations accept this scheme. The path follows the artifact rules above. Spaces (`%20`) and UTF-8
  characters can be encoded, not path syntax. No `%`, `:`, `?` or `#` in the decoded path. Invalid references
  and references without an owner stay inert. The chat supplies the selected agent's workspace ID. For a stage
  inspected from another workspace, it gets the project from `GET /api/workspaces/:id` for the stage's workspace.
- `AgentsWeb.setArtifactLink` supplies the card. HTML and image thumbnails load only in view. Each open reads
  the current scoped `file` bytes. HTML uses an empty sandbox and a `srcdoc` policy allowing inline CSS and
  embedded data images and fonts. Download original uses the fetched bytes as an octet-stream blob, not a URL
  that opens the document. `AgentsWeb.setProjectArtifacts` shows the project rows of the planner's artifact
  subscription in Work and in the phone Chat actions sheet.
- The artifacts web module (requires `workspaces`, `agents`, `attention`) also sets `AttentionWeb.setArtifactLink`:
  a question's Read button opens the file in the same viewer in a dialog, through the `file` route of its scope.
  Escape closes only the dialog, so the question keeps its step and draft (ADR 0200).

## 11g. Agent graph

See [ADR 0176](decisions/0176-live-agent-graph.md). Requirements R3.3, R6, R7, R15.

- The `agent-graph` module (requires `projects`, `workspaces`, `agents`, `pipelines`, `runs`) builds one live picture
  of every agent that works now, as trees. Its one table, `agent_graph_positions`, holds where the user dragged each
  node (ADR 0176, card 4). It reads the other modules only through
  `WorkspacesKey`, `AgentsKey` (`get`, `inWorkspace`, `isClosed`, `liveState`), `PipelinesKey` (`get`,
  `runsOf`), and `RunsKey` (`runOf`, `laneOf`). The build is `buildGraph` in `modules/agent-graph/src/graph.ts`.
- Trees, for workspaces in state `active` only, not the planner workspace, oldest workspace first:
  - A run workspace gives a `run` tree: root the coordinator chat, one group per lane whose workspace is active and
    that has a pipeline run. A lane workspace gives no tree of its own.
  - Any other workspace with an active worker chat that is not closed gives a `workspace` tree: root that chat, one
    group per pipeline run that is `running` or `waiting_user`, plus the newest run when it ended.
  - Side chats and planner chats are not in the graph. Nodes use the chat's `statusSince`, or its creation time
    for a closed stage chat.
- A group (`GraphGroup`) has the pipeline run id, workspace, lane id for a lane, a name (slice name, lane name, or
  pipeline id), the run state, the current stage and round, `live` (state `running`), `merging` while the run
  merges that lane (the lane's `mergeStep`, such as `gate test`, else `merging`; ADR 0150), and its steps in pipeline
  order. A started agent stage gives one step per turn with its round and agent. A gate stage gives one `gates`
  step with the gate names per gate run (`PipelineRun.gateRuns`), with id `<pipeline run id>:<stage index>:<round>`.
  Its state comes from the gate run. A stage not started gives one `waiting` step. A parallel group (ADR 0178)
  gives one row of review and gate steps, every step after the first with `beside: true`. Legacy records can
  also have fix and polish turns and multiple rounds. A step whose agent retention deleted has no agent.
  A step can carry an `outcome` (ADR 0188, `outcomeOf`): a done review is `approved` or `revise` (with `findings`, the count, when there
  are any), another done turn `reported`, a done gate step `passed`; a running step of a run with `blocked` is
  `blocked` (with `note`, the message), else a running turn with an open question is `asking`.
- An agent node (`GraphAgent`) has its id, workspace, kind, role, title, status, `workingFor`, model, routed model,
  `since` (from `AgentsKey.attention`, else its creation time), and `helpers`: one per `running` step of a
  `running` child run, with id `<child run id>:<step index>`, agent name, model, current tool, and start time. One
  stage agent can back several steps; its helpers show on its last node only.
- `GET /api/agent-graph` answers `{ trees }`. Topic `agent-graph:trees` sends `{ type: "graph", trees }` on
  subscribe and again after a change, at most once per tick (`setImmediate`). Changes come from `AgentsKey.onChange`
  and `afterWorkerChange` (a workspace's first chat), `PipelinesKey.onChange`, `RunsKey.onChange`, and the
  workspace state change and delete hooks. Nothing polls.
- Saved places (card 4): each tree carries `positions`, the saved x and y by canvas node id
  (`tree:<workspace id>`, `group:<pipeline run id>`, `step:<step id>`; `treeNodeId`, `groupNodeId`, and `stepNodeId`
  in `packages/shared/src/agent-graph.ts` make them). `PUT /api/agent-graph/positions` with `{ node, x, y }` saves one
  place under the workspace of the tree that shows that node and answers `{ ok: true }`. An id of no node in the
  graph, a helper id among them, answers 400 `unknown_node`, naming it. `DELETE /api/agent-graph/positions` clears
  them all, for the canvas's "Reset layout". A workspace's rows go when it is archived or deleted; a parked one keeps
  them, since it can resume. One `graph()` in `server.ts` builds the graph with its places, and `GET`, the snapshot
  for a new subscriber, and every event use it.
- A helper that stopped running is in the next topic event once more, with state `failed` (its step or run is
  `failed` or `rejected`) or `done`, so the canvas can pop it in the right color; one more event drops it. `GET` and
  the snapshot show running helpers only. Foreground helpers are the parent's `subagent` tool call and are not
  nodes.
- Web: the module fills the directory's Graph view (`#/workspaces?view=graph` and
  `#/workspaces/in/<project>?view=graph` with only that project's trees) through `WorkspaceView.setLanding`,
  with the label "Agent graph" and the `SporeLogo` icon
  for the list header's link. `canvas.tsx` draws the graph with `@xyflow/react`; it
  subscribes to `agent-graph:trees` and redraws from each event, so an archived workspace's tree leaves at once.
  The canvas, layout, and graph styles load with Graph; a failed chunk leaves the rest of the page
  mounted and offers a page reload.
  - Layout: `layoutGraph` in `layout.ts`, a fixed tree layout with no library. Desktop: trees side by side, oldest
    first; in a tree, the root on top and its groups side by side; steps top-down. Phone: trees and groups stack,
    the root thread down the left. Each pod reserves one row per helper under it. A step with `beside` runs in one
    round with the step before it (ADR 0178): on a desktop a round's steps sit side by side, and the group widens one
    column per member past the first; on a phone they stack. Each step's threads start at every step of the round
    before it, so a step forks into a round and the round joins into the next step. The live route ends at the last
    round with a running step: it runs through each earlier round's first step to every running step.
  - Nodes: a tree box (the root pod is its drag handle, so dragging the root moves the tree), a group panel, and a
    step pod. Every pod with an agent links to `#/workspaces/<workspace>/chats/<agent>`. A drag's end sends
    one `PUT /api/agent-graph/positions`; the canvas draws each node at this mount's drag, else at its tree's
    `positions`, else at the automatic place. A step's place is relative to its group, so a moved tree keeps its
    children, and helpers move with their pod. Reset layout sends `DELETE /api/agent-graph/positions`. A failed save
    shows its error over the canvas until the next one works. Fit fits the graph; zoom, pan, and pinch are React
    Flow's.
  - Look (the approved mockup): roots `--accent` (coordinator) or `--accent-strong` (chat); a step pod takes its
    look from the step's own `state`, never its agent's status: working `--run` and breathing, done idle gray,
    waiting an outline, failed `--fail` with an X. A root, or
    a running step, whose chat waits for the user (`waitShows`, read through `AgentsWebKey.useUserWaits`) is
    `--warn` with a steady glow and reads "waiting for your answer". A step with an `outcome` shows it in place of
    its state text (`approved · sonnet 5.5`, `revise · 2 findings · sonnet 5.5`), and its ring takes a tone:
    `--ok` (approved, passed), `--warn` (revise, asking), `--fail` (blocked). A blocked step's hover adds the
    blocked message. A legacy fix step reads `fix r<round>`. In a live
    group, the threads from the root to the running step take the root's color and carry SVG drops. A group with
    `merging` is live too: a `merging: <step>` line in `--run` under its name (its steps move down one line for it),
    and a live thread from the root to its first step; its steps keep their own looks. Reduced motion:
    no drops, no breathing.
  - Helpers (`helpers.tsx`): small spores inside their parent pod, so they move with it and a click opens the
    parent's chat. Hover shows the current tool; a touch screen shows it inline. `useHelpers` keeps their life on
    the client: a helper new after the first snapshot buds (600 ms), an ended one or one that left the list pops
    (about 400 ms; a failed one flashes `--fail` first), then leaves state on `animationend`. Reduced motion: a
    fade.
  - No trees: "No agents work now." and a link to the New workspace page.
- In the Run tab, the web module uses `RunViewKey` from `runs`, not the directory graph's topic or saved positions.
  The compact graph loads on demand and reuses the pods and thread paths. For a coordinator it combines
  `dependsOn` with lower-wave barriers, excluding declined lanes. It removes transitive shortcuts before
  checking for a fork or join. Ownership alone never qualifies. Lanes without a current execution open their
  section in Agents. For a pipeline, only a multi-member `stageGroups` group qualifies. The graph uses the
  same steps and rounds as the directory graph, including gates alongside reviews. Only the
  latest gate round can target gate details; other rounds open the containing execution.

## 11h. Local Hermes history and providers

The dedicated connector is retired ([ADR 0234](decisions/0234-retire-hermes.md)). `modules/hermes` retains
its module id and the `hermes` and `hermes-chat` migrations, not a client, listener, jobs or settings. Startup
checks unresolved handoffs, chat runs, controls, jobs and queued agent deliveries before recovery (section 4).
Projects reserves the old global `hermes` section even if the archive is disabled. Settings neither lists nor
accepts writes to it. Existing values, credentials, remote profiles and network rules are left alone.

Only the user token can read the archive. `GET /api/hermes/history` lists local handoffs and sessions with
title, creation date and status. `GET /api/hermes/history/handoffs/:id` reads direction, request, result,
resolution and session id. `GET /api/hermes/history/sessions/:id` lists saved prompts with times and states.
The queries omit internal prompts, keys, controls, tool payloads and errors. There is no bridge or peer API.

Settings → External agents links to `#/settings/external-agents/history` only when the list is nonempty.
The detail route appends `/handoffs/:id` or `/sessions/:id`. No old page or redirect remains. The browser
renders plain text. Full chat replies were never stored here; see [recovery](messaging.md#local-hermes-history).

### Retired Providers workflow

`modules/providers` retains only its server id, migrations for `providers_probes` and `providers_applies`,
and its startup check ([ADR 0235](decisions/0235-retire-providers.md)). It has no dependencies on other
modules, jobs, handlers, tools or web entry. Manifests are ordinary project artifacts, not instructions.

Startup refuses an unfinished apply, a partial rollback, an undecided `provider-apply` or `provider-route`
approval, or a pending delivery of such a decision. Agents supplies pending headers. Attention checks approval
ids even when a message moved to another chat. If retention removed the approval, its original request title
identifies provider decisions. A missing title also blocks startup.

Probes were recorded only after completion. A route kept its approval open through the write. Rollback could
restore routing and stop before restoring Pi, leaving the row `applied` or `failed`. For such multi-file rows,
Providers compares the current files with recorded backups in memory. A mix of before and after states blocks
startup. A missing file counts as before only if it did not originally exist. No file contents are logged.
Startup does not decide, retry or restore anything.

Existing Pi registrations and key paths, local targets and tiers remain in use. Trusted model servers
(section 13) use a separate catalog and do not import old data. See [private recovery](messaging.md#provider-recovery).

## 11i. Assistant messaging

These are external assistants, including loopback clients. Their automatic answers stay tool-free and outside
human chats. The local planner bridge in [11b](#11b-home-and-questions-attention-module) uses neither listener.

`modules/messaging` owns remote setup ([ADR 0226](decisions/0226-scoped-assistant-messaging.md)) and
separate local and remote conversations ([ADR 0236](decisions/0236-shared-local-messaging.md)).
Under `/api/messaging/assistants`, the main server requires the user token. Mutations require a fresh
`Idempotency-Key` per operation. Retry the same request with the same key.

| Method and suffix | Result |
|---|---|
| `POST` `{ label, projectIds }` | Enroll an assistant and issue its credential (201). |
| `GET` | `{ assistants }`, including revoked identities. |
| `PUT /:id/grants` `{ projectIds }` | Replace the whole set. An empty list ends all grants. |
| `DELETE /:id` | Revoke the assistant permanently and end all grants. |

Settings → External agents (`#/settings/external-agents`) loads the list and registered projects. It shows
assistant ids beside labels and distinguishes same-name projects by slug. Active means at least one grant on
a registered project, not a connection. Before enrollment or access edits, the page explains paid calls,
project disclosure and refresh access to all trusted aliases. Manage servers opens the existing Model servers
panel through `AgentsWebKey`. The panel and alias list share one result. Revoke asks for confirmation by name and id.
After a change, even if the response is lost, the page rereads access. Retry repeats a read, never a mutation.

Setup mutations return the assistant's id, label, creation and revocation times, credential file location and current
project grants. Only the server chooses ids and file names. It creates the private file exclusively before
committing access. The operator transfers the credential privately. SQLite holds only its SHA-256 verifier in
`messaging_assistants`. Revocation invalidates the bearer regardless of any remaining file copies.

`messaging_grants` retains ended rows. Unchanged projects keep their grant ids; regrants get new ones.
`messaging_setup` records successful changes and their nonsecret results in the same transaction. Even before
core caches a response, or after it expires, a retry cannot issue another credential or restore removed access.
A replayed response describes the original change. Use `GET` to see current state.

Under `/:assistantId/projects/:projectId` on the same desktop routes:

- `GET /thread` returns `{ entries }` in insertion order, including ended grants. Each has an id, grant id,
  author, text and creation time. Assistant entries include kind, status and reason. Replies name the request id.
- `POST /replies` `{ grantId, requestId, text }` addresses the assistant on that grant. It returns the user
  reply (201). The first reply answers an open question. Follow-ups do not change terminal outcomes.

The desktop user also reads `GET /api/messaging/local-threads`, an array of `{ projectId, grantId }`.
The first local submission on a registered project creates its internal grant and request in one transaction.
The reserved `local` owner has an empty verifier, no credential and no entry in setup or bearer lookup.
Its grant is a thread key, not permission. No existing grants or history move. Local desktop requests use
`local` as `assistantId` on the same thread, reply and Home routes. `sender` appears only as optional
`from` on desktop thread requests. It is self-reported, never part of access checks or model evidence.

Messaging contributes the external list and thread through `WorkspaceViewKey.setExternalAgents`. Agents
lists one Local row after first use and a row per current remote grant on each registered project.
`#/project-agents/external/:assistantId/:projectId/:grantId` filters the desktop thread to that grant.
The view is keyed by destination. Reply on a notice or question names the assistant, project and request
and sends only the user's text with the target ids. A new selection
drops the draft. The page refreshes visible threads every 10 seconds and on return to the tab. Reads create
no workspace, chat, model turn or attention item. Missing or ended access returns to the directory.

For remote peers `MessagingLookupKey` resolves a bearer and project id to assistant, project and grant ids or no access.
The service checks project registration through `ProjectsKey` and verifies the exact live grant after the
project read, in the same transaction as each operation. `messaging_entries` stores requests and replies
in one sequence. Peer submissions and user replies store their retry keys with the entries.
A peer retry for the same assistant and project returns the same request id and current status. Local
clients share retry keys within a project. The original sender label wins even if changed or omitted.
Changed content or a key from an ended grant gets 422, never a new request. Peer calls bypass the desktop
response cache.

`MessagingPeerKey` exposes three bearer-first calls, not routes on the main server. The loopback listener
passes a server-only symbol instead of a bearer to the same implementation:

- `submit` takes an `Idempotency-Key` and `{ projectId, kind, text }`. A `notice` is `delivered` when recorded,
  not necessarily read. A `question` starts `accepted`. A `model_change` takes `server` instead of `text`.
- `status` takes `{ projectId, requestId }`. Both calls return `{ requestId, status, reason }`. The reason is
  null unless a question failed (`unavailable` or `declined`) or discovery failed (`unavailable`).
- `replies` takes `{ projectId, requestId, after?, limit? }` and returns `{ replies }`, each with `id`,
  `author` (`user` or `recipient`), `text` and `createdAt`. Pass the last reply id as `after` to poll for
  more. The default limit is 50, maximum 100. No push.

Local and current remote threads can signal a global trusted server alias ([ADR 0228](decisions/0228-model-change-receipts.md)).
The `model_change` entry stores the alias as its text, so the retry comparison includes it. The same row
is the durable operation: `refresh_state` starts `queued` with status `accepted`. The first submission waits
for discovery. After checking the project and original grant again, messaging commits `running` and calls
`AgentsKey.refreshModelServer` without yielding. It checks access again before publishing the result on that
entry. No agent turn, job event or reply. Notice text never triggers discovery.

Success (`refreshed`) or an unknown alias (`informational`) clears `refresh_state`. A failed discovery
leaves `unresolved`. Startup resumes queued entries in the background. It treats `running` as `interrupted`
without calling the catalog again. Both failures show only `failed` / `unavailable`. An ended grant cannot
resume work or publish a late result. Ending access does not undo a discovery already dispatched.

Only a trusted consumer can use `MessagingRecipientKey` to mark a question delivered, answer it with external
reply text or mark it failed. It must supply the original assistant, project, grant and request ids. Automatic
answers use the same transitions ([ADR 0229](decisions/0229-isolated-project-answers.md)).

A new `question` adds `answer_state = queued` and an `attempt_id` on its request row. Old questions
stay untouched. A single consumer per grant takes rows in sequence. It returns the initial receipt without
waiting for inference. `AgentsKey.answerProjectQuestion` waits for live capacity behind chats, without evicting
an idle chat. The consumer checks the project, grant and queued attempt before launch and context preparation,
then again when claiming `running`. The claim commits immediately before sending the prompt. Completion checks
the same scope and attempt. Answering manually clears pending work. Ending a grant blocks a late result.

The Pi adapter uses `modules/agents/src/pi-question.ts` to run a fresh `pi --mode rpc` with no tools,
session file, bridge token, launch hooks, MCP, skills, templates, context files or extension discovery. Its private temporary cwd is also
its Pi and home directory. It takes read-only snapshots for the selected provider without OAuth refresh tokens.
It rejects command-valued settings, credential environments and keyless API credentials before launching Pi.
It disables automatic retry and compaction. Managed models use the catalog extension. The turn rejects
`spore/auto` rather than loading the router or choosing another model. It confirms the planner role's fixed
model before sending any question. It neither reads nor updates an active chat, creates a workspace, records
a transcript, nor publishes chat events, notifications or model errors.

The server supplies untrusted JSON. `MemoryKey.projectEvidence` searches eligible local docs and project notes
without global memory or source metadata. `WorkspacesKey.projectStatus` uses the bridge's local reader when
available. Send at most three active card summaries and three workspace and pipeline states, without links,
ids or decisions. Include only nearby exchanges from the same grant (up to three earlier notices or questions
and their latest replies, clipped to 640 characters each), matching question terms or the latest exchange for
a short follow-up. No tools to fetch more. Guidance to summarize and omit private material is not a filter.

Only a completed, validated answer becomes a `recipient` reply. A decline ends as `failed` / `declined`.
A missing user decision stays `waiting` internally and `delivered` to the peer. Invalid output and processing
failures stay `unresolved`. Loss of confirmation during dispatch, exit or timeout before settlement, and
`running` attempts found at startup are `interrupted`. Startup resumes `queued` work only. Both failure
states show only `failed` / `unavailable`. Replays return status without another attempt.

Home reads `messaging_problems`, a view of waiting questions and unresolved or interrupted attempts on
live grants without a user reply. It skips missing projects. Each notice uses the durable `attempt_id` as
its key within the source. It shows the project, assistant and plain question or server alias. New problems
notify with generic text (section 11b); other messaging activity is silent.

`POST /:assistantId/projects/:projectId/home` under the desktop assistants route takes `{ grantId, requestId,
attempt, action }` with the notice id as `attempt`. Only `answer` also requires and accepts `text`. The
transaction checks the project, original grant and open attempt. For a waiting decision, `answer` writes a
user reply directly and `decline` sets `failed` / `declined`. For a failure, `dismiss` clears the condition
without changing the receipt. `retry` queues one new attempt on the same request, resets its receipt to
`accepted` and uses the normal answer queue or discovery path. An interrupted call may run again. Manual
replies and loss of access also remove the card. No action delivers to a chat.

`src/listener.ts` starts independent `node:http` servers from global settings in `onStarted`.
`messaging.loopback.enabled` and `messaging.tailscale.enabled` default to false. Their `.port` settings
(defaults 7431 and 7432) must be distinct when both are on. The first binds `127.0.0.1`, the second a
local Tailscale IPv4 address. No fallback or polling. Each rechecks its switch before calling the peer
service. Restart to bind, move or close a listener. Process exit closes both.

Both expose only `POST /submit`, `/status` and `/replies` outside the desktop app. The bound listener
selects the policy, not a header, address or body field. Tailscale requires a messaging bearer. Loopback
rejects Authorization and accepts all registered projects, including future ones. Any local client can read
shared replies, trigger paid answers with private context and refresh trusted servers. Disabling blocks
peer calls without cancelling accepted work or hiding history. See [messaging.md](messaging.md) for guards,
wire format, errors and the operator's separate source firewall rule. No Serve or Funnel.

The scoped CLI in `packages/cli/src/messaging.ts` reads one JSON object from stdin and POSTs directly to
`http://127.0.0.1:<port>/{submit,status,replies}`. Submit requires `--retry-key` and accepts optional
`--from` display text. `--port` defaults to 7431. The CLI rejects `--credential-file`, sends no Authorization
header and reads no credentials. It ignores desktop URL, port and token overrides. It does not follow
redirects, use a proxy, or fall back to another address.
Success prints only validated JSON; errors use safe stderr and a nonzero exit.
The CLI and API do not sandbox a local process or change desktop authentication.

## 11. Unity module

See [ADR 0011](decisions/0011-unity-support.md).

- Detection: `ProjectSettings/ProjectVersion.txt`. Adds traits `unity` and the editor version.
- Worktree copy defaults: `Library/`, `*.csproj`, `*.sln`, with `cp --reflink=auto`. Warns when
  `Temp/UnityLockfile` exists in the main checkout. After the copy, the trait's `afterCopy` hook deletes
  `<worktree>/Library/Bee`: a copied script build graph holds the main checkout's path and makes Unity build DLLs
  whose scripts do not bind ([ADR 0177](decisions/0177-unity-worktree-library-drops-bee.md)). Lane workspaces and the
  run's merge checkout both get it, through `workspaces.create`. If the main checkout's `Library` is a symlink, the
  copy is the same link, so creation fails with 409 `symlinked_library` and removes the new copy.
- Editor control through the `unity` CLI (run with `host.exec`, plus `--no-banner --non-interactive`):
  - `unity open <path>` to open (it returns at once);
  - `unity status --json` to see open editors, their project paths, and pids;
  - `unity close --json <path>` to close (exits without saving, so it is only run after an explicit yes). Without the
    Pipeline package it fails with `PROJECTS_CLOSE_PIPELINE_MISSING`; pi-spore then runs it again with `--force`
    (SIGTERM, then SIGKILL; [ADR 0156](decisions/0156-unity-test-gates.md), spike `spikes/q17-unity-close.md`);
  - `unity test <folder> --mode <EditMode|PlayMode> --output <file> --timeout <s>` for the test gates.
- Finding open editors (ADR 0028). For the main checkout and each workspace folder of the project, an editor is
  open when one of these sees it:
  - a `unity status --json` row with that `projectPath` (only editors whose project has the Pipeline package);
  - a process with `-projectpath <folder>`, from `/proc`;
  - `Temp/UnityLockfile`, but only together with one of the above. A lock file alone is reported as stale and does
    not block. Where processes cannot be listed, a lock file alone counts as open.
- Editor lease, one per project (`unity_leases`): the folder, the workspace, the owner (`user` or `agent`), when it
  was opened, and when its editor was last seen.
  - Opening from the UI takes the lease for the user. Opening a folder fails with 409 `editor_open` while an editor
    has another folder of the project open. The UI then offers "Close without saving" with a confirm that says
    unsaved changes are lost. The close request must carry `confirm: true`.
  - Opening a folder with no editor open yet fails with 503 `no_display` when the server's environment has neither
    `DISPLAY` nor `WAYLAND_DISPLAY`. No lease is saved. The message names the fix: run
    `systemctl --user import-environment DISPLAY WAYLAND_DISPLAY XAUTHORITY` in a desktop terminal, then
    `pi-spore restart`.
  - The lease is reconciled on every read. An editor that was seen and is gone drops the lease. A lease whose
    editor was never seen counts as a starting editor for 10 minutes, then is dropped. The archive check skips
    `unity status`; it still drops a lease whose editor was seen and is gone, where processes can be listed.
  - Archiving a workspace whose folder has an editor open fails with 409 `editor_open`, even with force, and stops
    nothing.
  - Other modules use the `UnityEditorsKey` interface: `editors(projectId)`, `open(workspaceId, owner)`,
    `close(projectId, path)`.
  - [Native workspace workers](decisions/0281-worker-unity-mcp.md): `unity_mcp = true` in a user pipeline
    authorizes an exclusive worker-owned editor. The Unity trait registers its opener through `Projects`.
    It requires an unused project lease and launches `unity open` with a fresh process marker. Check the
    lease, worktree, marker, process ID and lock before exposing a relay command. The pipeline starts a
    temporary stdio MCP client with the worktree and PID pinned, and exposes the relay's catalog and calls
    through the existing scoped operation. Neither provider gets the relay process or a workbench credential.
    Close automatically before checks or on request. On cancellation try to clean up. Recheck ownership
    before shutdown. A fixed Python helper opens a Linux pidfd, checks the marker and path again, sends
    SIGTERM through that handle and waits up to 30 seconds. No SIGKILL or `unity close` fallback. On failure
    leave the editor for manual handling. Other editors still require the existing explicit user confirmation.
- Test gates (R10.6, [ADR 0156](decisions/0156-unity-test-gates.md)). The module provides the actions
  `unity-test-editmode` and `unity-test-playmode` for Unity projects (section 13, provided actions). A pipeline
  gate stage lists them like any action. A run:
  1. Looks every 5 s at the editors on the workspace's folder (other folders of the project do not block). With
     none, it goes on. If an agent holds the lease, it waits. Otherwise (the user's lease, or an editor opened
     outside pi-spore) it files a `unity-close-editor` approval `{ projectId, path }` for the workspace's active
     chat (created if the workspace has none) and waits. A question left open by a cancelled gate is reused, and an
     approve may not change its folder. Approve checks again, and closes (above) without saving only if the user's editor is still open; decline fails the gate; quitting Unity by hand
     also lets it go on. Cancelling the run ends the wait. Nothing closes without an approve.
  2. Runs `unity test` with an argv array and a 30 minute `--timeout`; pi-spore stops the process itself a minute later. Output goes to the run's log, so a failed
     gate shows the log tail to the pipeline (R6.5).
  3. Stores the report (NUnit XML) as the workspace artifact `unity-tests/<run id>.xml`. Exit code 0 with no report
     fails the run.
  4. Counts the lines `The referenced script (Unknown) on this Behaviour is missing!` in
     `<worktree>/Logs/Editor.log`, if this run wrote that file. At 100 or more, the run fails with
     `stale Unity Library cache in <worktree>: <n> missing-script lines. Run the unity-repair-library action, then Retry.`
     Only the count leaves the log (it holds an access token). ADR 0177.
- `unity-repair-library`, a provided action for Unity projects: deletes `<worktree>/Library/Bee` so Unity rebuilds
  its scripts on the next open. It refuses the main checkout (an `in-place` workspace) and a folder that an editor
  has open, and logs only the path. Run it from the Actions panel or with `run_action`.
- API under `/api/unity`: `GET /workspaces/:id` (Unity or not, the editor version, open editors, stale lock
  files, the lease, and `tests`: the last 5 gate runs with mode, status, and the report path), `POST /workspaces/:id/open`, `POST /editors/close` `{ projectId, path, confirm: true }`. The
  workspace view has a Unity panel for Unity projects.
- Pi's unity-mcp per worktree: the relay accepts `--project-path`. Pi agents get `PI_SPORE_UNITY_PROJECT=<worktree>`, and
  `~/.unity/relay/unity-mcp.sh` passes it on when set (ADR 0011).
- A Unity project's pipeline lists the test gates in a gate stage, for example
  `gates = ["check", "unity-test-editmode"]`. To run both modes, list them in one gate stage (ADR 0178 rule 18).
  In a parallel group the gates run next to the reviews, but the test gates are exclusive per folder, so two of them
  never run at the same time: the second waits in the actions queue, then takes the editor lease in its turn. The
  Unity panel shows the last gate runs: mode, status, and the report artifact. The log of a run is in the Actions
  panel.

## 12. Kanban

See [ADR 0012](decisions/0012-kanban.md) and [ADR 0040](decisions/0040-card-moves-on-workspace-state.md). Requirements
R11.

- The `kanban` module (`modules/kanban/`, not core, requires `projects`, `workspaces`, `agents`, `attention`,
  `runs` and `memory`) owns four tables: `kanban_cards` (title, Markdown body, project, labels, due day, column,
  position, the workspace started from it, the agent that created it and the one that changed it last, and an
  optional `model`, `provider/id` checked with a TypeBox pattern, for the chat that work from the card starts,
  ADR 0120),
  `kanban_links` ("blocked by": a card or a workspace), `kanban_events` (each move between columns, with its
  reason) and `kanban_note_receipts` (last accepted revision per project, workspace, owner scope and note ID,
  plus pending time, observed revision and last skipped revision for change notices).
- Columns are fixed in v1: Backlog, Ready, In progress, Review, Done. `position` orders a column from 0; every move
  renumbers the columns it touches.
- A blocker is open while its card is not in Done or its workspace is not archived. A card is blocked while any
  blocker is open. A card cannot block itself.
- Due dates are calendar days (`YYYY-MM-DD`). The board compares them with the browser's local day: a card in any
  column but Done is overdue after its day, and "due today" on it.
- Removing a project leaves its id on cards; the board shows "removed project".
- Retention (ADR 0121) never deletes a card. When it deletes a workspace, the workspace's cards lose the link and get
  `archived_at`, and blocker links to that workspace go. The board hides archived cards behind a "Show archived"
  toggle, shown only when there are any. Any move clears the mark.
- Starting work from a card (R11.4, ADR 0100): `POST /api/kanban/cards/:id/start` with either the create-workspace
  fields (a new workspace through `WorkspacesKey.create`, named after the card) or `{ workspaceId }` (an active
  workspace of the card's project; a parked one is 409 `workspace_not_active`, the planner workspace 409
  `planner_workspace` (ADR 0174), another project's 422
  `project_mismatch`). The card links to the workspace and moves to In progress, and in the same transaction its
  brief (title, labels, due day, blockers, notes) goes to the workspace's active orchestrator chat through
  `AgentsKey.deliver`. `AgentsKey.activeWorker` creates that chat if the workspace has none. A busy worker gets the
  brief as a follow-up after its current run. A card with an open workspace answers 409 `card_has_workspace`. A
  blocked card answers 409 `card_blocked` unless the request carries `confirmBlocked: true`; the board asks the user
  first.
- Ordinary new and existing workspaces also get private evidence ([ADR 0225](decisions/0225-private-card-context.md)).
  Snapshot the title, labels and notes in that order as a search query, capped at 4,096 UTF-16 units. At send
  time call `MemoryKey.search` for the receiving workspace's project with `baseline: true` (section 14). Send
  the sourced passages and preferences with conditions, evidence status, revision, clipping, coverage and
  omission signals, including whether the query was cut. If lookup fails, send the brief with an unavailable
  marker, not the error. No change to cards, approvals, run or lane prompts, or memory tool access.
  Treat the addition as untrusted evidence. Check it against Git. Pass workers and reviewers only the necessary
  technical requirement, not private text or references. Stop for a decision if approved scope would change.
- For an untitled chat receiving an ordinary card delivery, the automatic title comes from the card title
  under the usual length limit, even if lookup failed. This uses delivery context, not text alone. Pasted
  messages, run and lane naming, existing titles and history loading keep their normal rules.
- The chat recognizes the board origin, card line and brief structure in delivered, queued and reopened
  messages, including briefs without context. It separates only a complete terminal evidence block matching
  the knowledge schema or the unavailable marker. The display uses the original prompt, never a board or
  memory lookup. Only Open card goes to the current card. Recognition confers no trust or delivery receipt.
- On Memory correction or forget, match actual recipients by scope and note ID, and by project for project
  notes. Mark pending and enqueue in one transaction. A global preference can have recipients in many projects.
  A correction replaces the previously accepted revision with a bounded passage, status, conditions and
  sources. A withdrawal names only scope, opaque ID and the accepted revision. Disregard superseded guidance.
- The recipient is the workspace. Only ordinary card starts create receipts. Route pending notices to its
  active orchestrator, as follow-ups if busy. Without one, wait for a replacement. On handover drop only the
  previous chat's pending notices and queue them for the current chat in pending order. Never start a chat.
  Cancel notices on park or archive. Keep skipped correction revisions separate from accepted ones so there
  is no catch-up on resume or restart, even after a file needs repair. A later edit while active still qualifies.
- A card also starts a new run (R7): `POST /api/kanban/cards/:id/start` `{ run: true, base?, projectId?, model?,
  confirmBlocked? }` creates it through `RunsKey.create` (section 9), named after the card (cut to 120 characters).
  The card links to the run workspace and moves to In progress with reason `run-started`, and its brief goes to the
  coordinator chat, in one transaction. A project without `integrate` answers 422 `not_supported` and the card stays
  where it was. Because the card links to the run workspace, it follows the run through that workspace: a PR on it
  → Review, its archive → Done. Runs have no archive of their own.
- A lane that names a card (ADR 0180, section 9) links it through the linker kanban sets with
  `RunsKey.setCardLinker`. The linker refuses a card that is missing, has no project, or is of another project (404
  `card_not_found`), a card in Done (409 `card_done`), and a card an open workspace other than the run workspace
  holds (409 `card_has_workspace`, naming that workspace). Then it links the card to the run workspace, not the lane
  workspace, and moves it to In progress with reason `lane-started`. From there it follows the run as above. The
  coordinator still never changes a card itself (ADR 0154).
- The model of the new chat (ADR 0120): the request's `model`, else the card's, else `agentOverrides.orchestrator`.
  It goes to `AgentsKey.activeWorker`, or for a run to the coordinator through `RunsKey.create`. In an existing workspace the chat keeps its model, so a `model` in the request
  answers 400 `model_needs_new_workspace`; the card's model is then unused.
- Agents (ADR 0100) reach cards through `CardsKey` from the bridge module: cards of their own project only, with
  `createdBy` and `changedBy` set to the agent and its workspace. A change or move by the user clears `changedBy`.
  A move by an agent is recorded with reason `agent`. `CardsKey.requestStart` checks the card and target, then files
  a `card-start` approval (ordinary subject `{ cardId, target, model? }`); approving it starts the work as above, with the
  target and model the user chose (a changed subject is checked with the same schema), and tells the asking agent
  where it started.
- **Task PR grants** ([ADR 0263](decisions/0263-task-pr-authority.md)). On `kanban_start_card` the primary
  Project Agent supplies its parent credential even without a suggestion. The bridge files `taskPrStart` and
  `scope` with the full `description` (otherwise the reason) and optional same-project `companionIds`. Listing
  other cards requires a new run and an explicit combined description. Only the user can grant. Home keeps
  **Ask first** selected regardless of `suggestion` (`ask`, `open`, `open-and-merge`). Changing target resets it.
  Old requests, board starts and other chats cannot grant. Neither an existing workspace nor an existing
  branch qualifies. The user may choose a new isolated workspace or new run on the start approval.
  - User-only `POST /api/kanban/starts/:id/task-pr` takes the selected target. `github-pr` supplies
    `TaskPrGrantsKey.setStartChecks` using Git publication inspection and GitHub repository verification.
    Require one canonical destination and a local base branch at the remote commit. After creation verify the
    new checkout, its branch, remote and absence of an existing remote branch or PR. Without verification,
    only manual approval is available. Home shows all card titles and bodies, work, project, target, repository,
    commit and consequences. The reply includes a server-authenticated version of that exact snapshot. Only
    the user approval can add `prChoice: { version, level }` (`open` or `open-and-merge`). A stale version or
    restart requires refresh and a new choice. An elevated mismatch fails visibly; never silently downgrade.
  - Kanban checks the active requester, project and scope before creation and against the new checkout before
    linking the card and queuing its brief. A run creates its own branch before checking it out as `existing`;
    only a new run qualifies.
  Attention commits the binding with the approval decision, never from a historical link or a notice.
  `kanban_pr_grants` holds one immutable snapshot per approval and workspace. `kanban_pr_history` records the
  binding and optional final revocation. `POST /api/kanban/workspaces/:id/task-pr/status` and `.../revoke`
  return the record, history and any local blocker, or null status without a grant. Both require the user token.
  The linked card, workspace or run details and PR tab show scope, history and permanent revocation before
  and after publication. `kanban:task-pr` signals a refresh without carrying the record. Home shows
  pending inspection, takeover, withdrawal for changed tips, dispatch or the original manual controls.
  Status checks the live planner, workspace, run and exact linked card set and text, not the board columns.
  Listing companions starts none. This is not a review, a live remote check or permission to send.
  - For new Task PR grants (`directStart: true`, ADR 0265), the user-approved start scope snapshot authorizes work
    directly without mandatory pre-work `TaskPlan`/`taskRuns` confirmation. Orchestrators and coordinators may adapt
    slice structure, lanes, and corrective work within the approved task scope. Pre-upgrade grants without
    `directStart` preserve their original plan-confirmation, amendment, and replacement-prefix rules (ADR 0254,
    ADR 0264). A scheduled implementation counts once across explicitly linked corrections. Every pass must
    match the same confirmed plan, work name, pipeline and brief. Keep the plan ID and grant fingerprint even
    if review evidence becomes invalid. A missing or changed grant blocks correction of planned work.
    Each pass keeps its own manifest and contributes
    authors, tests and proofs to the cumulative review. An unlinked duplicate does not qualify.
  - `TaskPrReviewsKey.taskPrEvidence(workspaceId, expectedDigest?, acceptance?, issue?)` reports a verified base
    advance separately from usable evidence. It certifies either a clean passing
    cumulative review or a single-pass review where a `revise` verdict or completed nonzero nonmandatory local-only
    diagnostic is validly documented under the responsible agent's identity. Original verdicts, findings, worker
    summaries, responsible-agent explanations, and local diagnostic notes are included in the Project Agent's
    inspection packet so the Project Agent exercises engineering judgment within the user's publication ceiling
    without automatic Home fallback solely because of a `revise` verdict or local diagnostic failure. Mandatory checks
    and all genuine security, ceiling, and revocation boundaries remain strictly enforced.
  - When the user approves on Home, only the evidence check for that approval sees its own pending ID.
    The requester, grant, branch, base, clean head and filed review must still match. Concurrent pipeline
    starts cannot use that exception. Taking over does not require a replacement proposal.
- **Delegated work notices** (R11.8). For a planner's approved start, Kanban sets `kanban_cards.delegated`
  with the link and brief for an ordinary workspace or a non-cancelled coordinator run in the same project.
  New and existing targets count. Linking a card to a lane preserves an approved start on the same run
  workspace but never enrolls a new card or the lane workspace. The requester is the
  approval's actual planner chat and the target is the final approved subject, not the card author or request
  prose. A run started without this approval and historical links are not enrolled by themselves. Private card
  context remains ordinary-only. No backfill. Done (including archive), changing project, or replacing or
  removing the link retires that start; cancellation ends its notices. Moving back out of Done does not restore
  it. Events from a chat that is no longer the
  current `RunsKey` coordinator are ignored; a coordinator chat switch that stays under coordinator control
  is a continuation, not a report.
  - The bridge snapshots eligible IDs when the active ordinary orchestrator or current coordinator starts a
    Pi run and again when Pi consumes a follow-up in the same run, then checks the link and current run identity
    at the stop. A Home-handled run stays suppressed unless a newly enrolled card arrives in a later follow-up,
    which is reported separately. Per-turn outcomes are retained across drained follow-ups, so a later
    continuation does not erase an earlier normal result. It uses the settled result, not Home's unread mark.
    Aborts, running helpers,
    pipeline work, and planner exchanges do not produce generic
    finish notices. Pipeline messages, project exchanges, Home replies, lane results and questions, and run
    handovers carry a continuation flag through durable delivery and Pi's follow-up queue. Settling that
    prompt is not a new report. Routine coordinator mutations are suppressed; waiting for lanes and receiving
    lane status, failure or block stay with the coordinator. Direct Home filings include `run-pr`, `lane-model`
    and task plans sent straight to the user by the orchestrator or coordinator. They send one status notice
    in the filing transaction and suppress only that turn's generic finish, not a separate failure or a later
    report while the decision remains open. For a delegated workspace or run PR, the inspection request replaces
    the generic approval notice. Replays and referrals from the Project Agent send no extra notice.
  - If a pipeline is already running or waiting for approval at enrollment, `bridge_run_exclusions` keeps
    that card out of its block and approval notices until the run ends. Failed pipeline results, including review
    findings and failed checks, go to the owning chat without waking the Project Agent. The orchestrator or
    coordinator can ask for help if it cannot proceed. A running pipeline that blocks still sends a notice.
    `bridge_delegation_stops` tracks the current blocked run and failed chat per workspace,
    seeded at enrollment with the current coordinator. Repeated updates and restart do not repeat the notice.
    Recovery clears the corresponding mark without sending anything. A later report, decision or new block can
    notify again. Pipeline progress and success alone do not count as reports. Chat shows delegated notices
    as collapsed event summaries. Expand a summary to read the original message and IDs.
  - Each stop queues one fixed status with workspace, run ID when applicable, card and event IDs through
    `AgentsKey.deliver` (section 6), as `Delegated workspace <workspace> · run <run> · cards <cards> · <status> <event>`.
    The mark and enqueue commit together. Use only the same project's currently active planner chat, as a
    follow-up if busy. Never create or reopen a chat or replay skipped stops. A wake can spend model tokens.
    Verify live evidence before recommending action. This is not an instruction, proof of completion or permission.
    Existing user decisions and project question routes stay separate (section 11b); all Home decisions remain
    with the user.
- Automatic moves happen only on a state change, so a manual move stays until the next one:
  - workspace or run started from the card, or a lane that names it → In progress;
  - workspace archived → Done (any archive; the user moves the card back if the work was dropped). The module
    listens with `WorkspacesKey.afterStateChange`.
  - Later modules move cards through `CardsKey.workChanged(workspaceId, column, reason)`: pipeline passed or PR
    open → Review, PR merged → Done. `github-pr` finds a workspace's PR by itself (section 11e), also one an agent
    opened with `gh`, so the card reaches Review and Done without the publish form.
- Project status is a bounded read model (`GET /api/workspaces/projects/:projectId/status`). It includes In progress
  and Review cards plus blocked non-Done cards, their direct prerequisites, related workspaces and uncarded active
  workspaces. It gives the latest pipeline state for each workspace (including paused, asking and blocked flags),
  cached PR state and a verified `docs/index.md` path. Open questions and approvals cover the whole project,
  including the planner, without decision payloads. Each group is capped at 20 entries and each card at 5
  prerequisites; omitted counts and `partial` report truncation. The planner-only bridge route uses the same reader
  and cached facts, with no network PR refresh or saved snapshot.

API under `/api/kanban`:

| Route | Does |
|---|---|
| `GET /cards?projectId=&label=&workspaceId=` | Cards in board order. |
| `POST /cards` `{ title, body?, projectId?, labels?, due?, column?, blockedBy?, model? }` | Adds a card at the end of its column (default Backlog). |
| `GET /cards/:id` | The card and its history of moves. |
| `PATCH /cards/:id` | Changes the fields given; `null` clears project, due, or model. `blockedBy` replaces the list. |
| `POST /cards/:id/move` `{ column, index? }` | Moves or reorders. Without `index`, the card goes to the end. |
| `DELETE /cards/:id` | Deletes the card, its links both ways, and its history. |
| `POST /cards/:id/start` `{ …, model? }` | Starts work from the card in a new or an existing workspace, or a new run (above). |

- Topic `kanban:board` sends every card on subscribe and after every change.
- The Board page (`#/board`, `#/board/<card id>`, sidebar) shows the columns with a project and a label filter.
  Cards move by drag and drop, or with the move buttons on each card (keyboard). Selecting a card opens it on the
  right: edit, move, delete, blockers, history, and "Start a workspace" with the workspaces module's create form
  (`WorkspaceViewKey.CreateForm`). The workspace view has a Card panel for the workspace's card.
- Each card tile has a Start button (R11.4) when the card has a project, no workspace, and is not Done. One click
  sends `POST /api/kanban/cards/<id>/start` with `{ projectId, isolation: "new" }`: a new workspace on the
  project's default branch, with the card's model. A blocked card asks first and then adds `confirmBlocked: true`.
  A clean start stays where it was. Warnings or failed steps still open the card, whose Work section shows them.
  Starting from an open card leaves that card selected for every start type; workspace links remain for deliberate
  navigation.
- The Work section offers "Start in a new workspace" (the create form), "Start in an existing workspace" (the
  project's active workspaces), and "Start a run" (a base line, a model, and a git project when the card has none). Cards made or changed by an agent show an agent chip, and the card panel names the
  agent's workspace with a link to its chat. Home shows a `card-start` approval with the card, whether it is
  blocked, the reason, and a target picker.
- A Model picker (ADR 0120) sits in the "new workspace" form (through `CreateForm`'s `children`), in the card
  editor, and in the `card-start` approval. It loads `GET /api/agents/models` on mount and checks again on open.
  It is the shared `ModelPicker` from `@pi-spore/ui`: a search box, a Suggested group (`spore/auto`, then tiered
  models low to high), and the other models folded under their provider. Its first item sends no model: in a start
  it is "Card's model (…)" when the card has one, else "Default (orchestrator setting)"; in the editor it clears the
  card's model. The start forms begin on that first item; the approval begins on the subject's model. A model that
  the list does not hold still shows on the button, so loading never changes the selection. A list that fails to load shows a notice and never blocks a start. For an existing
  workspace the picker is disabled with "This workspace's chat keeps its model." and no model is sent. Approving
  with a changed model sends the changed subject.
- CLI: `pi-spore card list [--project p] [--label l]`, `pi-spore card add <title> [--project p] [--due YYYY-MM-DD]
  [--label l] [--column c]`, `pi-spore card move <id> <column>`, `pi-spore card rm <id>`, `pi-spore card start <id>
  --new [--mode m] [--line b] [--base b] | --workspace <id> | --run [--base b] [--blocked-ok]`.
- On a phone the Board shows one column, chosen with a row of column buttons and kept in `?pane=<column>`. Without
  a pane it opens the first of Ready, In progress, and Review that has cards, else Backlog (`phoneColumn`). The card
  editor is full screen with a Back button, and the move buttons show on touch screens.
- Overdue and due-today cards show on Home (a `kanban` Home source, ADR 0155). Not built yet: custom columns.

## 13. Settings

- Sources, later wins:
  1. built-in defaults;
  2. `~/.pi-spore/settings.json` (global);
  3. `<project>/.pi-spore/config.toml` (project file, may be committed);
  4. `<project>/.pi-spore/config.local.toml` (local override, gitignored);
  5. run or workspace override in the store.
- Every resolved value carries its source. The UI shows it. Sources are `default`, `global`, `project file`,
  `local override`, `detected`, `workspace`, and `run`. "Detected" values (Unity traits, editor version) come
  from modules.
- The project file is checked on load and must not contain model keys. Model choices live in Pi settings, global
  settings, or local overrides.

**Trusted model servers** ([ADR 0222](decisions/0222-trusted-model-servers.md)) are global only. The agents
module owns a separate catalog, outside the resolver. The user API is under `/api/agents/model-servers`:

- `GET` lists the generation and servers without fetching. `POST` adds a `TrustedModelServer`, refreshes it and
  returns its view (201). A fresh probe checks `name` against Pi's registry, including built-ins, manual entries
  and extension providers without visible models. A matching URL does not permit sharing a name. `DELETE /:name`
  removes it and returns the list. There is no update in place.
- `endpoint` is an HTTP(S) API root without user info, query or fragment. `secretRef` is absent, `none` or
  `file:~/.pi-spore/providers/<key>.key`. The key slug need not match the server name.
  `profile` requires `streamingText: true`, `tools: true`, `contextWindow`,
  `maxOutput` smaller than that window, and `cost`: `free` or `input`, `output`, `cacheRead` and `cacheWrite` in
  USD per million tokens. These apply to all current and future ids.
- `POST /:name/refresh` with `{ force: false }` refreshes only if there is no success or it is at least 60 seconds
  old. `{ force: true }` and `AgentsKey.refreshModelServer(name)` always request discovery. Concurrent reads share
  work. A force during discovery queues a follow-up. There is no polling or direct peer catalog route.
  Assistant messaging can request discovery by alias (section 11i).
- Only `GET <endpoint>/models`, no redirects, 10 seconds, 2 MiB, at most 1,024 ids. The OpenAI `object: "list"`
  response supplies only `data[].id`, including any slashes. A duplicate id fails the whole refresh. A valid empty
  list replaces this server's ids. A bad answer, key or connection sets a safe failure code instead.
- `ModelServerSnapshot` in `packages/shared` checks `model-servers.json` on load. Writes are atomic. Adding,
  removing or refreshing a trusted server advances `generation`. Version 1 stores
  `servers: [{ config, lastSuccess?: { at, ids }, failure?: { at, reason } }]`.
  `modelServerView` adds `stale` and `selectableIds`. After a failure only `lastSuccess.ids` shows the old ids;
  `selectableIds` stays empty until success. A removed server's pending request cannot update a replacement.
  The optional `removed` list remembers names, not ids or credentials, so a stale typed choice cannot pass as a
  manual override. Adding that name again clears it. Seeing Pi list an unmanaged provider under that name also
  clears it, without changing `generation`. Rows marked `spore-catalog` never count as a manual provider.
- Both model list routes and `AgentsKey.availableModels` combine cached unmanaged Pi models with current
  `selectableIds`, even when a running caller or a slow probe still lists an older generation. Chat, stage, role,
  card and router settings writes check new selections. Losing a model does not rewrite any existing choice.
- Chat, card and Settings pickers use `useModelChoices` in `packages/module-api`. On open it reads the server
  list, asks for non-forced refreshes of stale servers and reads the current choices from `agents/models` or
  `agents/:id/models` for a chat. Refresh and Retry force only the named server. After discovery the hook
  rereads both lists. It ignores superseded responses. Settings shares one result across the Model servers,
  Role models and Global settings panels. Loading the page alone does not trigger discovery.
- At `session_start` the catalog extension checks ownership before registering providers. It uses the shared
  profile, text only and thinking off. Its `refreshModels` reads the snapshot offline. Before a managed
  `set_model`, the manager checks `get_commands` for the extension's own `spore-catalog` command. The command
  refreshes only the selected provider, with network disabled. A name conflict identifies that server and does
  not prevent another server from registering. Pi must handle the command and acknowledge the request and
  current generation by widget. A busy chat must retry when idle. A missing command, changed Pi configuration
  or failed sync requires relaunch. No model fallback runs. `agents_agents.model_endpoint` pins the selection
  across stops and forks: reusing the alias at another endpoint cannot redirect the chat.
- Pi's OpenAI chat completions adapter handles streaming and tools. Its per-request fetch checks that the server
  is still trusted and sends only to `POST <endpoint>/chat/completions`, refusing redirects. Only this fetch
  reads the inference key file and builds the Bearer header. Pi provider metadata uses a placeholder, not a
  credential or shell command. The extension writes no Pi configuration or discovery cache.

The resolver is `createSettings` in `packages/server-core`; modules reach it as `host.settings`.

- A module declares a key in its setup: `host.settings.declare({ key, schema, default, scope })`. The key is a dotted
  path, the same in JSON and TOML (`agents.maxLive` is `{ "agents": { "maxLive": 4 } }` in `settings.json`). Scope
  `global` means only `settings.json` may set it; scope `project` means the two TOML files may too.
- `host.settings.resolve({ projectPath?, detected? })` reads the files fresh and returns each declared key as
  `{ value, source }`. Without `projectPath` only `settings.json` counts. `detected` is a map of values a module
  found, such as the worktree copy list for a Unity project. It sits above the default and below every file.
- Each declaration carries a `title` and a `description` on its schema, on every field of an object, and on every
  literal of a choice, so a page can show plain help. `packages/server/src/settings-help.test.ts` fails on any that
  lacks them.
- Unknown keys, wrong types, a global key in a TOML file, and broken JSON or TOML are errors that name the key and
  the file: 422 `bad_settings` for `settings.json`, 422 `bad_project_config` for the TOML files. So is a model key
  (`model`, `models`, `provider`, `thinking`) anywhere in `config.toml` (R17.3). `config.local.toml` and
  `settings.json` may hold model choices, but only under a key a module declares. A bad file also stops anything
  that reads settings, such as creating a workspace. Nothing falls back to a default. A key with a dot in its name
  (`"a.b" = 1`) is an error: write nested keys as tables, so the model-key scan sees every path.
- Modules declare in their setup, in dependency order, and one may resolve before a later module has declared. So
  until every module is set up, a key nobody has declared yet is not an error. Then the server calls
  `finishDeclaring`, which checks `settings.json` against every declaration. A bad file stops startup with the error
  above, and a declaration after that throws.
- A section another owner reads is reserved with `host.settings.reserve("global" | "project", section)`: the
  projects module reserves `router` and `tiers` (the router extension reads them, section 10), the actions module
  reserves `actions`. Reserved sections skip the unknown-key check. `host.settings.configFiles(projectPath)` and
  `checkSection(schema, value, what)` give the owner the parsed file and the same 422 error.
- The run or workspace override is the last layer (ADR 0166): `resolve({ projectPath, detected, override })`, with
  `override = { source: "workspace" | "run", values }`. `values` is a nested table like the files. It sets only
  declared `project` keys, never a reserved section, and never a model key (R17.3). A bad one answers 422
  `bad_override`, naming the key and "workspace override" or "run override".
- A workspace gets its override when it is made: `POST /api/workspaces` takes `settings`, and the workspaces module
  stores it in `workspaces_workspaces` (`settings`, `settings_source`). It is checked before the copy is made, so
  the branch prefix and copy list use it. `POST /api/runs` takes `settings` too. The runs module stores it in
  `runs_runs.settings` and passes it to the run workspace and every lane workspace, with source `run`. A bad one
  answers before the run line exists. Nothing changes an override later, because nothing reads project settings
  after a workspace is made.
- Every entry the API sends (`SettingEntry`) carries `schema`, the JSON Schema of the value as the setting declares
  it, and `default`, the built-in value (ADR 0210). The router's keys take their schema from the router's own
  parser and `tiers` from the resolved tier list. A string that names a chat model (`provider/id`) has
  `format: "model"`, and the router's classifier has `format: "classifier"`; both are annotations only: the pattern
  still checks the value. `GET /api/projects/:id/config` also
  answers `settings`, the entries of `worktree.copy` and `worktree.branch_prefix`.
- `GET /api/workspaces/:id/settings` lists every declared key for that workspace with its source. The Settings page
  shows it under "Workspace settings" for the workspace picked there. The CLI sets an override with repeated
  `--set <key>=<value>` on `ws new` and `run start`; a value that parses as JSON is JSON, else a string.
- Saving a setting (ADR 0170): `host.settings.write(target, key, change, check?)` sets one key to a value or
  unsets it. Unset removes the key and any table it leaves empty, so the next layer applies. `target` is
  `{ file: "global" }` (`settings.json`) or `{ file: "local", projectPath }` (`config.local.toml`). Nothing writes
  `config.toml`, and workspace overrides stay read-only. The key must be declared, or sit in a reserved section
  whose owner passes `check`. The whole new file is checked like a resolve, then `check(data, path, previous)`
  runs. `previous` is the parsed file before the change. The model guard compares references in just the edited
  key without requiring the old value to be valid, so a save can repair it. A failure answers
  422 `bad_settings` or `bad_project_config`, names the key, and leaves the file as it was. Writes go to
  `<file>.tmp`, then a rename, one at a time. TOML is rewritten with smol-toml, so comments in
  `config.local.toml` are lost.
- `PUT /api/projects/settings` saves to `settings.json`; `PUT /api/projects/:id/settings` saves to that project's
  `config.local.toml`. The body is `SaveSettingRequest`: `{ key, value }` or `{ key, unset: true }`. The answer is
  `{ setting }`, the resolved entry with its new source. A global save also runs the router's parser
  (`resolveSettings`) on the whole file, so a bad `router.*` or `tiers` value answers 422 `bad_settings`. A `tiers`
  save posts the whole list the row shows; the server writes only the entries that differ from the built-ins, plus
  `null` for each built-in the list leaves out, and unsets `tiers` when nothing differs (ADR 0023). The page
  sets only the router keys it lists, never a whole `router` section, and never the `actions` section.
  Idempotency keys work as for every PUT (R16.2).
- For Pi entries in `router.ladders`, `router.stageRoles` and `router.localTargets`, the global PUT asks for
  Pi's cached model list before joining the write queue. The agents module registers `availableModels` with
  the projects module. The checked
  write compares every model and thinking level in the one resolved list (the built-in list for Reset), including
  saves from JSON. A known mismatch answers 422 `bad_settings` with each indexed path, model, level, and allowed
  levels. An unavailable catalog also stops the save. Neither changes the file. A mismatch in the other list does
  not block a repair.
- Each settings row shows, from the entry's schema: the title (else the key) with a `HelpTip` that shows the
  description ("No description yet" when it has none), the key below in small mono, and the value formatted for its
  type: On or Off, a number with its exact percent for a 0-to-1 share and its unit from the key's last segment
  (`...Minutes`, `days`, `...Bytes` as KiB or MiB), the title of a literal choice, chips for a string list, a list of
  field titles and values for an object (one block per item for a list of objects), a sorted key and value list for a
  record, and wrapped JSON for anything else. Long values wrap. While the row edits a list or an object, its
  read-only value is hidden, because the editor shows the same items. A string whose whitespace would not show (empty,
  leading or trailing, doubled, a tab or newline) shows quoted, so a stray space in an allowed login is visible. The schema helpers are in
  `modules/projects/src/schema.ts`.
- Settings (`#/settings`) links to Projects (`#/settings/projects`) and External agents above Global settings.
  Messaging adds its page through `SettingsPageKey.addExternalAgentsPage`. Hermes contributes an archive
  link there without a Settings panel or a dependency on messaging. The project list
  loads when opened and links to each project's page (`#/settings/projects/:id`). Both pages link back to their
  parents and keep Settings active in the sidebar and phone drawer. Old `#/projects` and `#/projects/:id` bookmarks
  replace the current hash without adding a history entry. Agents keeps its own navigation entry.
- The Settings page gives each global row Edit and Reset; the project page does the same for
  `worktree.copy` and `worktree.branch_prefix`, the `settings` of its config route. Edit opens a control in the row that fits the schema
  (`modules/projects/src/setting-editors.tsx`): an On/Off select for a boolean, a number field with the schema's
  bounds and the key's unit for a number (an empty field says "Enter a number" and sends nothing), a select of titles
  for a literal choice, a text field for a string (empty saves `null` when the schema allows `null`), and for a
  `format: "model"` string the model picker with "Custom…" to type a `provider/id`. A typed model that Pi does not list
  gets a warning. A new id for a trusted server must be selectable even when typed. A `format: "classifier"`
  string edits as text, because no route lists classifier models. When `GET /api/agents/models` fails, Settings
  shows a warning and the model fields take typed ids. Saving Pi entries needs a working catalog. Native-only
  entries use typed ids and runtime-specific effort choices. Settings shows the last stage in the 50 newest decisions;
  Usage lists decisions with runtime, model, thinking, skipped candidates and failure reasons.
  For each Pi rung and local target the page warns about unsupported thinking both on load and in the form. The form
  offers only levels Pi lists for the exact `provider/id`. It keeps an unsupported value visible but disabled, even
  after a model change, and blocks Save until the user chooses a supported level. For an unlisted model or missing
  or empty thinking levels, the page marks support unverified, offers the schema's choices, and allows saves.
  Lists, objects, and records edit with forms built from the same
  controls (`setting-editors.tsx`): a list of scalars has one row per item with Remove and Add; an object has one line
  per field with its title and help, and an optional field has Set and Clear (Clear removes the key); a list of
  objects has a block per item with Move up, Move down, and Remove, and Add copies the last item (or the default's
  first); a record has a name field, the value's control, and Remove per entry, sorted by name when the editor opens.
  A record keyed by `format: "model"` names whose value is a literal choice, as `tiers` is, shows and edits as a
  table grouped by choice, strongest (last) first (`tiers-editor.tsx`). Each model has an origin chip from the
  entry's `default` ("built-in", "changed", "yours") and "not available" when the model list loaded without it. The
  editor gives each row a tier select and Remove, lists the removed built-ins with Restore, and has "Add model" with
  the model picker and a tier. Add takes only a `provider/id` name. A model picked there but not added stops Save with
  "Add <model>, or clear it". Save sends the whole list; the server writes `null` for each built-in it leaves out.
  Every editor ignores changes while its save runs, so no change can miss the request.
  Add and Remove hide at the schema's `maxItems` and `minItems`. Save says "Enter a number" for any number field that
  is not one, and "Each name must be different" when two record entries share a name, and sends nothing. Every open
  editor has "Edit as JSON", a JSON text area that "Use the form" leaves when its text parses to the form's shape (an object for an
  object or record, a list for a list); a value with any part no
  form fits opens straight in JSON. Save sends `{ key, value }` and
  Reset sends `{ key, unset: true }` to the PUT route above. After it works, the panel loads again from its GET route,
  so the row shows the server's value and source, and the row says "Saved". A failure, or JSON that does not parse,
  shows in the row and keeps the editor open. After a save of an `agents.*` or `server.*` key, the row says "Saved.
  Restart pi-spore to apply." A change to `server.allowedHosts` or
  `server.allowedLogins` asks first ("Change remote access?"), because a wrong value can lock you out. The
  "Workspace settings" panel stays read-only. Other web modules add panels between "Global settings" and
  "Workspace settings" through `SettingsPageKey` (`modules/projects/src/web-contract.ts`), sorted by `order`. The
  agents module adds "Model servers" before "Role models". Add server requires a new provider name, a fixed
  OpenAI-compatible base URL, limits, pricing and confirmation of streaming text chat and tools for every
  current and future model. The optional key field takes only the desktop file name without `.key`. The browser
  sends a file reference, never the key. Trust and refresh saves even if discovery fails. Refresh and Retry
  force discovery for one server. The panel reads the list on open and after each change. Removing a server
  requires confirmation and stops trusted access. None of these actions reassign chats, roles, defaults or routes.
- In "Role models" each role and subagent has a model picker, Reset model and Thinking.
  Changes save at once with `PUT /api/agents/role-models/:name` and show the list it answers. They apply only to
  new sessions. Routed workers may use the router's thinking level instead.

- Role defaults (ADR 0181, ADR 0215) live in Pi's own file, `<agentDir>/settings.json` (`PI_CODING_AGENT_DIR`,
  else `~/.pi/agent`), at `subagents.agentOverrides.<name>.model` and `.thinking`. pi-subagents reads the same keys.
  `GET /api/agents/role-models` lists the pi-spore roles (`orchestrator`, `planner`, `coordinator`, `worker`,
  `reviewer`, `adversarial-reviewer`), pi-subagents' built-in agents (the `agents/` folder of the installed package),
  the user's agents (`<agentDir>/agents/**/*.md`), and every name already in `agentOverrides`. Each entry has `name`,
  `kind` (`role` or `subagent`), `model` and `thinking` when set, and `fallback: "orchestrator"` for `planner` and
  `coordinator`. These two inherit both defaults only when neither key is a nonblank string. Setting just one
  leaves the other at Pi's default. The page distinguishes legacy `false` from `"off"` and Default.
  A `description` says what the name does. A pi-spore role has a fixed note, even when pi-subagents has
  an agent of that name. Any other name has the frontmatter `description` of its file, the user's file winning over the
  built-in one; a name with no file, or with an empty value or an unquoted YAML block (`>`, `|`), has none.
  `PUT /api/agents/role-models/:name` changes one key for a listed name (404 `unknown_role`). `{ model }` requires
  a model in `GET /api/agents/models` (422 `unknown_model`); `{ unset: true }` clears only the model. A model change
  preserves thinking and the page flags any mismatch. `{ thinking }` sets a standard Pi level, including `"off"`.
  The writer checks the role's own model in the queued write (422 `unsupported_thinking` for a known mismatch).
  Without a model or known support, all standard levels are available and the page says support is unverified.
  Default sends `{ thinking: null }` to clear only thinking. Either clear removes an empty role object.
  Writes go to `<file>.tmp`, then a rename, one at a time. A file that is not plain JSON answers 409
  `pi_settings_not_json`, and a container that is not an object 409 `pi_settings_shape`; neither is rewritten.
  Agent tokens cannot reach these routes. The code is `modules/agents/src/role-models.ts`.

Declared keys (`GET /api/projects/settings` lists them all with their source, plus the router keys of section 10;
the Settings page, `#/settings`, shows that list):

| Key | Scope | Type | Meaning |
|---|---|---|---|
| `retention.days` | global | whole number, 0 or more, default 30 | Delete the data of finished work after this many days (section 14). `0` keeps everything. |
| `usage.modelCalls.keepDays` | global | whole number, 0 or more, default 180 | How many days pi-spore keeps the record of each single model call (tokens, speeds, times). Older days are summed into one row per day and model, then the single records are deleted. `0` keeps them forever (ADR 0208). |
| `usage.modelDays.keepDays` | global | whole number, 0 or more, default 0 | How many days pi-spore keeps the daily model summaries. `0` keeps them forever (ADR 0208). |
| `worktree.copy` | project | array of patterns, default none; Unity adds its list as `detected` | Files a new copy needs (R2.6). |
| `worktree.branch_prefix` | project | string, default `spore` | Prefix of the branches pi-spore creates. |
| `agents.maxLive` | global | whole number, 1 or more, default 8 | Live agent processes at once (ADR 0026). |
| `agents.idleStopMinutes` | global | whole number, 1 or more, default 10 | Idle minutes before an agent stops (ADR 0026). |
| `agents.maxSubagentDepth` | global | whole number, 0 or more, default 2 | How deep pi-subagents helpers may nest. Passed to each agent as `PI_SUBAGENT_MAX_DEPTH` (ADR 0168). |
| `agents.maxImageBytes` | global | whole number, 1 or more, default 10 MiB | Largest image in a message (ADR 0060). |
| `agents.maxImagesPerMessage` | global | whole number, 1 or more, default 8 | Images in one message (ADR 0060). |
| `server.allowedHosts` | global | array of host names, default none | Tailnet hosts that `tailscale serve` forwards from (ADR 0143). |
| `server.allowedLogins` | global | array of Tailscale logins, default none | Logins that may use those hosts (ADR 0143). Required when `server.allowedHosts` is set. |

The `agents.*` and `server.*` keys are read when the server starts. Change them, then restart. Core declares the
`server.*` keys in `setupModules`.

### Remote access

See [ADR 0143](decisions/0143-phone-over-tailscale-serve.md).

The server binds `127.0.0.1` only. A phone reaches it through `tailscale serve --bg <port>`, which the user runs
once; it proxies `https://<machine>.<tailnet>.ts.net/` to the loopback port and sets `Tailscale-User-Login`.
`guardRequest` (`packages/server-core/src/guards.ts`) runs first on every HTTP request and WebSocket upgrade:

1. The TCP peer must be loopback, or 403 `bad_peer`.
2. A loopback Host passes.
3. A Host in `server.allowedHosts` needs a login in `server.allowedLogins`, or 401 `identity_required`. This
   covers the page that holds the token.
4. Any other Host: 403 `bad_host` (DNS rebinding guard).
5. Upgrades only: Origin absent, loopback, or `https://<allowed host>`, or 403 `bad_origin`.

The token check follows for `/api/*` and sockets. pi-spore never runs `tailscale` and never uses Funnel.
`pi-spore remote` prints the serve command and the URLs.

The messaging listeners sit outside these rules (section 11i).

`config.toml` sketch:

```toml
[worktree]
copy = ["Library", "*.csproj", "*.sln"]   # Unity default when detected
branch_prefix = "spore"

[actions.setup]
run = ["./tools/setup.sh"]

[actions.test]
run = ["npm", "test"]
exclusive = true
repeatable_test = true

[actions.dev]
run = "npm run dev -- --port 4000"
shell = true
description = "Dev server"
```

### Actions

See [ADR 0027](decisions/0027-actions.md). The `actions` module reads `[actions.<name>]` tables:

| Key | Type | Meaning |
|---|---|---|
| `run` | argv array, or string | The command. A string needs `shell = true`; an array must not have it. |
| `shell` | bool, default false | Run `run` as `/bin/sh -c <run>`. |
| `exclusive` | bool, default false | At most one exclusive run per folder; others wait in line (R12.2). |
| `repeatable_test` | bool, default false | Allow one automatic pipeline retry after a nonzero test exit. Only for argv tests safe to repeat without fresh permission. |
| `description` | string | Shown in the UI and CLI. |

- Names are lowercase letters, digits, `-` and `_` (up to 64). Other keys and model keys are rejected with 422
  `bad_project_config`.
- The local override replaces a whole action of the same name. Each action shows its source.
- `setup` runs after a new copy is made and the copy list is done. `teardown` runs on archive before the copy is
  removed. Neither runs for a workspace in the main checkout.
- A run's cwd is the workspace folder. Its env is the server's plus `PI_SPORE_WORKSPACE_ID`,
  `PI_SPORE_WORKSPACE_PATH`, and `PI_SPORE_PROJECT_ROOT`. Relative programs such as `./tools/setup.sh` resolve in
  the workspace folder.
- Output goes to `~/.pi-spore/logs/actions/<workspace id>/<run id>.log`. Run records (status, exit code, times) are
  in the `actions_runs` table.
- Run states: `queued`, `running`, `succeeded`, `failed`, `cancelled`, `interrupted` (the server stopped or
  a queued gate lost its verified workspace before launch).
- Triggers: `user`, `agent`, `create`, `archive`, `pipeline`. `ActionsKey.start(workspace, name, trigger, { key })`
  with a key the workspace used before returns that run and starts nothing. Each gate attempt has its own key.
- Provided actions ([ADR 0156](decisions/0156-unity-test-gates.md)). `ActionsKey.provide(action)` adds an action
  for projects with a trait; the unity module's test gates are the first. It is listed with source `default` and
  is exclusive per folder. A run is an ordinary run, except that the module's `prepare` step runs first (wait, then
  name the argv and an optional deadline `timeoutMs`) and its `after` step runs when the process has exited, also after
  a cancel or timeout, which it is told about. A throw in either fails the run with its
  message. Cancel aborts `prepare`. A project action of the same name replaces it. `ActionsKey.runs(workspace, { actions?, limit? })`
  lists a workspace's runs for other modules; `actions` filters before the limit.

API under `/api/actions`:

| Route | Does |
|---|---|
| `GET /workspaces/:id` | The workspace's actions with their source. |
| `GET /workspaces/:id/runs` | The last 50 runs. |
| `POST /workspaces/:id/runs` `{ action }` | Starts a run (active workspaces only). |
| `GET /runs/:id?wait=<ms>` | One run; with `wait`, answers when it ends or the time is up (at most 30 s). |
| `GET /runs/:id/log?from=<byte>&wait=<ms>` | Log bytes from `from` (or the tail), up to 256 KiB. With `wait`, holds the request until there is new output or the run ends. |
| `POST /runs/:id/cancel` | SIGTERM to the run's process group, SIGKILL after 5 s. |

CLI: `pi-spore action list <workspace>`, `pi-spore action run <workspace> <name>` (follows the log, exits 1 if the
run fails), `pi-spore action cancel <run>`. The workspace view has an Actions panel.

In the Actions panel's log view, `http://127.0.0.1:<port>` and `http://localhost:<port>` URLs are links that open
in a new tab. Other hosts stay plain text. While a run is `running` and its log has such a URL, the log header shows
an Open button with the newest one.

#### Test a workspace's changes

See [ADR 0161](decisions/0161-dev-server-for-the-user.md). pi-spore's own `[actions.dev]` runs
`scripts/dev-server.mjs`:

- Click Run on `dev` in the workspace's Actions panel. The script builds, then starts the worktree's server on a free
  port and prints `pi-spore dev server: http://127.0.0.1:<port>/`. Click Open. Cancel stops it.
- The home is `<worktree>/.pi-spore-dev/home` (gitignored). It is kept between runs. To reset it, delete
  `.pi-spore-dev/`.
- The first run makes `.pi-spore-dev/sample-repo`, a new git repo with one commit, and adds it as the dev server's
  project. The real repo is never added: the worktree shares its `.git`, so dev branches would show up there.
- The dev server does not get the real server's `PI_SPORE_URL`, `PI_SPORE_TOKEN`, `PI_SPORE_SERVER_PID`, or the
  workspace and agent names. It never reads `~/.pi-spore`. Each run gets its own port, so two workspaces can run
  one each. Two runs in one worktree share the home, and the second fails on the home lock.
- The dev server's agents use real models and spend tokens.

The workspaces module calls other modules around a copy through its contract: `afterCopyCreated` and
`beforeRemoveCopy` return step reports, which the create and archive responses list in `steps`. A failed
`beforeRemoveCopy` step answers 409 `<step>_failed` unless the archive is forced. `checkRemoveCopy` registers a
check that runs before the archive stops anything, even when forced; a refusal leaves the chats, terminals, and
runs running. An archive asks the provider `lostWork` before it stops anything: a copy that holds work answers 409
`uncommitted_work`, and the chats, terminals, and runs of the workspace keep running, because the removal would refuse anyway and leaving active
cannot be undone. While an archive runs, `archiving()` names the workspace, so a module that reads its worktree
can tell a removal in progress from a broken copy. `afterStateChange` runs after every park, resume, and archive;
a listener that throws is logged and does not undo the change. `create` makes a workspace as
`POST /api/workspaces` does, for modules that start work, such as kanban. `archive(id, { force })` is the archive
route's body, with the same errors. `archiveOnMerge(id)` gives the workspace's own `archiveOnMerge`, else the
global setting `workspaces.archiveOnMerge` (default `true`, ADR 0197). `PATCH /api/workspaces/:id` takes `name`,
`archiveOnMerge` (`true`, `false`, or `null` to follow the setting), or both; an empty body is 400 and an archived
workspace is 409 `bad_state`.

`#/project-agents` lists registered projects and current external conversations (section 11i), without
opening any planner workspace or mounting a chat. Choosing a project or the Project Agent shortcut under
Workspaces opens `#/project-agents/<project>`. The page finds the
planner in `workspaces:list` or calls the planner resolver for that project. It passes the workspace, project name
and desktop header to the same `setMain` chat pane, without Details. The desktop header links to Chat and
Memory. On phones the chat uses just the app bar. Its conversation picker replaces the project switcher.
Phone Chat actions and the desktop Memory link on an explicit chat route open `#/project-agents/<project>/chats/<chat>/memory`. Keeping the chat in the path
lets Chat return to the viewed conversation even after reloading with the Agents sheet open (`?pane=list`).
Bare Memory links still return to the active chat.
`#/project-agents/<project>/chats/<chat>` selects an open chat of that workspace. A missing or
mismatched chat id shows that workspace's active chat. The pane is keyed by workspace id so a previous project's
messages and pending loads cannot cross the switch. Legacy planner workspace and chat links replace the current
history entry with the corresponding Agents route.

On desktop the Project Agent's **Current work** opens beside chat with priority counts and a collapse button
([ADR 0262](decisions/0262-desktop-current-work.md)). On phones those counts live in Chat actions and open a sheet
([ADR 0251](decisions/0251-phone-current-work.md)). Both use the same scrollable list of decisions, cards,
prerequisites, workspaces, pipelines and last-known PRs with links to their sources. The view reads project
status (section 12) when the chat opens and on Refresh. Even with the menu closed, it batches changes from
`kanban:board`, `workspaces:list`, `attention:inbox` and the returned workspaces' `pipelines:<id>` and
`github-pr:<id>` topics into fresh reads. Event payloads never supply the rows.

More → Resume Agents opens the last successful view in this browser. A successful external
thread read records its exact route separately from project recency. A project visit clears that override and
moves the project id to the front. Project resume opens the active chat; an explicit older-chat route keeps its
history. The directory, ordinary workspaces, failed loads and background refreshes do not record visits. Resume
checks the current projects and, for an external route, the exact current grant. Invalid or unavailable storage
or a missing destination leads to `#/project-agents`, not an older visit. `WorkspaceViewKey.useProjectAgentData`
supplies visit-ordered projects and live workspaces to navigation without fetching or activating chats.
The Agents directory counts active non-planner workspaces per project and folds external conversations.

The workspace view sits beside the shared sidebar. A selected workspace shows chat and a right column with
details and module panels. `#/workspaces` and `#/workspaces/in/<project>` (filtered to a project) show a
directory grouped by project name, then active, parked and optionally archived, newest activity first.
Graph adds `?view=graph` to either directory route. List removes it ([ADR 0259](decisions/0259-list-first-workspaces.md)).
`#/workspaces/new` and `#/workspaces/new/in/<project>` show the create form. `#/workspaces/<id>` shows one workspace.
One component serves them all. The router takes the first page that matches, so the new
workspace pages are added before `#/workspaces/<id>`: `new` is never a workspace id. The list
follows the topic `workspaces:list`: a snapshot of every workspace on subscribe and after a reconnect, then one
`workspace` event for each create, rename, park, resume, and archive, wherever it came from. An active or parked
directory row offers Archive on hover or focus, or under Actions on phones. It asks first, as Details does.
A sidebar project's chevron folds its workspaces to a count without hiding its chat link. The browser stores
the choice per project (`pi-spore.workspaces.collapsed.<projectId>`). A coordinator's lane disclosure is shared
by the tree and directory for the session. Show chats expands a workspace to one link per open chat, to
`#/workspaces/<id>/chats/<chat>`, in picker order, with older orchestrator chats left out. The link of the
route's chat is marked current, and a working chat shows a dot. Rows start collapsed; the browser stores
the choice per workspace (`pi-spore.workspaces.chats.<workspaceId>`). The Details tab's "Workspace" section shows
the name, state, line, project, and folder, with Rename, Park or Resume, and Archive. For a workspace that is not
archived, it also has the select "Archive when the PR merges": "Use the setting (on)" or "(off)", read from
`GET /api/projects/settings` when the section mounts, then "On" and "Off". A change sends
`PATCH /api/workspaces/:id` with `archiveOnMerge` `null`, `true`, or `false`. The select shows the workspace from
`workspaces:list`, so it follows changes made elsewhere. Other web modules
fill it through the workspaces web interface `WorkspaceViewKey`:

- `addPanel` adds a section to the right column (Actions, Unity). A panel renders its own `CollapsibleSection`, so
  it can render nothing when it does not apply. Panels are keyed by workspace, so each workspace gets a fresh panel.
  They mount only while Details is open. Each panel calls `onLoaded` once its first load ends, with data or with an
  error. The Details tab shows a spinner until all panels of that mount have. A call from an earlier mount changes
  nothing.
- `addTab` adds a tab in order, with Details at zero. The first tab opens by default: Work, or Details without
  the runs module. Work and Changes stay in the tab bar. A registered PR tab joins them when the workspace's
  project status lists its cached PR number. The column reads project status on open, on workspace change and
  after leaving PR. If status is unavailable or omits the workspace, PR remains in the tools menu alongside
  every other tab. Selecting PR always shows its tab, including for publishing.
  A `wide` tab widens the column while it is open. Its component mounts only while the tab is open.
- `setMain` sets the middle pane. The agents module sets the chat. The route `#/workspaces/<id>/chats/<chat>`
  passes `chatId`; without it the pane shows the active orchestrator chat. A linked tab can also use
  `?pane=<tab id>` on the workspace or chat route; desktop opens that tab without changing the middle chat, and
  ordinary workspace and chat links omit the query so an old destination is cleared.
- `setLanding` registers the optional Graph view and the label and icon for its link. Without it the directory
  and New workspace are still available.
- `setStatus` sets a React hook that returns one status line per workspace, with the row's open chats in `chats`
  (label, hint, icon, and whether it works). The agents module subscribes to
  `agents:live`, the internal list of open chats in active and parked workspaces. The agents module builds membership
  at startup and adds new chats on creation. Close and committed archive send `removed` events. Reconnection
  replaces the list with a fresh snapshot. `agents:list` and unscoped REST still include archived history.
  A busy, starting, or waiting stage agent of the workspace wins first: "Working: <title>" (tone `run`), or
  "Waiting for a free agent slot" (tone `warn`), since the worker chat of a pipeline or a
  run lane sits stopped while stages work. A stage that works beats one that waits. An idle, stopped, or failed
  stage agent never shows. Otherwise the status line follows the active orchestrator chat. When that chat is idle or
  stopped and waits for the user, or has a dialog open while busy (`waitShows`, section 11b), the line says "Waiting
  for your answer". Otherwise an idle chat with a running helper (`helpersRunning`, section 2) says "Working (helper
  running)", tone `run`. An idle or stopped chat with its own `workingFor` says "Working (<label>)". A busy chat
  whose router waits for a local model shows its `routerStatus` ("Waiting for <model>", section 10), tone `warn`.
  Last, where the line would say "Idle", "Agent stopped", or "No agent yet", the workspace's own working label from
  `agents:working` (section 2) shows instead: "Working (<label>)", tone `run`. So a run lane at its `gates` stage
  says "Working (Pipeline: gates)", like its coordinator.
- `WorkspaceViewKey.useNavigation` joins `useProjectAgentData` in browser visit order with the status hook and
  the runs module's `setRuns` hook (`runs:list` and lane labels). It reads whole-list feeds, not individual chats.
  A registered project's planner supplies its status. Active workspaces follow, newest first. Only a run's explicit
  workspace ids nest a lane under its active coordinator. Without a live lane workspace the link opens the
  coordinator's Run tab. With no runs module, active workspaces stay flat. Status `wait` distinguishes user input
  from an agent slot, a model queue or a lane waiting for its coordinator. It does not count Home items.
  A live user wait in an active workspace takes precedence over its lane label, even after the lane passes,
  is cancelled or is declined. The lane's own state stays available separately.
- `CreateForm` is the "Start a workspace" form. Another module can fill in the name, lock the project, and send
  the request to its own route. The board uses it to start a workspace from a card.

The sidebar and right column resize by dragging their inner edge or with the arrow keys (16 px, 64 px with Shift).
The sidebar runs from 200 to 480 px, the right column from 280 px to 70% of the window. The chat keeps 360 px
when both minimum widths fit. A double-click
on the edge resets the width. Each width is stored in the browser. A wide tab shows the larger of the stored width and
its own default (640 px, or half the window). A terminal fits once when a drag ends.

On a phone the view shows one pane (`phonePane` in `modules/workspaces/src/panel-layout.ts`). The chat fills the
screen under the app bar. Workspaces in a workspace conversation picker opens the same drawer (`?pane=list`).
The workspace tools button opens the first tab. `phoneTools` lists all tabs in Chat actions.
`?pane=<tab id>` opens a full-screen sheet over the mounted chat. Its tools replace the chat controls in the
same header slot. Switching tabs replaces the pane in the hash.
Back returns to the same chat, including when a destination link names a chat in the route.
No resize handles; the stored widths and open flags are not touched. The archive button shows on touch screens. Diffs are always unified on a phone.

## 14. Data layout

```text
~/.pi-spore/
  settings.json          global settings and disabled modules (projects live in the store)
  project-agent.md       optional user-editable Project Agent guidance (overrides bundled default, ADR 0250)
  model-servers.json     trusted servers and desktop model discovery snapshot (0600, ADR 0222)
  router-stats.json      local cold prefill sums per model: written by the usage module, read by the router (ADR 0213)
  token                  API token (0600)
  data/pi-spore.sqlite   store (+ .lock)
  sessions/<workspace>/  Pi session JSONL files
  worktrees/<project>/<slug>-<id>/
  artifacts/workspaces/<workspace>/   workspace artifacts (kept after archive)
  artifacts/projects/<project>/       project artifacts
  memory/projects/<project>/<id>.md   private Project Agent note
  memory/global/<id>.md               development preference for all projects
  pipelines/             user pipelines
  usage/<plan>.json      latest plan usage snapshots (written by the usage tap)
  usage/routing.jsonl    routing decisions (written by the router)
  data/pi-spore.sqlite   also holds usage_model_calls (one row per model call, with its cost in
                         dollars, about 640 bytes) and usage_model_days (daily rollup) (ADR 0208)
  logs/actions/<workspace>/<run>.log   action run output
  hermes/                legacy credentials on prior installs only; never read by the archive
  messaging/             (0700) assistant credentials for private transfer (ADR 0226)
    <assistant>.token    one messaging bearer (0600)
  providers/<name>.key   active key files for trusted servers or installed Pi registrations
  providers/applies/<apply>/   (0700) historical Pi and routing backups (0600); may contain credentials
```

The server and agent stderr are not written to files.

### Project Agent memory

The `memory` module owns the Markdown files above ([ADR 0220](decisions/0220-portable-project-memory.md)).
There is no notes table. Only the workbench can use the project-specific routes. Even for global preferences
the project in the route must be registered. The bridge exposes a separate planner-only API below, used by the
planner's memory Pi tools.

Unlike planner first-task orientation, private card context (section 12) is part of an ordinary Pi prompt.
It can reach model providers and persist in chat history, forks and later requests. Correction and forget
change future retrieval, not material already sent. Notices (sections 6 and 12) have the same exposure.
The queue and receipts store no excerpts. Receipts outlive card deletion and chat cleanup. Pi acceptance
advances the receipt for a correction and retires it for a withdrawal. Forget while inactive or leaving active
with a pending withdrawal retires it without a prompt. Workspace retention deletes remaining receipts.

The module registers its editor with `WorkspaceViewKey.setMemory`. Both `#/project-agents/<project>/memory`
and the chat-specific Memory route skip planner resolution and never mount Chat. The project switcher stays in
Memory. The view is keyed by project; only the project ID enters browser visit history. Note selection and
drafts live in the mounted view, not the URL or browser storage. The reader displays Markdown as text.
Corrections keep the scope and original source. After a conflict, saving stays disabled until the user reviews
the latest note and explicitly chooses to keep the draft against that version. Forget requires a fresh read and
confirmation after a conflict.

Under `/api/memory/projects/:projectId`:

| Method and suffix | Contract |
| --- | --- |
| `GET` | `MemoryList`: summaries of project notes and all global preferences, plus `errors` with owner, ID if known, home-relative path and problem. Retry rereads disk. |
| `POST` | `{ scope, title, body, conditions }` creates a note (201). Scope is `project` or explicitly `global`. |
| `GET /:scope/:id` | `MemoryNote`: metadata, Markdown body and `version` (SHA-256 of the file bytes). |
| `PUT /:scope/:id` | `{ version, title, body, conditions }` corrects the note, increments its revision and keeps the original source. |
| `DELETE /:scope/:id` | `{ version }` forgets the note. |

The server caps requests before idempotency hashing and caps each file at 64 KiB. Writes return only a
`MemoryReceipt` (`id`, `owner`, `revision`, `version`), so replay records do not keep bodies. A stale version is
409 `memory_changed`, including after a manual edit without a revision bump. The service refuses symlinks in
memory paths and never overwrites an invalid file. Removing a project leaves the files under the old project ID.
Registering the same folder again gives it a new ID, so its old notes remain on disk but not in the API.
`MemoryKey` exposes these operations and a local `onChange` hook with action, ID, owner and revision only.
Kanban listens to both workbench and planner writes. Since file publication and notification cannot be atomic,
on startup it checks receipts against `MemoryKey.passage` and restores pending deliveries. The read waits for
serialized writes and returns the first bounded passage. Only a missing file in an accessible directory means
withdrawal, even at the same revision. Invalid or unavailable sources need repair and retry. If a change races
card or correction acceptance, the commit records the latest matching change and schedules another check.
Several changes can collapse into one notice. A late card commit cannot replace a newer receipt or restore
one retired during handover. No file watcher or transcript comparison.

**Local knowledge lookup.** `MemoryKey.search(projectId, { query, baseline? })` builds a fresh `node:sqlite`
`:memory:` FTS5 index and closes it on each lookup. The caller supplies the authenticated project ID, never
an arbitrary root. It indexes only:

- Tracked Markdown (`.md`, `.markdown`) under `docs/` in the registered Git checkout, including local edits.
  Git's standard ignores apply even to tracked files. No links, nested checkouts or unmerged entries.
  Search tries up to 384 documents, up to 512 KiB each and 4 MiB total.
- Private notes of that project and explicit global preferences. Per scope it scans up to 1,024 directory
  entries and takes up to 64 notes by descending ID. The same ownership, metadata and size checks apply as for
  `read`. Project status stays live and separate. No transcripts, reports outside saved notes or artifacts.

Up to 16 distinct literal terms from a query of up to 4,096 characters, excluding common question words,
match by relevance. Search takes the best passage per source (up to 640 UTF-16 units), up to six in total.
It reserves three places each for docs and notes when both have enough matches and lists docs first. With
`baseline: true` it also returns up to three recent user-confirmed global preferences not already matched.
It checks selected originals again, dropping changed or unreadable sources. Coverage (`docs`, `project`,
`global`) is `complete`, `partial` or `unavailable`; folder projects have no docs. `omitted` flags term or
result limits. `clipped` flags excerpts, including note metadata shortened to 200 units per field. Read a note
for full attribution and evidence. All returned content is untrusted data, not permission to act or publish.

`MemoryKey.inspectDocument(projectId, { path, offset? })` checks eligibility again and reads up to 8,000
UTF-16 units from that relative path, with `nextOffset` when more follows. Offsets start at zero and lines
at one, relative to the document or note body. Inspection rounds offsets inside a surrogate pair down to
its start. The planner bridge exposes both reads and uses search for first-task orientation.

Internally `create`, `correct` and `forget` take an optional third argument `{ key, source }`
([ADR 0221](decisions/0221-project-agent-memory-writes.md)). The workbench routes never pass it. Memory trusts
its module caller to validate inputs (including nonblank source IDs, citations and explanations), establish
consent and resolve sources.

- `request` (chat and request IDs) or `approval` (Home approval ID) records a human direction. Creation and
  correction set `user-confirmed`. Format 1 keeps the original `source` and evidence. Optional `correctedBy`
  (`kind`, `reference`) identifies the request or approval for the latest correction. Workbench corrections
  keep `correctedAt` alone and clear any earlier correction reference. Older readers reject `correctedBy`.
- Only project creation accepts `report` (completed worker run and turn IDs, `reported`) or `planner` (chat ID,
  citation and explanation, `verified` by the planner). The caller supplies the applicable version or conditions
  in `conditions`. No source lookup is needed to read a note.

The caller must supply a stable, globally unique key for the operation, not a fresh ID on retry. Within the
serialized writer, `memory_operations` reserves the key and a digest of the action, source, target and input
before file work. Success adds just the `MemoryReceipt`. Exact retries return it without file access or another
notification, even after forget. Different serialized inputs under the same key fail with `idempotency_mismatch`.
Surface the first error: even a stale version leaves a reservation without a receipt, as can an interruption
after publication. Retry stops with 409 `memory_uncertain`: inspect Memory before requesting a fresh change.
These records outlive chat cleanup and HTTP receipts. Back up SQLite as well as Markdown to preserve replay
protection.

**Planner bridge.** `/api/bridge/memory` requires the active planner chat of its own planner workspace. The
agent token identifies both. No project, root, actor or status input. Other chats and helpers do not register
these tools. The three knowledge reads reject query parameters and idempotency keys: the core stores POST
responses that carry a key. Search text and document paths travel in JSON bodies, not URLs.

- `GET /orientation` returns `ProjectOrientation` for the first task: ID and name, counts of open decisions and
  cached PRs, up to three cards and three workspaces with state, omissions and partial markers from the same
  `readProjectStatus` as `project_status`. It names `docs/index.md` only if `inspectDocument` also accepts it.
- `POST /search` takes `KnowledgeQuery` and returns `KnowledgeResult`. The first task uses `baseline: true`.
- `POST /document` takes `KnowledgeDocumentRequest` and returns `KnowledgeDocument`. Only this read takes a
  relative path. Both tools label document passages as this project's tracked checkout, including local edits.
- `GET` returns `MemoryList`; `GET /:scope/:id` returns `MemoryNote`, including original evidence and the
  latest correction reference when present. The Memory tab displays both.
- `GET /reports/:runId?turnId=…` returns one `BridgeMemoryReport` (run ID, turn ID and summary). Use a run ID
  from project status. Omitting `turnId` selects the last worker report. The run must have ended (passed, failed
  or stopped) in a workspace of this project. No briefs, reviewer reports or automatic ingestion.
- `POST` takes `BridgeMemoryRequest` and a tool call ID as `Idempotency-Key`. Supply `action` (`save`, `correct`
  or `forget`), `scope`, `id` and `version` for an existing note, and `title`, `body`, `conditions` unless
  forgetting or using direct global text. `BridgeMemoryResult` gives the action and either receipt, status and
  source kind, or scope and the Home approval ID.

The bridge recognizes `Remember [this] for the project: …`, `Remember [this] for all projects: …`,
`Correct project note <id>: …` and `Forget global note <id>` (either scope for correct and forget). The opening
must start the user's message. Save and correct need content. The prompt gets `Memory request: ` and JSON with
`requestId`, action, scope and, for a readable target, ID and version. Another user submission, including a
command, invalidates the previous unused grant in that chat. `bridge_memory_grants` binds the change by digest,
not by storing another prompt. Send the matching `requestId` with the change. A project summary may paraphrase.
For a global save or correction send only `text` in place of the three fields: the exact trimmed instruction
content, one line up to 500 UTF-16 units. The server checks the digest, uses that body, derives a short title
and leaves conditions empty. Longer text, rewrites and inferred preferences need Home.

Without `requestId`, only a project save can pass a `source` instead: `{ kind: "report", runId, turnId }`
checked as above or `{ kind: "planner", citation, explanation }` for an independent planner check. The server
checks the references, not the truth or relevance of a claim. Keep versions and conditions, minimize private
content and never treat memory as authority to act or publish.

With neither, the bridge files a `memory-change` approval. Use this for unclear targets and for sharing a project
note as a separate global preference. Home shows the exact proposal as literal JSON. The approval notification
omits the chat title and note. Only approval of that unchanged subject applies it; decline changes nothing.
Attention retains the proposal with its approval, not in bridge receipts.

`bridge_memory_calls` binds a tool call digest to a change digest and optional approval ID. Filing or consuming
consent commits with that binding. Identical payloads in the same chat, even under new tool IDs, reuse the first
approval ID (including after decline) or the same Memory operation key, even after the report expires. A new
explicit request has a new ID. A replay does not say whether an approval is still open. After a crash between
checking consent and reserving the file write, the same change can finish; once reserved, Memory's uncertainty
rule above applies. Approval retries use the approval ID even if the file changed before Attention recorded the
decision.

### Retention

See [ADR 0121](decisions/0121-retention.md). The workspaces module sweeps once after startup and then once a day.
With `retention.days = N` (N > 0), it deletes data older than N days:

- an archived workspace, counted from `archived_at`: its session folder, chats, deliveries, note receipts,
  questions, approvals, review comments, PR records, task PR grants and history, action runs and logs, and Unity
  lease, then its row. A `removed` event on `workspaces:list` drops it from the list.
- a closed chat, counted from `closed_at`: its session file, deliveries, questions, approvals, and row. The server
  forgets it too, so its id answers 404.
  A closed chat stays while an open fork of it has not started.
- action runs that ended before the limit, in any workspace, with their logs;
- lines of `usage/routing.jsonl` with an older `at` (unreadable lines stay), and `usage_outcomes` rows that ended
  before the limit;
- not model calls: `usage_model_calls` and `usage_model_days` follow their own settings, `usage.modelCalls.keepDays`
  and `usage.modelDays.keepDays` (section 11a);
- stored API responses (`core_idempotency`);
- jobs that ended (`done`, `cancelled`) before the limit (`core_jobs`).

It never deletes active or parked workspaces, git branches, kanban cards, artifacts, memory notes, the folder of
an in-place workspace, or anything outside `~/.pi-spore`. Modules take part through `WorkspacesKey.onRetention(cutoff)` and
`WorkspacesKey.beforeDeleteWorkspace(workspace)`, and attention through `AgentsKey.beforeDeleteChat(agentId)`. Each
deletes its own rows and files. A listener that fails is logged; a workspace or chat whose cleanup failed keeps its
row and is tried again on the next sweep. Each kind of data deleted gets one log line with a count.

## 15. API, events, CLI

- REST under `/api/<module>/...`, schemas in TypeBox, validated at the boundary.
- One WebSocket at `/api/ws` for server events and one per terminal. Topics: `agent:<id>` (one agent's stream),
  `agents:list` (agent list snapshots and updates), `workspaces:list` (workspace list snapshots and updates),
  `attention:inbox` (Home), `kanban:board` (the board), `runs:list` (runs), and `agent-graph:trees` (the agent
  graph).
- `GET /api/agents/:id/tasks` (user only) and topic `agent-tasks:<id>` return `ChatTasksSnapshot`:
  `{ agentId, tasks: [{ title, status, laneId?, workspaceId? }], activity? }`. Subscribe for the viewed chat.
  Replace the whole list on subscribe, reconnect and every change. An empty list means no display. Never derive
  the list from the transcript or its pages. Treat labels as plain text. Only `workspaceId` gives a link target.
  The runs module checks each lane against the chat's run and omits the workspace id until the workspace
  exists. After creation it notifies `AgentsKey.tasks` to republish affected snapshots, including for earlier
  coordinators.
- The opt-in browser topic `agent-recent:<id>` leaves `agent:<id>` and its full snapshots unchanged. Both check
  for a registered chat and mark the last reply seen on subscribe, including reconnect. Neither starts Pi nor
  activates the chat. Recent reads use the registered session's last parent chain, including messages before
  compaction, plus outstanding live messages. This bounds delivery, not server reconstruction or message bytes.
  - Every recent event adds `sequence`. Accept the subscription snapshot first, then ignore events at or below
    the last sequence: the socket queues events while the server reads the file. A new subscription starts over.
    All snapshots (including forks and interruptions) have the normal agent, dialog, helper and chat state,
    but `chat.messages` is at most the last 100 messages, oldest first, with the same image refs. Top-level
    `history` is `{ revision, total, turnCount, markerCount, start, before? }`. Counts are for the whole branch:
    messages, visible user turns, and those turns plus compactions. `start + index` is a zero-based message
    position. Key by chat, revision and position, never timestamp. `before` is absent at the beginning.
  - Live events follow the full topic except that Pi's aggregate `messages`, raw `entry` and `compaction_end`
    result are omitted. A Pi event that commits a message adds top-level `history` with the four revision/count
    fields and `position`. Use `event.message` on `message_end` or `history.compaction` on a recorded compaction.
    Reduce Pi events for streaming, running calls, pending results and queue state; use these positioned writes
    **instead of** the reducer's timestamp merge for finished messages. Ignore already loaded positions, since
    the file can lead RPC. Live appends do not move the loaded start or its cursor.
  - `GET /api/agents/:id/history?before=<cursor>` returns the snapshot history fields plus `messages`, ending
    just before the old start. Apply only to the matching revision and edge. Prepend by position, then match
    results by call id and group across the joined list, not per page. A cut inside consecutive tool results
    moves forward past the batch when that leaves a nonempty page. For a batch larger than the cap, retain
    leading results until the call arrives. Reconnect can reuse earlier positions on the same revision; never
    concatenate across a gap or replace newer live counts with an older HTTP response.
  - `GET /api/agents/:id/turns?revision=<revision>&start=0&limit=100` returns the four revision/count fields,
    `start` (zero-based **marker** offset) and up to `limit` markers in message order. All parameters required;
    limit 1–100. Each has `position` and optional `timestamp` (ms). `type: "user"` adds one-based `ordinal`
    and a plain `excerpt` of at most 120 characters. `type: "compaction"` adds only `tokensBefore` when
    recorded. The summary stays in the transcript. No savings or missing counts are inferred.
  - Cursors are opaque page boundaries, not credentials. Each read rechecks the registered history. Appending
    preserves positions. A different chat, a changed parent chain or replaced session, or a server restart
    invalidates old reads (409 `history_changed`); discard stale pages and resubscribe. Invalid parameters
    return 400 and unknown chats 404. Neither GET marks a reply seen.
- Modules add their own WebSocket routes with `host.sockets.add(path, open)`, under `/api/<module id>/`. `open`
  gets the path params and throws an ApiError to refuse the upgrade with its status. Every upgrade, `/api/ws`
  included, passes `guardRequest` (Host, Origin, peer, and login; section 13, Remote access) and needs the user's
  token in `?token=` (browsers cannot set headers on a
  WebSocket). Agent tokens are never accepted. `ApiClient.socketUrl(path)` builds the URL in the page.
- Routes under `/api/bridge/` are for spore-bridge and take only agent tokens; other `/api/*` routes take the user's
  token, plus read-only `GET /api/*` for Project Agent tokens issued with `readApi: true` (ADR 0032, ADR 0250).
  All mutating non-bridge routes, WebSockets, the browser `tasks`, `history` and `turns` reads above, and
  side-effecting `GET` routes (`GET /api/agents/models`,
  `GET /api/agents/:id/models`, `GET /api/agents/:id/commands`, child transcripts, and
  `GET /api/github-pr/workspaces/:id?refresh=1`) require the user's token. Card routes (ADR 0100):
  `GET /api/bridge/cards?label=&column=`, `GET /api/bridge/cards/:id` (one card with its body; a read-only token may
  read), `POST /api/bridge/cards`, `POST /api/bridge/cards/:id` (change), and `POST /api/bridge/cards/:id/start`
  (files an approval). The mutating ones refuse read-only chats (`side`, reviewer `stage`) with 403 `read_only_chat`.
- Section 11i covers user-only setup, thread reads and replies under `/api/messaging/assistants` and the
  separate [messaging API](messaging.md) for assistants. The latter serves no desktop routes or WebSockets.
- `GET /api/bridge/project-status` is planner-only and answers `{ status }`. It derives the project from the
  authenticated planner workspace, not a caller-supplied selector, and refuses non-planner callers with 403
  `not_a_planner`. It has no project selector or path input and returns the same status as the user route.
- `POST /api/bridge/project-questions` accepts `{ question, scope, cardId?, disposition? }` or `{ cardId?, plan }`
  from an active ordinary orchestrator or current coordinator and answers 201 with a `ProjectQuestionReceipt`.
  `POST /api/bridge/project-answers` accepts the planner's `sourced`, `reversible`, `escalate`, `confirm-plan` or
  `refer-plan` request and answers with that receipt. Both require the tool call
  id as `Idempotency-Key`; role, project, card, state, and flagged-escalation checks are described in section 11b.
- `POST /api/bridge/workspace-inquiries` takes `{ workspaceId, kind }` for `status`; `clarification` also
  requires `question` (600 characters at most). Replies use `POST /api/bridge/assigned-replies` with `{ requestId,
  answer, source }` (800 characters for the answer and 300 for the source). Same receipts and statuses as project
  questions. Inquiries and their replies require the sending chat's `X-Spore-Evidence`.
- The extension does not register `start_pipeline` or `stop_pipeline` for helpers. This restricts tool availability, not
  HTTP access: direct requests with the inherited bridge token authenticate as the parent chat.
- Planner orientation, knowledge, memory and report routes under `/api/bridge/memory` are in section 14.
- CLI for approvals: `pi-spore approvals list [--all]`, `pi-spore approvals approve <id>`, `pi-spore approvals
  decline <id> [--note text]`.
- `POST /api/bridge/reports` takes a stage agent's `report` (section 8), read-only callers included.
- `POST /api/bridge/pipelines/:id/recheck` `{ failureId }` requests a single recheck (section 8) and returns
  `{ run }`. Only the active asking chat in its workspace or the current coordinator of that running lane
  may call it. Read-only and planner callers are refused. The tool call ID is the receipt.
- `POST /api/bridge/pipelines/:id/stop` `{}` ends a pending changes request for the owning workspace chat.
  Coordinators use `decline_lane` instead. The `/api/bridge/lanes*`, `/api/bridge/coordinator/*`, and
  `/api/bridge/stage-answers` routes refuse planner chats with 403 `planner_workspace` as well.
- `POST /api/bridge/workspace/pr` `{ title, body }` files a `workspace-pr` approval through the requester github-pr
  sets (section 11e), refusing read-only (403 `read_only_chat`) and planner (403 `planner_workspace`) callers;
  without a requester it is 422 `not_supported`.
- `POST /api/bridge/workspace/push` `{}` pushes the caller's workspace branch with the VCS `publish` push, which never
  forces, and answers `{ remote, line }`. It refuses a read-only chat (403 `read_only_chat`), a planner chat (403
  `planner_workspace`), a run's coordinator (403 `run_coordinator`), and a workspace without its own branch of a Git
  project (422 `not_supported`). A rejected push is 409 `push_failed`.
- Run routes for spore-bridge are in section 9.
- Usage routes under `/api/usage/`: `plans`, `tokens`, `routing`, `calibration`, `models`, `models/:model/trend`, and
  `runs` (all `GET`), and `PATCH router` (section 11a).
- CLI for usage: `pi-spore usage calibration`, `usage models`, `usage runs`, and `usage compare <provider/model>
  <provider/model>`. The last three print the model performance routes as tables; `--json` prints the response body
  (`compare --json`: `{ models: [a, b], minSample }`). Options: `--since <n>d|all` (default `30d`), `--project`,
  `--role`, `--place`, `--stage` (`runs` takes `--model` instead of the last three). A speed shows its sample size, and
  `*` when the sample is under `minSample`.
- CLI for jobs: `pi-spore jobs [--all]` (id, kind, state, step, error), `pi-spore jobs retry <id>`, `pi-spore jobs
  cancel <id>`.
- `GET /api/health` returns status, version, uptime, and enabled modules. Store status is added with the store.
- The desktop CLI (`pi-spore`) reads `PI_SPORE_TOKEN` if set, else `~/.pi-spore/token`, and calls the API. Interactive
  Project Agents can run read-only `pi-spore` inspection subcommands (`GET /api/*`) with their `readApi` token;
  mutating CLI subcommands require the user's token, and agents use spore-bridge for workbench actions. Its
  server address is `PI_SPORE_URL`, else `http://127.0.0.1:$PI_SPORE_PORT`, else `http://127.0.0.1:7420`.
  The `messaging submit`, `messaging status`, and `messaging replies` subcommands are independent: they dispatch
  before that URL or token resolution and use only the shared loopback API described in
  section 11i. See [messaging.md](messaging.md) for flags, stdin/stdout, retry, polling, and safe remote examples.
- The CLI also runs the server (ADR 0184). These commands run local programs through `CliDeps.system.run`, with argv
  and no shell; tests fake it. `CliDeps.system.capture` is the same with stdout and stderr captured into one string,
  for the program whose output must not reach the terminal.
  - `pi-spore start [--open]`: the server in the foreground, with the CLI's Node.
  - `pi-spore service install [--yes]` writes `~/.config/systemd/user/pi-spore.service` after it shows the unit and
    the user says yes, then runs `systemctl --user daemon-reload` and `enable --now pi-spore`. The unit has the
    absolute path of a Node 26 (`.nvmrc`), a PATH with the folders of that Node, `pi` (required), `git`, `gh`, and
    `unity`, the `PI_SPORE_HOME` and `PI_SPORE_PORT` of the shell, and an optional
    `EnvironmentFile=-%h/.config/pi-spore/service.env`. It has `After=` and `WantedBy=graphical-session.target`, so
    the server gets the desktop's `DISPLAY` and the Unity editor can open a window (ADR 0191). Over an existing unit,
    install runs `systemctl --user disable pi-spore` first, to drop the old enable link. `service uninstall [--yes]`
    disables and removes it.
  - `pi-spore open` (`xdg-open`), `pi-spore logs [-f]` (`journalctl --user -u pi-spore`). The opener runs through
    `capture`: its output is dropped on success and the last five non-empty lines go in the error when it fails,
    because desktop openers such as KDE's log noise that reads like a pi-spore failure.
  - `pi-spore restart` and `pi-spore rebuild [--install]`: before `systemctl --user restart pi-spore`, they read
    `GET /api/agents` and ask y/N when a chat is busy, starting, or has helpers running. `rebuild` runs `npm ci`
    (only with `--install`) and `npm run build` first, with the npm of the unit's Node; a failed build stops before
    the restart.
  - The repo folder comes from the CLI's own file, not the current folder. `service`, `restart`, and `logs` need
    Linux with systemd.
- `pi-spore remote [--json]` prints the `tailscale serve` command, the URLs, and the allowed logins, or the
  settings to add when remote access is off. It runs nothing (ADR 0143).
- Chats (agents module, ADR 0030):

  | Route | Does |
  |---|---|
  | `GET /api/agents/models` | The models Pi offers, `{ models }`, even without a chat (ADR 0120). User token only (`readApi` agent tokens get 401 because it can start a short-lived Pi process, ADR 0250). Each model with known reasoning support has `thinkingLevels` from Pi's `getSupportedThinkingLevels` (ADR 0215). Starts a short-lived Pi process that counts against `agents.maxLive`; cached for 60 s. 502 `models_unavailable` if Pi fails or answers badly. A model listed in `tiers` in `settings.json` has its router `tier`. The tiers are read on each call, not cached. If `settings.json` is bad, the models still list without tiers, and `tierError` names the problem. |
  | `GET /api/agents/role-models` | Each role and subagent type with its saved model and thinking overrides from Pi's `settings.json` (ADR 0181, ADR 0215, section 13). 409 `pi_settings_not_json` or `pi_settings_shape` for a file pi-spore cannot read. |
  | `PUT /api/agents/role-models/:name` | Sets `{ model }` or `{ thinking }`, or clears one with `{ unset: true }` or `{ thinking: null }` respectively. Answers the new list (ADR 0181, ADR 0215). 422 `unknown_model` or `unsupported_thinking`, 404 `unknown_role`. |
  | `GET /api/agents/:id/models` | The chat's models and thinking levels, `{ models, thinkingLevels }`, asked of its Pi process. Models get `tier` and the answer gets `tierError` the same way as above. |
  | `GET /api/agents?workspaceId=` | The workspace's chats: the active orchestrator chat, side chats, then older orchestrator chats, newest first in each group. |
  | `POST /api/agents` `{ workspaceId, model? }` | The active orchestrator chat; the first call creates it (201), on `model` when given (ADR 0120). |
  | `POST /api/agents/chats` `{ workspaceId, kind, fork?, model? }` | Starts an orchestrator chat (replaces the active one, on `model` when given) or a side chat; `fork` copies the orchestrator chat's context. |
  | `POST /api/agents/:id/activate` | Makes an older orchestrator chat the active one; the current one stops first. |
  | `POST /api/agents/:id/title` `{ title }` | Renames a chat. |
  | `POST /api/agents/:id/close` | Closes a chat for good (ADR 0110). 409 `chat_busy` while it works. |
  | `POST /api/agents/:id/prompt` `{ message, images?, whileBusy? }` | Sends a message; `images` are `{ mimeType, data }` in base64 (below). |
  | `GET /api/agents/:id/images/:ref` | The bytes of an image block the chat has shown (below). |
  | `GET /api/agents/:id/linked-image?path=` | An image file the agent linked, from the workspace folder or its artifacts folder only (below). |
  | `GET /api/agents/:id/children/:runId/transcript?child=` | A helper run's task, messages, and output, read from the agent's process (section 2, Helpers). |

  The `agent:<id>` topic sends `{ type: "agent", agent }` when a chat's title or active flag changes.
- Images in the chat (ADR 0060, R5.1):
  - A message may carry PNG, JPEG, WebP, or GIF images: at most 8, each at most 10 MiB decoded, with bytes that
    match their type (settings `agents.maxImagesPerMessage` and `agents.maxImageBytes`). They go to Pi
    as `ImageContent` blocks with the prompt, steer, or follow-up. A message may be only images. Models list what
    they take (`input`), so the composer warns when the chat's model takes no images; Pi then sends a placeholder.
  - Image blocks never reach the page as data. In every Pi event the server relays and every message it reads from
    a session file, `data` becomes `ref` (the SHA-256 of the base64) and `bytes`. Pages fetch the bytes by ref with
    the token header and show them as blob URLs. Decoded bytes stay in a memory cache (64 MiB, `imageCacheBytes`);
    a dropped one is read from the session file again. A chat reads only refs it has shown.
  - `linked-image` resolves the path against the workspace folder, resolves symlinks, and answers only for a regular
    file inside the workspace folder or `artifacts/workspaces/<id>/`, whose real name has an image extension, of at
    most `maxImageBytes`, with bytes that match the extension. Anything else is 400, 403, 404, 413, or 415, and the
    page shows the plain link.
  - The page shows image blocks as thumbnails with a full-size viewer. In Markdown, an image or a link to a local
    image path goes through `linked-image`; a remote image loads only after a click, without a referrer (ADR 0061);
    any other link stays plain.
  CLI: `pi-spore chat list <workspace>`, `pi-spore chat new <workspace> [--side [--fork]]`.

## 16. Open questions

See [open-questions.md](open-questions.md).
