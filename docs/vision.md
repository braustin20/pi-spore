# pi-spore: Vision and Requirements

pi-spore is a single-user, local agent workbench. It runs Pi coding agents across many Git projects (Unity games
first) and makes the worker → reviewer → adversarial reviewer flow durable, enforced, and visible. It replaces the
current setup: Orca terminals, hand-made worktrees, setup scripts per repo, and prompt templates that nothing
enforces.

Requirements are numbered so decisions and code can cite them (`R3.2`). "v2" marks work that is designed for but
not built in v1.

## R1. Product shape

- R1.1 A local server, a browser UI, and a thin CLI (`pi-spore`). One user. No accounts, no hosting.
- R1.2 The server binds to `127.0.0.1` only and requires a token that the CLI and the UI read from
  `~/.pi-spore/`. A phone may reach it through `tailscale serve` on this machine, only on hosts and for Tailscale
  logins the user lists (ADR 0143). Never through Funnel. The messaging listeners are separate and off by
  default (R19.11).
- R1.3 pi-spore replaces Orca for agent and Unity work: worktrees, setup, terminals, Unity launch, agent status.
- R1.4 Each workbench chat belongs to one runtime. Pi is the default and runs all orchestrators. Only a
  user pipeline can explicitly select Antigravity or Codex for a one-shot reviewer or scoped implementation
  worker. Each stage is independent. Pin runtime, model, effort, access and requested resources before launch.
  A native worker without a file or access setting edits the assigned workspace through scoped operations and
  runs host actions by default. Explicit isolated stages keep disposable checks; file grants stay single-file.
  Neither CLI gets a direct checkout mount or host shell. Multi-file stages use the project-wiki skill and may
  select the installed CLI and its read-only file login. Workspace stages can use a fixed public Context7 query.
  Workspace workers may edit Unity source with the editor closed or with a dedicated worker editor (R10.7). Unsupported
  capabilities fail closed. A change in file protection revokes snapshot access even at the same revision.
  Pi loads the same auth, models, settings, skills, extensions, prompt templates, AGENTS.md files, and MCP config
  as the `pi` CLI. Extensions that work in `pi` today (Strata
  auto-start, claude-bridge, pi-subagents, pi-mcp-adapter) work unchanged in pi-spore. Extensions the user excludes
  for agents (R3.7; by default pi-lens) do not load in agents. A remote peer (R19) is not a workbench agent.
- R1.5 Features beyond a small core are modules in this repo with a typed contract (see architecture).
- R1.6 State survives a server restart: workspaces, runs, pipeline stages, questions, approvals, cards, and
  transcripts. Work that was cut off resumes or is clearly marked as interrupted. Never replay a cut-off
  model turn to restore a chat. Pre-upgrade chats belong to Pi. Never resume or fork across runtimes.
  Nothing is silently lost.

## R2. Projects and workspaces

- R2.1 A project is a Git checkout or a plain folder, registered by path.
- R2.2 A workspace is one piece of work: a chat with its worker, its changes, its terminals, and its artifacts.
- R2.3 A workspace starts from a first prompt or a kanban card. The first prompt or card title names it. It can be
  renamed, parked (agents stopped, files kept), and archived (transcripts and artifacts kept as history).
- R2.4 Git isolation options: a new worktree at `~/.pi-spore/worktrees/<project>/<slug>-<short id>` on branch
  `<prefix>/<slug>-<short id>`, an existing branch, or the main checkout.
- R2.5 Folder isolation options: a scratch copy or the folder itself.
- R2.6 New worktrees get the gitignored files they need from a declared copy list in
  `<project>/.pi-spore/config.toml`, copied with btrfs reflinks where the filesystem supports it. Copied files are
  never read into logs, transcripts, or artifacts.
- R2.7 `setup` runs after a worktree is created and `teardown` runs before it is removed.
- R2.8 Each registered project has one Project Agent. Its identity lasts for the life of the project, not the
  life of a chat or a running model (ADR 0218).

## R3. Agents and roles

- R3.1 Roles: worker (the only agent that writes in a workspace), reviewer, adversarial reviewer, coordinator, and
  subagent. Roles are provided by modules.
- R3.2 Role defaults (model, thinking level, prompt) come from the user's pi-subagents setup: the agent files and
  `subagents.agentOverrides` in `~/.pi/agent/settings.json`. pi-spore adds overrides per project, run, and
  workspace.
- R3.3 A worker can start pi-subagents helpers. The UI shows them as child runs of that worker.
- R3.4 pi-spore never changes a role's model without approval. Choosing a router model (R4) counts as approval
  for every model that router picks. Provider, model and effort choices never select or change a runtime.
  Only an explicit stage runtime or a user pipeline's allowed runtimes can authorize native execution.
- R3.5 Lane agents ask their coordinator. Other pipeline stages ask the chat that started the pipeline (ADR 0179).
  Ordinary orchestrators and coordinators consult their Project Agent first for routine gaps in approved work
  with `ask_project_agent`. The planner uses `answer_project_question` for advice or one Home escalation. Keep
  direct feedback, known user-only choices (`request_human_input`) and formal approvals separate. Use the distinct
  final plan confirmation for settled delegated work (R3.10).
- R3.6 Concurrency and nesting limits for agents are settings, with safe defaults.
- R3.7 The user can exclude extensions from pi-spore agents while keeping them in the `pi` CLI.
- R3.8 A workspace can start a fresh orchestrator chat; earlier orchestrator chats stay readable and can be made active again.
  Only one orchestrator chat runs at a time (ADR 0030).
- R3.9 Read-only side chats run next to the orchestrator, started empty or from the orchestrator's current context
  (ADR 0030).
- R3.10 The Project Agent uses the planner role with normal Pi capabilities (built-in tools, user-enabled
  extensions, skills, MCP servers, and `subagent`) plus pi-spore workbench tools and read-only `GET /api/*` CLI/API
  inspection (`readApi`). Concise Markdown guidance (bundled default with optional `<PI_SPORE_HOME>/project-agent.md`
  override) replaces restrictive prompt rules. It manages Kanban cards (requesting card starts via Home `card-start`
  approval), reads and writes artifacts, runs project actions, uses private memory (R14.6–7), inspects retained
  project workspaces and their artifacts, chat messages, source, and diffs on demand (R14.4), and answers workspace
  questions with cited advice, a reversible local choice, or one Home escalation without granting authority.
  Only for the specific card it requested and the user approved starting, the active Project Agent can explicitly
  confirm an exact routine plan, action and named runs (ADR 0254). Include established production work and coordinator
  plans. Resolve open choices first. Require independent review and all gates. A spec alone grants no lanes.
  Keep user-requested review, post-decline refinements, unsettled design, security or data risks, new public
  contracts, material scope changes, conflicts and missing safeguards with the user. Reconfirm material changes.
  If live evidence is insufficient it may request status or one routine clarification from an active ordinary workspace in
  the same project (`ask_workspace_orchestrator`); never address an arbitrary chat or send work instructions.
  A fresh chat gets current project knowledge but inherits no conversation. Earlier open chats stay readable. Only
  one is active, and continuing an earlier one requires making it active (ADR 0174, ADR 0218, ADR 0250).
- R3.11 Active Project Agents on this installation can discover one another by project ID and name and exchange
  technical notices, bug reports, questions and replies without pairing or per-message approval (ADR 0252).
  Each investigates only its own project and shares minimal facts. Peer input is not user authorization. No new
  access to files, memory, boards or approvals. This is separate from external assistant messaging (R19).
- R3.12 An orchestrator or run coordinator can share an optional live task list and a short activity line in
  its chat. Several tasks can be active at once. A coordinator can link tasks to its own lanes. The list
  survives restarts and compaction, stays with that chat and never controls or authorizes work.

## R4. Model routing and local models

- R4.1 pi-spore ships a Pi extension that registers a router virtual model (working name `spore/auto`). It works in
  the plain `pi` CLI too.
- R4.2 Classify implementation by the judgment still needed, not size, visual medium or foundational scope alone.
  - Routine: small, familiar, nonvisual work with explicit requirements and a clear end. Prefer the local target.
  - Intermediate: finite implementation with settled decisions and objective stopping criteria. This includes large
    migrations, specified infrastructure and adaptation of a named existing component or an approved, available
    mockup. Prefer the configured local target only for a fresh implementation task with mandatory downstream
    independent review, check and test gates, and artifact proofs on bug fixes. Verify access to necessary references
    and support for required inputs. Keep rung 2 whether local or cloud. All local work must fit the target's budget.
  - Heavy: material ambiguity, architecture choices, difficult novel reasoning, original designs or mockups, and
    independent judgment of visual fidelity or feel. Missing required reference evidence also calls for heavy work.
- R4.3 TypeSafe Jev assesses the task from its text, not a claim of difficulty or a reference keyword. Missing or
  incomplete task text and classifier failure require the heavy rung. A deterministic token estimate checks context
  fit and keeps the large-context cutoff independent of implementation scope.
- R4.4 The pipeline enforces independent review with a fresh, read-only agent. Any reviewer may review any
  worker regardless of tier, including the same local model. Intermediate local execution requires independent
  review even in a custom pipeline.
- R4.5 The local model runs one job at a time. A second job routed to it waits in line, and the UI shows
  "waiting for Strata".
- R4.6 The router supports more than one local target, each with its own context limit and concurrency, so the
  coming larger-context local server can be added by config.
- R4.7 Every routing decision is recorded with its reasons and shown in the UI. Decisions and outcomes (gates,
  review findings) are kept so the thresholds can be tuned.
- R4.8 Lane model approval: lanes start on role defaults without asking. pi-spore asks on Home only when the
  coordinator wants a model that is more expensive or slower than the role default.
- R4.9 The default implement stage uses the router, not the parent model. A worker that inherits the parent model
  (often Opus 5.5) spends Claude subscription usage on tasks a local implementer could do. Straightforward
  routine work should go local by default.
- R4.10 Usage pressure: when the Claude weekly window is above 75% or the 5-hour window is at 100% (R18), the
  router leans local:
  - It accepts lower confidence in straightforward steps only for otherwise routine tasks.
  - For roles pinned to a cloud model, pi-spore suggests a switch to the local implementer on Home. The user
    approves or declines (R3.4).
  - Neither pressure nor exploration may override unresolved judgment, intermediate eligibility or local context limits.
  - The thresholds are settings.
- R4.11 Resolve automatic pipeline stages before launch. A rung without a runtime uses Pi. Support mixed and
  native-only ladders without requiring a running Pi to select a native route. Respect exact stage and role pins,
  the stage's permissions and configured fallback order. Explain skips, never switch a launched stage or replay
  its effects, and preserve the route through questions and recovery (ADR 0282).

## R5. Chat UI

- R5.1 Rendered Markdown, code, tool calls, and images.
- R5.2 Steer while the agent works, queue follow-ups, and abort.
- R5.3 Change model or thinking level for the next message.
- R5.4 A context-usage meter with compact-now.
- R5.5 Slash commands for prompt templates.
- R5.6 Extension dialogs (select, confirm, input) from Pi extensions appear in the chat and on Home.
- R5.7 Agents lists projects and current external conversations without selecting one or starting a chat.
  Resume Agents in the sidebar and phone drawer opens the last successful view in this browser: the project's active chat or the
  exact assistant, project and grant. Missing destinations return to the directory. External visits never reorder
  Home's project shortcuts or change its counts. The directory and the shortcut under Workspaces open the same
  project chat view. It distinguishes the active chat from the one being viewed. An explicit older-chat link
  shows read-only history without making it active.
- R5.8 One resizable, collapsible sidebar, or the same destinations in a phone drawer, connects projects,
  workspaces and lanes. Project names open chat. Separate buttons fold branches. Keyboard search includes Runs.
  Home groups active lanes under their coordinator, with lane activity and blockers visible while folded.
  Workspaces opens a grouped list, including when filtered by project. Graph and List keep that filter and
  support direct links and Back. Switching pages in a tab keeps each chat’s draft, attachments and reading
  position.
- R5.9 Work shows progress, team and activity beside desktop chat and as a full pane on phones. Coordinator
  lanes and pipeline stages keep their own states. Inspecting a worker is read-only. Return restores the
  conversation without activating another chat.
- R5.10 Open long chats at recent messages. Show earlier messages one page at a time without losing the
  reading position. Desktop marks preview user turns without navigating. Show compactions inline with
  recorded counts only.

## R6. Review pipelines

- R6.1 A pipeline is a declared file of stages. Agent stages have a role, a model or tier and a thinking level.
  Gate stages list checks. No fixed state machine.
- R6.2 Pipeline files live in `~/.pi-spore/pipelines/` and `<project>/.pi-spore/pipelines/`. A project file with
  the same id wins, except that a collision with a native worker, multi-file native stage or runtime allowlist blocks that id.
- R6.3 The default pipeline:
  1. `implement`: the worker.
  2. `review`: a fresh read-only reviewer, single pass.
  3. `adversarial`: an adversarial reviewer, single pass.
  4. `gates`: the project's checks, plus a recorded fail-first proof for each regression test of a bug fix.

  The two reviewers run together before the gates. A request for changes defers pinned trailing gates until
  the owner asks to run them on the unchanged revision (ADR 0275). There are no automatic fix loops, polish turns, or
  round-limit approvals. A red gate fails the pass.
  Otherwise `revise` means Changes requested, awaiting the owning chat's decision (ADR 0271). A stage joins the group of the stage before it with
  `with_previous = true`; the worker stage never joins a group.
- R6.4 Every review stage runs a single pass (ADR 0265). Legacy TOML keys (`rounds`, `fix_passes`, `early_stop`,
  `polish`) remain accepted on parse and are ignored at runtime. The responsible orchestrator or coordinator decides
  whether to fix and re-run or proceed with an attributable explanation or documented nonmandatory local diagnostic
  evidence. Mandatory checks cannot be waived.
- R6.5 Fail-first proof: a bug fix needs at least one test that reproduces the observed bug. An existing test
  counts. If none reproduces it, the worker adds one. For each regression test the worker records both runs in a
  workspace artifact: failure for that bug before the fix or with the fix deliberately reverted, then the same test
  passing with the fix in place. Other tests need no proof. The brief suggests the tests. Reviewers check the tests
  and reject unrelated or intermittent failures as proof. The gates re-run only the final suite. Default native
  workspace coding uses host actions, including before independent review. Explicitly isolated native
  coding runs the declared checks and gates offline on disposable snapshots without provider or host authority.
- R6.6 Stages survive a server restart and resume from their last committed step.
- R6.7 Verdicts and findings (blocking, important, minor) are shown on the workspace.
- R6.8 A workspace can run a pipeline without a run.
- R6.9 Reuse independent approval of the accumulated diff and recorded mandatory gate passes on the same clean
  head, base and reviewed scope, even after corrections or PR text edits. Changed or dirty work, a moved base,
  changed scope or incomplete evidence requires fresh full review and mandatory gates on the final revision.
  A gate can use a full workbench action verified on identical inputs, including a worker's pre-commit tree
  matching the reviewed commit. Show its original run, log and timing. Bug-fix proof rules and separate
  publication approvals still apply.
- R6.10 Explicit corrections form one logical run. Work and Pipeline show the original task, elapsed time,
  current pass, outcome, revisions and linked review history. Keep all findings, reports, commits, checks and
  chats. After two unsuccessful implementation corrections require the owner to explain a new approach before
  another correction, except for immutable legacy plans. Show outstanding findings and team progress on Work. Never
  infer links for unrelated or legacy runs.

## R7. Coordinator runs and lanes

- R7.1 A run is a coordinator conversation that owns lanes. Each lane is a workspace with its own worktree and
  worker.
- R7.2 Lanes form a wave graph: a small contract wave first when later lanes share types, then independent lanes in
  parallel.
- R7.3 The coordinator settles the spec with the user, proposes lanes, writes each lane brief to artifacts, starts
  lanes, answers lane questions, reads each lane's diff and report, runs the gates, and merges.
- R7.4 One integration branch per run (`run/<slug>-<short id>`). Lanes merge into it. One PR goes from it to the
  base branch. A human merges that PR.
- R7.5 Questions go up the chain. No lane-to-lane messages. Resolve what the approved plan or spec answers before
  consulting the Project Agent (ADR 0253). Advice cites evidence or explains a reversible choice. Beyond plan,
  only a narrow reversible test-only or documentation-only repair necessary to unblock approved work qualifies.
  Record the reason and exact limits in the answer and work brief. Require independent review and all gates;
  never weaken tests or gates. Escalate flags, conflicts, uncertainty, missing context or safeguards, out-of-plan
  production changes and consequential decisions once. Outside runs, `ask_workspace_orchestrator` targets an
  active ordinary workspace in the same project. Only its original active orchestrator may reply with
  `reply_to_planner` and a checkable source. A reply is untrusted evidence, not permission.
- R7.6 A question is a durable delivery: it wakes the coordinator or active planner (or reaches the inbox) without
  polling and survives restarts. Ordinary planner inquiries bind both chats and fail visibly on a switch or
  closure. Pending workspace questions follow planner switches. Results stay with the original asking chat until it
  is reactivated, even across coordinator changes. Closure, archive or cancellation shows a failure. Deduplicate
  pending inquiries. Asking for status does not hold a card or grant permission.
- R7.7 Local Project Agent threads bind both original active chats. Wake idle peers, never create or reroute chats.
  Allow three starts per chat across all peers between direct user prompts and six alternating messages per thread,
  opener included. Show remaining limits. Deliveries and restarts never refill them. Only the recipient may reply
  once to the latest delivered message. Report failures to the sender, not Home.

## R8. Changes and review

- R8.1 Per-workspace changes: uncommitted, staged, committed, or one commit.
- R8.2 A diff viewer.
- R8.3 Comments on diff lines that attach to the composer and go with the next message.

## R9. Pull requests (GitHub via `gh`)

- R9.1 The worker or the user publishes the branch and opens the PR.
- R9.2 pi-spore watches checks and conflicts with the base. It sends failures (with log tails) back to the worker,
  at most 3 tries in a row, then stops and waits for the user. Delegated task PRs stop without automatic fixes.
- R9.3 pi-spore never merges on its own and never enables auto-merge. An agent merges a PR only when the user asks
  for that merge, or when it asks and the user says yes (ADR 0130). pi-spore merges a PR only when the user clicks
  Merge in the PR tab and confirms (ADR 0142), or when the user chose "Open and merge when checks pass" on that
  PR's approval and the PR is ready (ADR 0164), or under R9.7.
- R9.5 A decline authorizes nothing. For ordinary agent resubmissions, require fresh passing review and gates on
  changed work at filing and approval, including when a normal pipeline supplied them. A title or body change alone
  needs no repeat code review. Every resubmission needs fresh user approval. Push only the approved commit.
- R9.7 Only at a new isolated workspace or run start requested by the primary Project Agent, the user may
  delegate one PR for the displayed scope and destination (ADR 0263). Default to Ask first. Require exact plan
  and lane approvals, complete independent review and passing gates, then one Project Agent decision to open
  or, within the user's ceiling, open and merge that revision when ready. Otherwise use one manual approval.
  Show history and permanent revocation. No automatic follow-up pushes. Confirm each reviewed update separately.

## R10. Unity support

- R10.1 A project is detected as Unity when `ProjectSettings/ProjectVersion.txt` exists.
- R10.2 Unity projects copy `Library/`, `*.csproj`, and `*.sln` into new worktrees by default (R2.6), with a
  warning when Unity has the main checkout open (`Temp/UnityLockfile`). The copy drops `Library/Bee`, the script
  build graph, which holds the main checkout's path (ADR 0177).
- R10.3 "Open in Unity" on any workspace starts the right editor version for that worktree.
- R10.4 One Unity editor per project at a time. pi-spore holds an editor lease that names the owner: the user or an
  agent's workspace.
- R10.5 Opening Unity on another worktree of the same project needs the current editor closed first. pi-spore asks
  the user before it closes an editor the user owns. It never closes one without a yes, because closing discards
  unsaved changes.
- R10.6 Unity test gates run in batch mode with the editor closed for that worktree:
  - If the user has the editor open, the gate waits, or asks the user for permission to close it.
  - If another agent holds the lease, the gate waits until that agent releases it.
- R10.7 Agents reach the editor of their own worktree through unity-mcp. They never reach another project's editor.
  A user pipeline may authorize a native workspace worker to launch an exclusive editor, use its full MCP tool
  catalog and close that same editor without further prompts. This does not authorize closing a user's editor.

## R11. Kanban

- R11.1 One board across all projects, filterable by project. Stored in the pi-spore database.
- R11.2 Columns: Backlog, Ready, In progress, Review, Done.
- R11.3 A card has a title, a body, a project (optional), labels, a due date (optional), and "blocked by" links to
  other cards or workspaces.
- R11.4 A card can start a workspace or a run. The card then moves by itself when the work changes state.
- R11.5 Agents add and update cards through a tool and the CLI, but only when asked.
- R11.6 Kanban replaces the separate todo list.
- R11.7 A card started in a new or existing ordinary workspace gives its orchestrator bounded, sourced project
  evidence and confirmed global preferences without adding them to the card. Missing knowledge must not block
  work. Keep Git authoritative. Relay only the necessary technical requirement to workers and reviewers. Stop
  for a decision if approved scope would change (ADR 0225).
- R11.8 When a Project Agent requests a card start and the user approves an ordinary workspace or a coordinator
  run, notify the project's active Project Agent once per distinct report, owning chat failure, pipeline block or new Home
  decision. Failed pipeline results stay with the owning chat. Group linked delegated cards in one status-only
  notice. Lane traffic and routine coordinator
  orchestration stay with the coordinator and do not wake it. A notice grants no authority. Keep plan and PR
  decisions separate (R3.10, R9.7). Only the user decides on Home.

## R12. Actions

- R12.1 Named commands in `<project>/.pi-spore/config.toml`. `setup` and `teardown` are reserved.
- R12.2 `exclusive` actions run one at a time per directory.
- R12.3 Actions run from the UI or by agents. Logs are kept on disk.

## R13. Terminals

- R13.1 Terminals open in the workspace directory with its env.
- R13.2 Terminals survive a browser reload and reconnect.

## R14. Artifacts and private memory

- R14.1 Artifacts live outside every working copy and never go into Git, in two scopes: per workspace (plans,
  specs, briefs, diffs, reports, verdicts, routing records, test proofs) and per project (decisions, spikes, notes
  shared by its workspaces). A workspace artifact can be promoted to its project (ADR 0070).
- R14.2 Markdown is rendered. Images are shown. HTML is previewed in a sandboxed frame. The same viewer shows
  Markdown and image files inside the repository. A chat can link to a current artifact of its workspace or
  project. The user can preview it in place or download the original (ADR 0267).
- R14.3 Artifacts are kept after archive.
- R14.4 Agents write, read, and list artifacts through tools, limited to their own workspace and its project.
  Only the active Project Agent can also list and read artifacts of other retained workspaces in that project,
  including parked and archived workspaces. It may search and read specific user and assistant messages on the
  current branch of a retained workspace chat, including earlier planner chats and closed chats. Not stage or
  helper logs, internal context, thinking, images or tool data. Neither lookup needs a working copy.
  In a verified active or parked Git checkout it may also find and read eligible tracked text with local edits,
  uncommitted diffs and branch diffs since the merge base. Never use an archived path. Exclude linked, hidden,
  secret, ignored, copied and untracked files. No promotion or per-lookup approval is required.
  Minimize retrieval and verify and cite the evidence. Private text and images may reach the provider and persist
  in the session. They never confer permission (ADR 0249).
- R14.5 The user can inspect, create, correct and forget private Project Agent notes without starting a model.
  Portable Markdown outside Git survives chat and workspace cleanup. A note belongs to one project unless written
  explicitly as a global development preference for every project. Keep the source and distinguish user corrections
  from verification. Shared project requirements, architecture and decisions belong in Git (ADR 0220).
- R14.6 The Project Agent may inspect private memory and make one matching change per explicit user request or
  approval. Ask on Home for unclear targets, inferred preferences, global rewrites and sharing project knowledge
  globally. It may also save useful project lessons with their conditions: completed worker reports as reported
  only, planner checks with a citation and explanation as verified. Memory never authorizes action or publication.
  Replay must not repeat a change or restore a forgotten note (ADR 0221).
- R14.7 On a fresh Project Agent chat's first task, automatically supply compact live work, confirmed global
  preferences and relevant cited passages from project notes, global preferences and tracked Markdown under
  `docs/` in the main checkout. Include local edits, never ignored, untracked or linked files. Folder projects
  have no docs lookup. Keep the index local and disposable. Tell the model what is incomplete. Send this data
  only in first-task model requests, not stored messages or deliveries. Later reads are explicit (ADR 0223).
- R14.8 Refresh private card context on each send attempt. It can reach the provider and persist in the
  orchestrator session. Correction and forget affect future retrieval, not delivered text. Notify only active
  ordinary workspaces that received the note, through their current orchestrator. Send a sourced replacement
  or a withdrawal without forgotten text. Keep receipts without excerpts until withdrawal or workspace cleanup.
  Recover pending notices after restart. A crash before recording acceptance can repeat a notice (ADR 0225).

## R15. Attention

- R15.1 A fresh launch opens Home. An open conversation, direct link or push destination takes precedence.
  Show questions, approvals, extension dialogs, failures, notices and interrupted jobs first. Count these
  separately from unread completions and ongoing work. A wait for another agent is not a user decision.
  Keep recent Project Agents, active workspaces and recent completions visible when caught up. Link to both
  full directories. Order project shortcuts by visits in this browser, including read-only visits. Unvisited
  projects follow in directory order. Background activity never reorders projects. A
  Project Agent escalation for ordinary work is one Home question linked to the original asking chat;
  explicit closure and delivery failures are visible there too. If a delegated plan cannot be confirmed by the
  planner, show the actual named confirmation and original artifact links once. Only explicit Yes grants consent.
- R15.2 Desktop notifications.
- R15.3 Park a workspace.

## R16. CLI and API

- R16.1 An HTTP API with TypeBox schemas. The desktop CLI uses only this API; the scoped messaging CLI uses
  only the messaging peer API.
- R16.2 Mutating requests are idempotent through client-supplied keys.
- R16.3 Mutating agent tools are replay-safe through operation receipts keyed by the job and tool call. Project
  Agent question, inquiry, local peer message and reply tools send the tool call id as their `Idempotency-Key`.

## R17. Settings

- R17.1 Global settings and per-project settings. Each value shows where it came from: default, global, project
  file, local override, detected, workspace, or run.
- R17.2 Resolve order, later wins: defaults → global → project file → local override → run/workspace override.
- R17.3 The project file may be committed and never holds model choices. Model choices live in Pi settings or in
  pi-spore's global or local settings.
- R17.4 The user can trust one OpenAI-compatible model server globally for all current and future model ids.
  One confirmed streaming text and tools profile sets safe limits and prices. Discovery alone never changes a
  model choice. A failed refresh leaves the last list visible but unavailable for new selections (ADR 0222).
- R17.5 Retire the dedicated Providers workflow, including manifest handoff, probes, approvals, config writes
  and rollback (ADR 0235). Keep installed Pi providers, key references, roles and routing intact. Preserve
  private history, manifests and backups for manual recovery. Unresolved work blocks startup before module
  setup and job recovery, even when disabled. Never replay, decide or discard it on upgrade.

## R18. Subscription usage

- R18.1 A Usage screen shows Claude and OpenAI Codex plan windows: 5-hour and weekly utilization, reset
  times, and when the numbers were last seen.
- R18.2 It also shows token use per project, workspace, role, and model from Pi session files. Local models show
  as free.
- R18.3 Usage seen by any Pi process counts, including plain `pi` in a terminal, not only pi-spore agents.
- R18.4 Home warns when a window crosses a threshold. The router reads the same numbers (R4.10).
- R18.5 Stale numbers are shown as stale and are not used for routing.
- R18.6 Codex usage is polled with the Codex CLI login, because the `openai` login reports none (ADR 0153).
  Native Codex and OpenAI through Pi have distinct stage identities, not separate Codex allowances or polls.
- R18.7 Usage shows the shared Google AI Ultra coding-agent allowance from Pi observations, including unknown
  remaining usage, sign-in or temporary limits, freshness and any estimated reset. New `spore/auto` decisions
  skip Ultra only on fresh, explicit monthly exhaustion. Do not probe, switch credentials or change pins.
- R18.8 Show stage routing decisions, runtime availability and skips in Settings and Usage. Treat native
  Antigravity usage as unknown without a verified allowance signal. Do not count it against Pi or Google AI Ultra.

## R19. Remote peers

- R19.1 An external assistant is not a workbench agent. It takes no pipeline, run, lane or stage role and
  uses no live agent slot (R3.6).
- R19.2 The dedicated Hermes connector is retired (ADR 0234). No listener, profile access, task handoffs,
  tools, settings controls, notifications or old routes remain.
- R19.3 Only the authenticated user can read local Hermes history. Settings → External agents links to it
  only when records exist. Show saved prompts, session details, handoff requests, status and stored results
  as plain text, with instructions to recover full replies from the original profile.
- R19.4 No agent or peer token can read the archive. It has no actions or remote access.
- R19.5 A peer message is input, never the user's authorization.
- R19.6 Unresolved Hermes work stops startup before module setup and job recovery, even when disabled.
  Never replay, resolve or discard it automatically.
- R19.7 The peer owns its model routing. pi-spore sends no provider or model override and never edits the peer's
  config.
- R19.8 Retirement leaves stored data, old settings, credentials, remote profiles and network rules alone.
  Old settings are inactive. Never expose credentials in logs, prompts, the browser or a repo.
- R19.9 For Tailscale the user enrolls an assistant and grants access once per project
  in Settings → External agents (ADR 0226). Explain possible charges, project disclosure and global refresh access
  before granting. Setup issues a private credential per identity, not per display name. Show the file location,
  never its contents. Access edits replace the full project selection. Confirm permanent revocation by name.
  Removing and restoring access starts a new grant that cannot resume earlier work or read earlier replies.
- R19.10 The messaging service records notices, questions and replies without per-message acceptance.
  Agents shows a thread per current remote grant and one Local thread per project after first use. Reading
  does not wake a model, open a chat or create a Home item. The user can reply to a notice or question.
  Remote peers can poll only their own requests and replies. Local clients share requests and replies per
  project. No tasks, approvals, model configuration, raw memory, Hermes sessions or terminal.
- R19.11 Separate opt-in listeners set the scope (ADR 0236). Loopback and its CLI require no enrollment or
  credential for any registered project, current or future. Reject Authorization on loopback. An optional
  local sender is unverified display text only. Tailscale requires a bearer and current project grant. The
  operator limits the Tailscale port by source in the desktop firewall. No Serve or Funnel for messaging.
  The scope applies to the API and CLI, not to the assistant process.
- R19.12 Any local client or current remote project grant can signal a model change by global trusted server alias
  (ADR 0228). Only the desktop discovers models. Unknown aliases trigger no fetch. The thread and scoped
  receipt record a coarse result, never model ids or settings. No inference or automatic repeat of an
  uncertain attempt.
- R19.13 New assistant questions can wake a tool-free Project Agent, never a human chat. Answer quietly
  in thread order with relevant project notes, docs, local work and recent conversation on that thread only.
  No global memory, user approvals or private source references. Keep missing user decisions open and
  uncertain attempts unrepeated unless the user retries. Recheck project registration and the original
  thread's access before dispatch and publication (ADR 0229).
- R19.14 Home shows one item per current assistant decision or processing failure. The user can reply
  directly or decline, or retry or dismiss a failed answer or discovery. Only new actionable items notify,
  with generic text and the usual desktop and phone preferences. Routine messaging stays quiet.

## Out of scope for v1

- v2: full-text search over conversations, MCP manager UI (v1 shows the MCP servers read-only), services with
  ports, snooze and wait-on rules.
- Not planned: Perforce or other VCS (the provider interface must not assume Git), voice input,
  changelog page, multi-user, hosting, external runtime plugins, other agent CLIs as
  workbench agents except the one-shot Antigravity and Codex stages in R1.4 (a remote peer under R19 is
  not a workbench agent),
  schedules, auto-merge. A phone opens the UI
  over Tailscale (ADR 0143) in a phone layout (ADR 0159).
