# 0250. Full-capability Project Agents and supervision removal

- Status: Accepted; amended by [0253](0253-project-agent-first.md) for the coordinator ask tool and
  [0254](0254-delegated-plan-confirmation.md) for delegated plan consent; amended by
  [0261](0261-task-pr-authority.md) (staged)
- Date: 2026-12-24
- Requirements: R1.4, R2.8, R3.5, R3.10, R7.5, R7.6, R9.3, R9.5, R11, R14, R15.1, R16.3, R19.13
- Supersedes: [0232](0232-planner-supervision-drafts.md),
  [0233](0233-non-code-result-evidence.md),
  [0237](0237-supervised-card-start.md),
  [0238](0238-supervision-claims-and-leases.md),
  [0239](0239-assigned-inquiries.md),
  [0240](0240-resolution-reports.md),
  [0245](0245-supervision-plan-consent.md),
  [0246](0246-supervised-publication.md),
  [0247](0247-eligible-pr-consent.md),
  [0248](0248-configured-publication.md)
- Amends: [0008](0008-questions-up-the-chain.md),
  [0031](0031-agent-rules-from-spore-bridge.md),
  [0100](0100-agent-cards-and-approvals.md),
  [0142](0142-merge-button.md),
  [0162](0162-orchestrator-starts-pipeline-runs.md),
  [0163](0163-card-work-ends-with-a-pr-by-approval.md),
  [0164](0164-merge-when-checks-pass.md),
  [0174](0174-project-planner-chat.md),
  [0194](0194-read-only-helpers-for-planner-and-coordinator.md),
  [0218](0218-project-agent.md),
  [0219](0219-project-status.md),
  [0227](0227-confirm-the-named-action.md),
  [0230](0230-project-agent-questions.md),
  [0231](0231-workspace-feedback-and-public-escalations.md),
  [0243](0243-approved-gate-recheck.md),
  [0244](0244-declined-workspace-pr.md),
  [0249](0249-workspace-evidence.md)

## Context

Project Agents were originally locked down as read-only planner chats (`PLANNER_CHAT_TOOLS` allowlist,
`--exclude-tools mcp__*`, a read-only bridge token, no `subagent` or `bash`, and a long restrictive prompt).
Compensating for those limits drove a layered supervision system (`modules/supervision`,
`modules/supervision-dispatch`, `modules/supervision-evidence`) with immutable drafts, grants, dispatch claims,
active leases, return queues, non-code result receipts, dependency verification, and separate PR publication
coordination.

In practice, supervision added heavy complexity, blocked ordinary work, and left unresolvable Home notices
(including epoch-0 `1969` timestamps when an uninitialized timestamp rendered). Experimental Standing Consent
was not continued. A Project Agent works better as a normal Pi coding agent guided by concise Markdown
instructions, using pi-spore's ordinary Kanban, workspace, pipeline, and approval primitives.

## Decision

1. **Restore interactive Project Agents to normal Pi capabilities.**
   - Delete `PLANNER_CHAT_TOOLS`. Interactive Project Agents (`role = "planner"`, `kind = "worker"`) launch
     with `WORKSPACE_CHAT_TOOLS` (`--exclude-tools subagents_enable`), with no hardcoded `--tools` allowlist
     or `--exclude-tools mcp__*`. They inherit Pi's normal tools, user-enabled extensions, skills, prompt
     templates, MCP servers, and `subagent` on turn 1 while respecting the user's Pi settings and exclusions.
   - Remove `role === "planner"` from `isReadOnly`. Issue `readApi: true` on the Project Agent's bridge token
     so it can run read-only `GET /api/*` CLI and HTTP inspection (including `pi-spore pr status <workspace> --cached`,
     which omits `?refresh=1` to avoid mutating PR/Kanban state), while all mutating `/api/*` routes and
     side-effecting `GET` routes (`GET /api/agents/models`, `GET /api/agents/:id/models`,
     `GET /api/agents/:id/commands`, child transcripts, and `GET /api/github-pr/workspaces/:id?refresh=1`) stay
     user-only.
   - Preserve global Pi `AGENTS.md` files (and variants directly in Pi's agent directory) in
     `systemPromptOptions.contextFiles` for Project Agents, amending ADR 0031 for Project Agents only;
     orchestrator (`worker`), side, stage, and coordinator chats continue dropping them.
   - Replace `PLANNER_RULES` with concise Markdown guidance loaded from `<PI_SPORE_HOME>/project-agent.md`
     when present and non-whitespace, falling back to `pi-extensions/spore-bridge/prompts/project-agent.md`.
   - Give Project Agents full access to ordinary card management (`kanban_list_cards`, `kanban_read_card`,
     `kanban_add_card`, `kanban_update_card` across all columns, `kanban_start_card` via Home `card-start`
     approval), workspace/project artifacts (`artifacts_*`), project actions (`check`, `run_action`,
     `stop_action`), `project_status`, workspace evidence, memory/knowledge, and ordinary `ask_workspace_orchestrator`
     / `answer_project_question` exchanges.

2. **Keep specialized roles and safety boundaries scoped.**
   - Side chats (`SIDE_CHAT_TOOLS`, `readOnly: true`), pipeline stage reviewers (`STAGE_REVIEWER_TOOLS`,
     `readOnly: true`), stage workers (`STAGE_WORKER_TOOLS`), ordinary orchestrators (`WORKSPACE_CHAT_TOOLS`),
     and run coordinators (`COORDINATOR_TOOLS`, `start_helper` plus pi-subagents capability ceiling) keep
     their existing tool and token boundaries. None of them receive `readApi`.
   - External assistant messaging (`answerProjectQuestion`) stays isolated and tool-free in an ephemeral
     directory with `--no-tools --exclude-tools * --no-mcp --no-extensions` and no `PI_SPORE_URL` or
     `PI_SPORE_TOKEN`.
   - Keep the server-stop bash guard (ADR 0160), user-only mutations and Home approvals (`card-start`,
     `workspace-pr`, `run-pr`, `lane-model`, `memory-change`, pipeline approvals), and explicit
     `planner_workspace` guards refusing pipelines, run lanes, stage answers, and workspace PRs/pushes in the
     planner workspace.

3. **Remove supervision completely.**
   - Delete `modules/supervision`, `modules/supervision-dispatch`, and `modules/supervision-evidence`, along
     with their shared schemas and module hooks (`DeliveryAdmissionKey`, `PipelineAdmissionKey`,
     `PipelineReturnsKey`, `IsolatedStartKey`, `BoardChangesKey`, `WorkspaceReservation`, `ReviewedPushOps`,
     `CurrentWorkExtension`, `ArtifactsWebKey`, `verifyMerge`, `verifyCheckout`, `prepareReviewedPush`,
     `clarify`, `createFirstWorker`, `deliverAssigned`).
   - Remove the 9 supervision tools (`propose_supervision`, `review_supervision`,
     `request_supervision_approval`, `plan_coverage`, `submit_non_code_result`, `open_supervised_pr`,
     `update_supervised_pr`, `review_pr_feedback`, `ask_assigned_orchestrator`), 7 bridge routes
     (`/assigned-inquiries`, `/supervision/propose`, `/supervision/review`, `/supervision/request-approval`,
     `/supervision/coverage`, `/supervision/feedback`, `/supervision/results`), 4 user routes
     (`/api/supervision-dispatch/plans/control`, `/api/supervision-dispatch/plans/continue`,
     `/api/supervision-dispatch/projects/:projectId/plans`, `/api/supervision-evidence/results/:id`), 3 durable
     jobs (`supervision-dispatch.reconcile`, `supervision-dispatch.clarify`, `supervision-dispatch.pr-poll`),
     2 approval kinds (`supervision-plan`, `non-code-result`), supervision Home notices, the `Current work`
     supervision panel, and the PR tab supervised badge.

4. **Stopped-upgrade retirement.**
   - Preserve historical supervision SQLite tables untouched on disk and keep positional `MIGRATIONS` array
     lengths intact (`attention` = 13, `github-pr` = 18, `pipelines` = 34) by replacing removed supervision
     migrations with `SELECT 1` no-ops so existing databases boot cleanly.
   - Run an idempotent `retireSupervisionState` transaction on startup before `jobs.resume()`:
     - cancel non-ended `supervision*.*` jobs in `core_jobs`;
     - cancel linked `agents.delivery` jobs and delete stale `assigned` rows in `agents_deliveries`, excluding
       active ordinary inquiries;
     - clear `delivery_id` on historical `assignment IS NOT NULL` rows in `attention_project_questions`;
     - silently decline open `supervision-plan` and `non-code-result` approvals;
     - close open unlinked (`linked = 0`) supervision Home questions in `attention_questions` while keeping
       linked (`linked = 1`) ordinary questions open;
     - pause held supervised pipeline runs (`paused_at`) and clear `return_id`, `return_error`, and
       `round_action`, leaving ordinary running pipeline runs untouched;
     - neutralize formerly-supervised PR rows in `github_pr_prs` matching `github_pr_publications` or
       `github_pr_holds` (`watch_state = 'off'`, `merge_when_ready = 0`) and cancel their non-ended
       `github-pr.watch` jobs, leaving ordinary watched PRs untouched;
     - record a one-time completion marker (`supervision-retired`, version 1) in `core_migrations` inside the
       same transaction so later restarts never alter newly enabled watches or resumed runs on formerly
       supervised workspaces.
   - Existing pre-upgrade Project Agent chats remain readable with their history intact, drop removed supervision
     tools, activate newly registered extension tools, and receive the updated guidance and global `AGENTS.md`.
     Because Pi restores built-in tool selections from the recorded transcript loadout, older chats keep
     `bash`, `edit`, and `write` inactive; start a new chat (`+ New chat`) to obtain the full built-in toolset.
   - Refuse retries of unregistered job kinds with `409 job_not_retryable`, and guard Home timestamp rendering
     against non-finite or non-positive values so epoch 0 never displays as `1969`.

5. **Untangle ordinary workbench features.**
   - Ordinary `ask_workspace_orchestrator` and `reply_to_planner` inquiries deliver directly through
     `AgentsKey.deliver` without `supervision-dispatch` and scope all queries on `attention_project_questions`
     to `assignment IS NULL`.
   - Preserve `LatestPipelineKey` insertion-order tie-breaking (`ORDER BY rowid DESC LIMIT 1`), Home card text
     wrapping, and ADRs 0241–0244 (regression proofs, repeatable test gates, deliberate gate recheck, and
     declined workspace PR refinement).

## Consequences

- Project Agents can investigate, edit, run tools, use MCP servers, and spawn subagents directly like normal
  Pi sessions while using Kanban cards, workspaces, pipelines, and Home approvals by guidance.
- Main-checkout edits and direct shell commands by a Project Agent are now governed by Markdown guidance and
  the user's normal Pi/OS boundaries rather than a hardcoded tool allowlist.
- Server-enforced boundaries stay narrow and clear: user-only mutating APIs and Home approvals, `readApi`
  limited to `GET /api/*` for interactive Project Agents only, read-only isolation for side chats and stage
  reviewers, tool-free isolation for external assistant messaging, and `planner_workspace` guards against
  workspace pipelines and PR publication.
- Existing installations upgrade cleanly without manual database surgery, losing ordinary data, dropping
  historical tables, or re-triggering supervision jobs or GitHub calls.
