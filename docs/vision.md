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
- R1.4 Every workbench agent is a Pi agent that loads the same auth, models, settings, skills, extensions, prompt
  templates, AGENTS.md files, and MCP config as the `pi` CLI. Extensions that work in `pi` today (Strata
  auto-start, claude-bridge, pi-subagents, pi-mcp-adapter) work unchanged in pi-spore. Extensions the user excludes
  for agents (R3.7; by default pi-lens) do not load in agents. A remote peer (R19) is not a workbench agent.
- R1.5 Features beyond a small core are modules in this repo with a typed contract (see architecture).
- R1.6 State survives a server restart: workspaces, runs, pipeline stages, questions, approvals, cards, and
  transcripts. Work that was cut off resumes or is clearly marked as interrupted. Nothing is silently lost.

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
  for every model that router picks.
- R3.5 Agents have a `request_human_input` tool. Agents in a run ask their coordinator instead (R7). Pipeline stage
  agents outside a run ask the chat that started their pipeline (ADR 0179). An ordinary orchestrator outside a run
  may ask its Project Agent with `ask_project_agent`; the planner replies with `answer_project_question` or escalates
  once to Home. The exchange is durable advice, not permission, and direct user questions and approvals stay separate.
- R3.6 Concurrency and nesting limits for agents are settings, with safe defaults.
- R3.7 The user can exclude extensions from pi-spore agents while keeping them in the `pi` CLI.
- R3.8 A workspace can start a fresh orchestrator chat; earlier orchestrator chats stay readable and can be made active again.
  Only one orchestrator chat runs at a time (ADR 0030).
- R3.9 Read-only side chats run next to the orchestrator, started empty or from the orchestrator's current context
  (ADR 0030).
- R3.10 The Project Agent uses the planner role. It can read the project, plan with cards and use private memory
  (R14.6–7), not change project files or start work. It may answer workspace questions with cited advice, a reversible
  local choice, or one Home escalation; those answers grant no authority. On an explicit proposal request it can
  save an immutable, inert supervision version and re-read versions in chat; saving or reviewing one is not consent
  or authority. The active planner may find retained workspaces and inspect their artifacts, relevant
  chat messages and available source and diffs on demand (R14.4).
  On an explicit request to delegate, the active planner may request user approval on Home.
  If live evidence is insufficient it may request status or one routine clarification on an exact supervised
  assignment or in an active ordinary workspace outside supervision. Never address an arbitrary chat or send
  work instructions. Delivery may spend model tokens.
  A fresh chat gets current project knowledge but inherits no conversation. Earlier open chats stay readable. Only
  one is active, and continuing an earlier one requires making it active (ADR 0174, ADR 0218).

## R4. Model routing and local models

- R4.1 pi-spore ships a Pi extension that registers a router virtual model (working name `spore/auto`). It works in
  the plain `pi` CLI too.
- R4.2 The router sends a task to a local model (Strata today) only when the task is bounded: the kind of task the
  implementer subagent, Haiku, or Luna would get. All of these must hold:
  - the requirements are explicit and well defined;
  - the code change is straightforward;
  - the task is not visual (no scenes, prefabs, UI layout, shaders, art, or anything judged by looking at it);
  - the brief plus the files it names fit well inside the local model's context (Strata: 128k).
- R4.3 The TypeSafe Jev classifier answers R4.2's judgment questions. A deterministic token estimate checks the
  context fit. Anything uncertain goes to the cloud model.
- R4.4 Work done by a local model is always reviewed by a stronger model before it can pass the pipeline. This is
  enforced by the pipeline, not left to the prompt.
- R4.5 The local model runs one job at a time. A second job routed to it waits in line, and the UI shows
  "waiting for Strata".
- R4.6 The router supports more than one local target, each with its own context limit and concurrency, so the
  coming larger-context local server can be added by config.
- R4.7 Every routing decision is recorded with its reasons and shown in the UI. Decisions and outcomes (gates,
  review findings) are kept so the thresholds can be tuned.
- R4.8 Lane model approval: lanes start on role defaults without asking. pi-spore asks on Home only when the
  coordinator wants a model that is more expensive or slower than the role default.
- R4.9 The default implement stage uses the router, not the parent model. A worker that inherits the parent model
  (often Opus 5.5) spends Claude subscription usage on tasks a local implementer could do. Bounded work should go local by default.
- R4.10 Usage pressure: when the Claude weekly window is above 75% or the 5-hour window is at 100% (R18), the
  router leans local:
  - It accepts bounded tasks at a lower Jev confidence.
  - For roles pinned to a cloud model, pi-spore suggests a switch to the local implementer on Home. The user
    approves or declines (R3.4).
  - Visual tasks and tasks that do not fit the local context still never go local.
  - The thresholds are settings.

## R5. Chat UI

- R5.1 Rendered Markdown, code, tool calls, and images.
- R5.2 Steer while the agent works, queue follow-ups, and abort.
- R5.3 Change model or thinking level for the next message.
- R5.4 A context-usage meter with compact-now.
- R5.5 Slash commands for prompt templates.
- R5.6 Extension dialogs (select, confirm, input) from Pi extensions appear in the chat and on Home.
- R5.7 Agents lists projects and current external conversations without selecting one or starting a chat.
  The rail and phone header resume the last successful view in this browser: the project's active chat or the
  exact assistant, project and grant. Missing destinations return to the directory. External visits never reorder
  Home's project shortcuts or change its counts. The directory and the shortcut under Workspaces open the same
  project chat view. It distinguishes the active chat from the one being viewed. An explicit older-chat link
  shows read-only history without making it active.

## R6. Review pipelines

- R6.1 A pipeline is a declared file of stages. Each stage has a role, a model or tier, a thinking level, a round
  limit, and gates. No fixed state machine.
- R6.2 Pipeline files live in `~/.pi-spore/pipelines/` and `<project>/.pi-spore/pipelines/`. A project file with
  the same id wins.
- R6.3 The default pipeline:
  1. `implement`: the worker.
  2. `review`: a fresh read-only reviewer each round, at most 2 rounds. A REVISE on round 2 gets one last fix pass,
     with no review after it.
  3. `adversarial`: an adversarial reviewer, 1 round, one fix pass on REVISE.
  4. `gates`: the project's checks, plus a recorded fail-first proof for each regression test of a bug fix.

  Stages 2 to 4 run together as one parallel group (ADR 0178). Each round runs its reviewers and the gates at the
  same time. One fix gets the findings of every reviewer and every red gate. After each fix, the gates run again.
  A stage joins the group of the stage before it with `with_previous = true`; the worker stage never joins a group.
- R6.4 Round limits are hard: no stage runs more review rounds than it declares. A stage may declare one last fix
  pass after its last round. A Jev check after each review round may stop early when the remaining findings are
  minor. It can never add rounds. A stage with no last fix pass asks the user at its limit: fix once, go on, or
  stop.
- R6.5 Fail-first proof: a bug fix needs at least one test that reproduces the observed bug. An existing test
  counts. If none reproduces it, the worker adds one. For each regression test the worker records both runs in a
  workspace artifact: failure for that bug before the fix or with the fix deliberately reverted, then the same test
  passing with the fix in place. Other tests need no proof. The brief suggests the tests. Reviewers check the tests
  and reject unrelated or intermittent failures as proof. The gates re-run only the final suite.
- R6.6 Stages survive a server restart and resume from their last committed step.
- R6.7 Verdicts and findings (blocking, important, minor) are shown on the workspace.
- R6.8 A workspace can run a pipeline without a run.
- R6.9 After a declined workspace PR, the requesting ordinary orchestrator can refine the work directly or by
  pipeline under one named agreement. It can request the selected pipeline's independent review and gates on the
  accumulated changes without a worker. Findings return to the chat. Bug-fix proof rules still apply.

## R7. Coordinator runs and lanes

- R7.1 A run is a coordinator conversation that owns lanes. Each lane is a workspace with its own worktree and
  worker.
- R7.2 Lanes form a wave graph: a small contract wave first when later lanes share types, then independent lanes in
  parallel.
- R7.3 The coordinator settles the spec with the user, proposes lanes, writes each lane brief to artifacts, starts
  lanes, answers lane questions, reads each lane's diff and report, runs the gates, and merges.
- R7.4 One integration branch per run (`run/<slug>-<short id>`). Lanes merge into it. One PR goes from it to the
  base branch. A human merges that PR.
- R7.5 Questions go up the chain. A lane asks its coordinator. The coordinator answers from the spec or escalates
  to the user's inbox. No lane-to-lane messages. An ordinary orchestrator outside a run may ask its Project Agent;
  the planner answers from evidence or a reversible local choice, or escalates to the user's inbox. Other outside-run
  agents ask the user. Only the current orchestrator of a verified assignment can reply to the planner's
  `ask_assigned_orchestrator` inquiry with `reply_to_planner` and the request ID. Outside supervision and
  runs, `ask_workspace_orchestrator` targets a workspace in the same project. Only its original active
  orchestrator may reply, with a checkable source. A reply is untrusted evidence, not permission.
- R7.6 A question is a durable delivery: it wakes the coordinator or active planner (or reaches the inbox) without
  polling and survives restarts. Ordinary planner inquiries bind both chats and fail visibly on a switch or
  closure. Pending workspace questions follow planner switches. Results stay with the
  original asking chat until it is reactivated; explicit closure shows a failure. Only supervised exchanges
  follow a verified replacement on the same work. Deduplicate pending inquiries. Asking for status does not
  hold a card or grant permission.

## R8. Changes and review

- R8.1 Per-workspace changes: uncommitted, staged, committed, or one commit.
- R8.2 A diff viewer.
- R8.3 Comments on diff lines that attach to the composer and go with the next message.

## R9. Pull requests (GitHub via `gh`)

- R9.1 The worker or the user publishes the branch and opens the PR.
- R9.2 pi-spore watches checks and conflicts with the base. It sends failures (with log tails) back to the worker,
  at most 3 tries in a row, then stops and waits for the user.
- R9.3 pi-spore never merges on its own and never enables auto-merge. An agent merges a PR only when the user asks
  for that merge, or when it asks and the user says yes (ADR 0130). pi-spore merges a PR only when the user clicks
  Merge in the PR tab and confirms (ADR 0142), or when the user chose "Open and merge when checks pass" on that
  PR's approval and the PR is ready (ADR 0164), or under explicit supervision consent (R9.6).
- R9.4 Verify a merge with fresh GitHub evidence for the workspace's exact repository, PR, branch and intended
  base. Identify the resulting commit even after archive. Missing or conflicting evidence is not proof.
- R9.5 A decline authorizes nothing. For ordinary agent resubmissions, require fresh passing review and gates on
  changed work at filing and approval, including when a normal pipeline supplied them. A title or body change alone
  needs no repeat code review. Every resubmission needs fresh user approval. Push only the approved commit.
- R9.6 Offer “Open and merge eligible PRs” unchecked on Home for one new PR per selected code card
  through pi-spore, for the exact version, project, repository, base and assigned branch. No existing, unrelated,
  reopened or replacement PRs. Pause stops new operations, Resume requires fresh checks and End permanently
  revokes authority. Submitted effects cannot be recalled. Require a verified GitHub destination, inspection
  and every configured pipeline step passing on the full final revision. Show this rule on Home. New offers
  require no particular reviewer or gate. Earlier offers and grants still require independent review and
  passing gates. Only automate routine CI or bot fixes within the watch limit. Hold
  requested changes, unresolved human threads, conflicting or incomplete evidence and uncertain sends. Wait
  for pending checks or reviews. Only pi-spore may merge under delegation, after fresh verification and with
  an exact head match. Without delegation, require separate PR approval (ADRs 0246–0248).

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
- R11.8 The planner may save and review supervision proposals for exact card selections. Neither operation
  edits the board, files an approval, or starts work. Request approval separately for one exact reviewed
  version, never a label or the latest version by default. Stop and wait for the user's decision.
- R11.9 A code dependency needs both a verified merge and the resulting commit in the dependent checkout's
  history. Done is not proof. Outside blockers need their own evidence, not the dependent's target. These
  checks grant no authority.
- R11.10 Only the dispatched orchestrator with live coverage can submit a supervised non-code result:
  one workspace text artifact for Home review, not a PR. Return feedback to that chat for revision.
  A non-code dependency needs the user's Home acceptance of the current submission for that exact member.
  A returned, missing, replaced or superseded result does not count. Acceptance never substitutes for a
  code merge or grants permission to start work.
- R11.11 Only separate user authorization for an exact version and member can cover its isolated start and
  routine plan. Recheck scope, target, model, dependencies, decisions and capacity before delivering work.
  Retry only proven setup. A restart must not create another workspace or enqueue a second brief. One user
  decision can cover the fixed selection and its in-scope pipelines. Require explicit bases even for non-code
  work. Reject incomplete, changed or superseded terms. Only the active limit and the separate PR choice
  may change on approval.
  On Home, show the exact project, revision, ordered work, checks, results and unresolved terms. Require
  revision for incomplete plans or open choices, not ordinary prerequisite waits (ADR 0245).
- R11.12 Only the dispatched orchestrator can rely on live coverage instead of confirming its detailed plan
  again. Admit delegated runs and cuts only within that member's approved pipelines and model. Escalate
  ambiguity, material changes and consequential decisions. Plan coverage never grants publication or merge.
  It shows the assigned chat any separate PR delegation (R9.6).
- R11.13 Limit active cards per authorized plan (two by default, adjustable at approval). A wait can free
  capacity without losing the start receipt. Eligible returns take priority in queue order. Only the user
  can pause, resume or permanently end a plan. Preserve waiting returns across Pause, revalidate before
  proceeding and never revive ended authority. Do not cancel running local work (ADR 0238). Gate chat
  deliveries and waiting pipeline continuations at execution. After End, only the user can release pending
  work for a workspace under ordinary approvals. This does not release later messages.
- R11.14 Schedule eligible cards on startup and on changes without a planner chat. Keep independent work
  moving. A decision with one known owner holds that card and its dependents. Shared or unknown impact holds
  the plan. Running pipelines and sends keep capacity. Idle alone is not a wait. Fill vacancies after eligible
  returns in agreed card order. Provide Current work with live counts, member states, reasons, related IDs
  and next eligible order. Verify results again; neither a column nor a start receipt proves completion.
  Show controls inline in the Project Agent chat. Explain the effects before action and confirm End.
  Show PR permission, targets, links, heads, last observed checks and holds. Keep verified results and
  unresolved work visible after End.
- R11.15 Surface a supervised exception once on Home with a recommendation, even before dispatch or if
  consultation fails. Keep the affected work and dependents held across restarts and chat changes until
  the user answers and the underlying problem clears. Recheck admission without a separate release.
  For a conversation-only conflict, the assigned orchestrator may explain how the Home answer resolves
  it within the approved plan. Require an isolated turn without tools, a reason, a checkable source and
  fresh scheduler checks. Neither the answer nor the report grants permission to work.
  Ordinary waits and status requests alone need no escalation.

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
  Markdown and image files inside the repository.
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

- R15.1 A Home page shows what needs the user across projects: waiting for input, questions, approvals, extension
  dialogs, failures, and running work. Home links to every Project Agent in this browser's visit order, including
  read-only visits. Unvisited projects follow in directory order. Each project shows its agent's status separately
  from the count of running workspaces, which expand in place. Background activity never reorders projects. A
  Project Agent escalation for ordinary work is one Home question linked to the original asking chat;
  explicit closure and delivery failures are visible there too. A supervised decision follows the assignment
  across chat changes. Show the decision first, what it holds, what can continue, what happened and what was
  tried. Recommend a choice without selecting it. Record the answer once. It grants no work or publication
  authority. Plan consent is a separate user approval, not an answer to a question. PR rechecks cannot
  authorize changed facts or retry an uncertain submission.
- R15.2 Desktop notifications.
- R15.3 Park a workspace.

## R16. CLI and API

- R16.1 An HTTP API with TypeBox schemas. The desktop CLI uses only this API; the scoped messaging CLI uses
  only the messaging peer API.
- R16.2 Mutating requests are idempotent through client-supplied keys.
- R16.3 Mutating agent tools are replay-safe through operation receipts keyed by the job and tool call. Project
  Agent question, inquiry and reply tools, `propose_supervision`, `request_supervision_approval` and
  `submit_non_code_result` send the tool call id as their `Idempotency-Key`; `review_supervision` and
  `plan_coverage` are reads. `review_pr_feedback`, `open_supervised_pr` and `update_supervised_pr` send
  the tool call id too. Bind publication receipts to the exact assignment, operation and reviewed revision.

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

- R18.1 A Usage screen shows each subscription plan (Claude, OpenAI Codex): 5-hour and weekly utilization, reset
  times, and when the numbers were last seen.
- R18.2 It also shows token use per project, workspace, role, and model from Pi session files. Local models show
  as free.
- R18.3 Usage seen by any Pi process counts, including plain `pi` in a terminal, not only pi-spore agents.
- R18.4 Home warns when a window crosses a threshold. The router reads the same numbers (R4.10).
- R18.5 Stale numbers are shown as stale and are not used for routing.
- R18.6 Codex usage is polled with the Codex CLI login, because the `openai` login reports none (ADR 0153).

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
  workbench agents (a remote peer under R19 is not a workbench agent), schedules, auto-merge. A phone opens the UI
  over Tailscale (ADR 0143) in a phone layout (ADR 0159).
