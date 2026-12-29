import { join } from "node:path";
import { type AgentAttention, AgentsKey } from "@pi-spore/mod-agents/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import {
  ApiError,
  type BridgeCaller,
  type ServerModule,
  type StartupReads,
} from "@pi-spore/module-api";
import {
  type Agent,
  AnswerQuestionRequest,
  type Approval,
  ApproveRequest,
  DeclineRequest,
  type Inbox,
  type InboxChat,
  type InboxEvent,
  type InboxItem,
  type InboxWorkspace,
  itemHref,
  itemKey,
  type LinkedArtifact,
  notification,
  PushFocusRequest,
  type PushPayload,
  PushSubscriptionRequest,
  PushUnsubscribeRequest,
  parse,
  parseJsonBody,
  type Question,
  type QuestionStep,
  type RunningItem,
  type StepAnswer,
} from "@pi-spore/shared";
import {
  type ApprovalKind,
  type Approvals,
  ApprovalsKey,
  type HomeItems,
  HomeItemsKey,
  type HomeSource,
  type OpenDecision,
  type Questions,
  QuestionsKey,
} from "./contract.js";
import { PROJECT_PEERS, registerProjectPeers } from "./project-peers.js";
import { PROJECT_QUESTIONS, registerProjectQuestions } from "./project-questions.js";
import { ensureVapidKeys, type PushSender, sendWebPush } from "./push.js";

export * from "./contract.js";
export type { PushSender } from "./push.js";

export const INBOX_TOPIC = "attention:inbox";

const MIGRATIONS = [
  `CREATE TABLE attention_questions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    question TEXT NOT NULL,
    choices TEXT,
    state TEXT NOT NULL,
    answer TEXT,
    created_at INTEGER NOT NULL,
    answered_at INTEGER
  )`,
  "CREATE INDEX attention_questions_by_state ON attention_questions (state, created_at)",
  // Decision gates on Home.
  `CREATE TABLE attention_approvals (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL,
    reason TEXT NOT NULL,
    subject TEXT NOT NULL,
    state TEXT NOT NULL,
    outcome TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  )`,
  "CREATE INDEX attention_approvals_by_state ON attention_approvals (state, created_at)",
  // The agent's recommended choice (an index into `choices`); advice only.
  "ALTER TABLE attention_questions ADD COLUMN recommended INTEGER",
  // A JSON array of QuestionStep. NULL for an old-form question: its one step comes from `question` and `choices`.
  "ALTER TABLE attention_questions ADD COLUMN steps TEXT",
  // One row per browser that turned phone notifications on.
  `CREATE TABLE attention_push_subscriptions (
    id TEXT PRIMARY KEY,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    subject TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  // A JSON array of LinkedArtifact. NULL for none, so the rows written before it still load. Migrations
  // go by position, so a new one always goes last; see the upgrade test in modules/bridge/src/bridge.test.ts.
  "ALTER TABLE attention_questions ADD COLUMN artifacts TEXT",
  PROJECT_QUESTIONS,
  `ALTER TABLE attention_project_questions ADD COLUMN assignment TEXT;
   ALTER TABLE attention_project_questions ADD COLUMN inquiry INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE attention_project_questions ADD COLUMN outbound TEXT;
   CREATE TABLE attention_inquiry_calls (
     ask_key TEXT PRIMARY KEY, ask_hash TEXT NOT NULL,
     request_id TEXT NOT NULL REFERENCES attention_project_questions(id) ON DELETE CASCADE
   )`,
  // Retired schema slots kept so existing databases keep their positional migration count.
  "SELECT 1",
  "SELECT 1",
  "SELECT 1",
  PROJECT_PEERS,
];

interface SubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** The VAPID subject, `https://<the Host it subscribed through>`. */
  subject: string;
}

/** A desktop page's focus report counts this long, so a closed tab stops counting by itself. */
const FOCUS_MS = 60_000;
/** The push service shows these, so cut them to what fits a lock screen. */
const PUSH_TEXT = 200;

interface ApprovalRow {
  id: string;
  kind: string;
  agent_id: string;
  workspace_id: string;
  title: string;
  reason: string;
  /** JSON, written only by this module after the kind's schema checked it. */
  subject: string;
  state: Approval["state"];
  outcome: string | null;
  created_at: number;
  decided_at: number | null;
}

function toApproval(row: ApprovalRow): Approval {
  let subject: unknown;
  try {
    subject = JSON.parse(row.subject);
  } catch {
    throw new Error(`Approval ${row.id} has a broken subject in the store`);
  }
  return {
    id: row.id,
    kind: row.kind,
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    title: row.title,
    reason: row.reason,
    subject,
    state: row.state,
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    createdAt: row.created_at,
    ...(row.decided_at === null ? {} : { decidedAt: row.decided_at }),
  };
}

export function providerApprovalBlocker(
  { store, hasTable }: StartupReads,
  pendingHeaders: readonly string[],
): string | undefined {
  const installed = hasTable("attention_approvals");
  if (
    installed &&
    store.get(`SELECT 1 FROM attention_approvals WHERE kind IN ('provider-apply', 'provider-route')
      AND state NOT IN ('approved', 'declined')`)
  )
    return "approval";
  for (const header of pendingHeaders) {
    const decision = /^The user (?:approved|declined) your request \(approval ([^)]+)\)\./.exec(
      header,
    );
    if (!decision) continue;
    // A delivery can move to another chat. Use the approval id, not the recipient.
    const approval =
      installed &&
      store.get<{ kind: string }>(
        "SELECT kind FROM attention_approvals WHERE id = ?",
        decision[1] as string,
      );
    if (!approval) {
      // Retention can remove the original approval while a moved delivery still has its title.
      const title = /^\n\nRequest: (.+)/.exec(header.slice(decision[0].length))?.[1];
      if (!title) return "unidentified approval delivery";
      if (/^(Add provider |Add model |Route spore\/auto to )/.test(title))
        return "approval delivery";
    } else if (approval.kind === "provider-apply" || approval.kind === "provider-route") {
      return "approval delivery";
    }
  }
  return undefined;
}

/** The message that tells the asking agent what the user decided. It names the request, so the agent can go on. */
export function decisionMessage(approval: Approval, approved: boolean, outcome: string): string {
  return [
    `The user ${approved ? "approved" : "declined"} your request (approval ${approval.id}).`,
    "",
    `Request: ${approval.title}`,
    "",
    approved
      ? `Outcome: ${outcome}`
      : outcome
        ? `The user's note: ${outcome}`
        : "The user gave no note.",
  ].join("\n");
}

interface Row {
  id: string;
  agent_id: string;
  workspace_id: string;
  question: string;
  /** A JSON array of strings, written only by this module. */
  choices: string | null;
  recommended: number | null;
  /** A JSON array of QuestionStep, written only by this module. */
  steps: string | null;
  /** A JSON array of LinkedArtifact, written only by this module. */
  artifacts: string | null;
  state: "open" | "answered" | "closed";
  answer: string | null;
  created_at: number;
  answered_at: number | null;
}

function readChoices(row: Row): string[] {
  try {
    return JSON.parse(row.choices ?? "[]") as string[];
  } catch {
    throw new Error(`Question ${row.id} has broken choices in the store`);
  }
}

/** An old-form question is one step: a select the user may answer in their own words, or free text. */
function readSteps(row: Row): QuestionStep[] {
  if (row.steps === null)
    return [
      row.choices === null
        ? { type: "text", prompt: row.question }
        : {
            type: "select",
            prompt: row.question,
            options: readChoices(row).map((label) => ({ label })),
            ...(row.recommended === null ? {} : { recommended: row.recommended }),
            allowOther: true,
          },
    ];
  try {
    return JSON.parse(row.steps) as QuestionStep[];
  } catch {
    throw new Error(`Question ${row.id} has broken steps in the store`);
  }
}

/** The question's artifact links; `file` wrote the JSON, so a parse failure means a broken row. */
function readArtifacts(row: Row): LinkedArtifact[] {
  try {
    return JSON.parse(row.artifacts ?? "[]") as LinkedArtifact[];
  } catch {
    throw new Error(`Question ${row.id} has broken artifacts in the store`);
  }
}

const toQuestion = (row: Row): Question => ({
  id: row.id,
  agentId: row.agent_id,
  workspaceId: row.workspace_id,
  question: row.question,
  ...(row.choices === null ? {} : { choices: readChoices(row) }),
  ...(row.recommended === null ? {} : { recommended: row.recommended }),
  steps: readSteps(row),
  ...(row.artifacts === null ? {} : { artifacts: readArtifacts(row) }),
  state: row.state,
  ...(row.answer === null ? {} : { answer: row.answer }),
  createdAt: row.created_at,
  ...(row.answered_at === null ? {} : { answeredAt: row.answered_at }),
});

const chatOf = (agent: Agent): InboxChat => ({
  id: agent.id,
  ...(agent.title === undefined ? {} : { title: agent.title }),
  kind: agent.kind,
  active: agent.active,
});

/**
 * The message that brings the answer to the agent. It names the question, so the agent can resume from it alone.
 * `answer`: the answer text of a one-step question, or the numbered steps and answers of a longer one.
 */
export function answerMessage(question: Question, answer: string): string {
  const header = `The user answered your question (request_human_input, question ${question.id}).`;
  if (question.steps.length > 1) return [header, "", answer].join("\n");
  return [header, "", `Question: ${question.question}`, "", `Answer: ${answer}`].join("\n");
}

/** Checks one answer against its step (number `n`, from 1) and returns its text for the agent. */
function answerText(step: QuestionStep, answer: StepAnswer, n: number): string {
  const bad = (message: string) => new ApiError(400, "bad_answer", `Step ${n}: ${message}`);
  if (answer.type !== step.type) throw bad(`expected a ${step.type} answer, got ${answer.type}`);
  if (answer.type === "text") return answer.text;
  if (answer.type === "confirm") return answer.yes ? "Yes" : "No";
  // SAFETY: the answer is a select or multiselect, and the step has the same type, so it has options.
  const { options, allowOther } = step as Extract<QuestionStep, { options: unknown }>;
  const labels =
    answer.type === "multiselect"
      ? answer.labels
      : answer.label === undefined
        ? []
        : [answer.label];
  const known = new Set(options.map((option) => option.label));
  const unknown = labels.find((label) => !known.has(label));
  if (unknown !== undefined) throw bad(`"${unknown}" is not one of the options`);
  if (new Set(labels).size !== labels.length) throw bad("an option is chosen twice");
  if (answer.other !== undefined && !allowOther) throw bad("this step takes only its options");
  const given = labels.length + (answer.other === undefined ? 0 : 1);
  if (answer.type === "select" && given !== 1) throw bad("give exactly one of label and other");
  if (given === 0) throw bad("choose at least one option or give other");
  return [
    ...(labels.length > 0 ? [labels.join(", ")] : []),
    ...(answer.other === undefined ? [] : [`Other: ${answer.other}`]),
  ].join("; ");
}

/**
 * The inbox has one running row per workspace. A workspace's row shows the chat that says most about
 * its work: a stage chat that works, then a stage chat that waits for a worker slot, then the workspace's active
 * worker chat, then the newest of the rest. `others` counts the chats behind the row; a worker chat that waits
 * on its pipeline reports "pipeline", which only waits for the stage, so it does not count. A workspace that works
 * only for a pipeline run, with no chat of its own at work, gets an item that shows the run's label on its active
 * worker chat, else on its newest chat; see `inbox` below.
 * `workspaceStatuses` in `modules/agents/src/status.ts` picks the workspace's status with the same order, reading
 * agents instead of these items: keep the two in step. That module owns the rule, so this one does not import it.
 */
export function buildWorkspaceRows(items: RunningItem[]): RunningItem[] {
  // Which item a workspace's row shows; the lower, the more it says about the workspace's work.
  const rank = (item: RunningItem): number => {
    if (item.chat.kind !== "stage") return item.chat.kind === "worker" && item.chat.active ? 3 : 4;
    if (item.status === "busy" || item.status === "starting") return 1;
    return item.status === "waiting" ? 2 : 4;
  };
  // Per workspace: the item its row shows, that item's rank, and the chats behind it.
  const rows = new Map<string, { kept: RunningItem; rank: number; others: number }>();
  for (const item of items) {
    const row = rows.get(item.workspace.id);
    const itemRank = rank(item);
    if (row === undefined) rows.set(item.workspace.id, { kept: item, rank: itemRank, others: 0 });
    // The inbox sorted the items newest first, so the first of a rank is the newest chat of it.
    else if (itemRank < row.rank) {
      // The row shows this item instead, so the one it showed joins the chats behind it.
      if (row.kept.status !== "pipeline") row.others += 1;
      row.kept = item;
      row.rank = itemRank;
    } else if (item.status !== "pipeline") row.others += 1;
  }
  // A row can show an older chat than the one that first stood for its workspace, so sort the rows again: Home
  // lists running work newest first within each project.
  const chosen = [...rows.values()];
  chosen.sort((a, b) => b.kept.since - a.kept.since);
  return chosen.map(({ kept, others }) => (others > 0 ? { ...kept, others } : kept));
}

export interface AttentionModuleOptions {
  /** Sends one Web Push. The real one goes to the browser's push service; tests pass a fake. */
  sendPush?: PushSender;
}

/**
 * Home: questions from agents, and what needs the user across workspaces, built from the agents module's
 * state. Browsers follow topic `attention:inbox`, which sends the whole inbox after every change.
 */
export const createAttentionModule = ({
  sendPush = sendWebPush,
}: AttentionModuleOptions = {}): ServerModule => ({
  id: "attention",
  requires: ["projects", "workspaces", "agents"],
  core: true,
  setup(host) {
    let taskPr: Parameters<Approvals["setTaskPrHooks"]>[0] | undefined;
    const proposal = (row: ApprovalRow) =>
      row.kind === "workspace-pr" || row.kind === "run-pr" ? taskPr : undefined;
    const presented = (row: ApprovalRow) => {
      const approval = toApproval(row);
      const status = proposal(row)?.status(row.id);
      if (status) approval.taskPr = status;
      return approval;
    };
    host.store.migrate("attention", MIGRATIONS);
    const vapid = ensureVapidKeys(join(host.home.root, "vapid.json"));
    const projects = host.use(ProjectsKey);
    const workspaces = host.use(WorkspacesKey);
    const agents = host.use(AgentsKey);

    const load = (id: string): Row => {
      const row = host.store.get<Row>("SELECT * FROM attention_questions WHERE id = ?", id);
      if (!row) throw new ApiError(404, "question_not_found", `No question ${id}`);
      return row;
    };

    const sources = new Map<string, HomeSource>();
    let sourceRevision = 0;
    const inbox = async (): Promise<Inbox> => {
      const revision = sourceRevision;
      const projectNames = new Map(
        (await projects.list()).map((project) => [project.id, project.name]),
      );
      const places = new Map<string, InboxWorkspace>(
        workspaces.list().map((workspace) => [
          workspace.id,
          {
            id: workspace.id,
            name: workspace.name,
            projectName: projectNames.get(workspace.projectId) ?? workspace.projectId,
            state: workspace.state,
          },
        ]),
      );
      const open = host.store.all<Row>("SELECT * FROM attention_questions WHERE state = 'open'");
      // An open question or approval already says why the agent stopped.
      const asking = new Set([
        ...open.map((row) => row.agent_id),
        ...host.store
          .all<{ agent_id: string }>(
            `SELECT agent_id FROM attention_approvals WHERE state = 'open'
             UNION ALL SELECT agent_id FROM attention_project_questions
             WHERE state = 'pending' AND inquiry = 0 AND assignment IS NULL`,
          )
          .map((row) => row.agent_id),
      ]);
      const all = agents.attention({ asking });
      const chats = new Map(all.map(({ agent }) => [agent.id, chatOf(agent)]));
      const items: InboxItem[] = [];
      for (const row of open) {
        const question = toQuestion(row);
        const workspace = places.get(question.workspaceId);
        if (!workspace) continue;
        const chat = chats.get(question.agentId);
        if (chat)
          items.push({
            kind: "question",
            at: question.createdAt,
            agentId: question.agentId,
            workspace,
            chat,
            question,
          });
      }
      for (const approval of host.store
        .all<ApprovalRow>("SELECT * FROM attention_approvals WHERE state = 'open'")
        .map(presented)) {
        const workspace = places.get(approval.workspaceId);
        if (!workspace) continue;
        const chat = chats.get(approval.agentId);
        if (chat)
          items.push({
            kind: "approval",
            at: approval.createdAt,
            agentId: approval.agentId,
            workspace,
            chat,
            approval,
          });
      }
      const running: RunningItem[] = [];
      for (const { agent, since, dialogs, waitingSince, activity } of all) {
        const workspace = places.get(agent.workspaceId);
        if (!workspace) continue;
        const base = { agentId: agent.id, workspace, chat: chatOf(agent) };
        // A running row also says what its chat did last. Nothing shows before the chat has done anything.
        const row = activity === undefined ? base : { ...base, activity };
        for (const { dialog, openedAt } of dialogs)
          items.push({ kind: "dialog", at: openedAt, ...base, dialog });
        if (agent.status === "failed")
          items.push({ kind: "failed", at: since, ...base, error: agent.error ?? "Agent failed" });
        else if (agent.status === "idle" && agent.helpersRunning)
          running.push({ ...row, status: "helpers", since });
        else if ((agent.status === "idle" || agent.status === "stopped") && agent.workingFor)
          running.push({ ...row, status: "pipeline", detail: agent.workingFor, since });
        else if (
          waitingSince !== undefined &&
          // A pipeline stage agent reports to its pipeline, which moves on by itself.
          agent.kind !== "stage" &&
          !asking.has(agent.id) &&
          workspace.state === "active"
        )
          items.push({ kind: "finished", at: waitingSince, ...base });
        if (agent.status === "busy" || agent.status === "starting" || agent.status === "waiting")
          running.push({
            ...row,
            status: agent.status,
            ...(agent.routerStatus ? { detail: agent.routerStatus } : {}),
            since,
          });
      }
      // A pipeline run works on its stage chats, so a lane's own chats can all be stopped while its run goes on.
      // The workspace works for the run, so Home shows that label on one chat of it, as the list column does.
      // A workspace whose chat already has a running item keeps it, so the row needs no new rank.
      const workingWorkspaces = new Set(running.map((item) => item.workspace.id));
      for (const [workspaceId, label] of agents.workspacesWorkingFor()) {
        const workspace = places.get(workspaceId);
        if (
          workspace === undefined ||
          workspace.state !== "active" ||
          workingWorkspaces.has(workspaceId)
        )
          continue;
        let worker: AgentAttention | undefined;
        let newest: AgentAttention | undefined;
        for (const entry of all) {
          if (entry.agent.workspaceId !== workspaceId) continue;
          // The active worker chat says most; only one exists, so the first found wins.
          if (worker === undefined && entry.agent.kind === "worker" && entry.agent.active)
            worker = entry;
          if (newest === undefined || entry.agent.createdAt > newest.agent.createdAt)
            newest = entry;
        }
        // A RunningItem needs a chat; with none, the coordinator's own row still shows the run.
        const pick = worker ?? newest;
        if (pick === undefined) continue;
        running.push({
          agentId: pick.agent.id,
          workspace,
          chat: chatOf(pick.agent),
          status: "pipeline",
          detail: label,
          since: pick.since,
          ...(pick.activity === undefined ? {} : { activity: pick.activity }),
        });
      }
      // One failing source must not blank Home.
      for (const [source, read] of sources) {
        try {
          for (const notice of await read(projectNames))
            items.push({ kind: "notice", source, ...notice });
        } catch (error) {
          host.log.error("Home source failed", { source, error: String(error) });
        }
      }
      // Access may have ended while the project list or another source was loading.
      if (revision !== sourceRevision) return inbox();
      items.sort((a, b) => b.at - a.at);
      running.sort((a, b) => b.since - a.since);
      const interrupted = host.jobs
        .list({ states: ["interrupted"] })
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return { items, interrupted, running: buildWorkspaceRows(running) };
    };

    // Many changes come in bursts (status, then dialog); one inbox per tick is enough.
    let scheduled = false;
    // A source can answer slowly, so an older build may end after a newer one. Only the newest build publishes.
    let latestBuild = 0;
    const changed = () => {
      if (scheduled) return;
      scheduled = true;
      setImmediate(() => {
        scheduled = false;
        const build = ++latestBuild;
        inbox().then(
          (current) => {
            if (build !== latestBuild) return;
            host.events.publish(INBOX_TOPIC, { type: "inbox", inbox: current });
            pushNew(current);
          },
          (error: unknown) => host.log.error("Home inbox failed", { error: String(error) }),
        );
      });
    };
    /** Pages by id, and until when their last focus report counts. */
    const focus = new Map<string, number>();
    let seen: Set<string> | undefined;
    const pushes = (item: InboxItem) => item.kind !== "notice" || !!item.messaging;
    const pushKeys = (current: Inbox) => new Set(current.items.filter(pushes).map(itemKey));
    host.onStarted(async () => {
      // What is there at start is not news, as in the web store. A newer build may have set `seen` while this one
      // ran; its keys are newer, so they stay.
      const keys = pushKeys(await inbox());
      seen ??= keys;
    });
    const pushTo = async (row: SubscriptionRow, payload: string) => {
      try {
        const status = await sendPush(
          { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
          payload,
          { subject: row.subject, ...vapid },
        );
        if (status >= 200 && status < 300) return;
        if (status === 404 || status === 410) {
          host.store.run("DELETE FROM attention_push_subscriptions WHERE id = ?", row.id);
          host.log.info("Removed a push subscription that is gone", { subscription: row.id });
          return;
        }
        // Never the endpoint, keys, or payload.
        host.log.warn("Push failed", { subscription: row.id, status });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        host.log.warn("Push failed", {
          subscription: row.id,
          error: code ?? (error instanceof Error ? error.name : typeof error),
        });
      }
    };
    const pushNew = (inbox: Inbox) => {
      const before = seen;
      seen = pushKeys(inbox);
      if (before === undefined) return;
      const fresh = inbox.items.filter((item) => pushes(item) && !before.has(itemKey(item)));
      if (fresh.length === 0) return;
      const now = host.now();
      // A focused desktop page shows a toast instead.
      if ([...focus.values()].some((until) => until > now)) return;
      const rows = host.store.all<SubscriptionRow>(
        "SELECT id, endpoint, p256dh, auth, subject FROM attention_push_subscriptions",
      );
      const badge = inbox.items.length + inbox.interrupted.length;
      for (const item of fresh) {
        const { title, body } = notification(item);
        const payload: PushPayload = {
          title: title.slice(0, PUSH_TEXT),
          body: body.slice(0, PUSH_TEXT),
          href: itemHref(item),
          tag: itemKey(item),
          badge,
        };
        for (const row of rows) void pushTo(row, JSON.stringify(payload));
      }
    };
    /**
     * A question from a worker chat that is no longer active is closed. It stays in that chat's history;
     * after the chat is made active again, the user writes to it directly.
     */
    const closeQuestions = (agentId: string) => {
      const { changes } = host.store.run(
        `UPDATE attention_questions SET state = 'closed' WHERE agent_id = ? AND state = 'open'
         AND NOT EXISTS (
           SELECT 1 FROM attention_project_questions
           WHERE home_id = attention_questions.id AND assignment IS NULL
         )`,
        agentId,
      );
      if (changes > 0)
        host.log.info("Closed the questions of an inactive chat", { agent: agentId });
    };
    host.jobs.onChange(changed);
    workspaces.afterStateChange(changed);
    agents.onChange((agentId, change) => {
      // Home shows only the running count (`helpers`), not each helper step or tool.
      if (change === "children") return;
      if (change === "chat" && !agents.get(agentId).active) closeQuestions(agentId);
      changed();
    });
    // A run starting or ending can change Home's running workspace counts.
    agents.onWorkspaceWorkingFor(() => changed());
    // What a deleted chat or workspace asked goes with it.
    const deleteWhere = (column: "agent_id" | "workspace_id", id: string) => {
      host.store.transaction(() => {
        const exchange =
          column === "agent_id"
            ? "assignment IS NULL AND (agent_id = ? OR (inquiry = 1 AND planner_id = ?))"
            : "assignment IS NULL AND workspace_id = ?";
        const ids = column === "agent_id" ? [id, id] : [id];
        const rows = host.store.all<{ delivery_id: string | null }>(
          `SELECT delivery_id FROM attention_project_questions WHERE ${exchange}`,
          ...ids,
        );
        for (const { delivery_id } of rows) if (delivery_id) agents.cancelDelivery(delivery_id);
        host.store.run(`DELETE FROM attention_questions WHERE ${column} = ?`, id);
        host.store.run(`DELETE FROM attention_approvals WHERE ${column} = ?`, id);
        host.store.run(`DELETE FROM attention_project_questions WHERE ${exchange}`, ...ids);
      });
      changed();
    };
    agents.beforeDeleteChat((agentId) => deleteWhere("agent_id", agentId));
    workspaces.beforeDeleteWorkspace(async (workspace) =>
      deleteWhere("workspace_id", workspace.id),
    );
    host.events.onSubscribe(
      INBOX_TOPIC,
      async (): Promise<InboxEvent[]> => [{ type: "inbox", inbox: await inbox() }],
    );

    const filed: Parameters<Questions["onFiled"]>[0][] = [];
    const questions: Questions = {
      onFiled: (listener) => filed.push(listener),
      openDecisions(workspaceIds) {
        // Approval titles can embed the names of blockers from other projects.
        const rows = host.store.all<OpenDecision & { agentId: string }>(
          `WITH places AS (SELECT value FROM json_each(?)), decisions AS (
             SELECT id, workspace_id AS workspaceId, agent_id AS agentId, 'question' AS kind,
                    NULL AS approvalKind, created_at FROM attention_questions
             WHERE state = 'open' AND workspace_id IN places
             UNION ALL
             SELECT id, workspace_id, agent_id, 'approval', kind, created_at FROM attention_approvals
             WHERE state = 'open' AND workspace_id IN places
           )
           SELECT id, workspaceId, agentId, kind, approvalKind FROM decisions
           ORDER BY created_at DESC, id DESC`,
          JSON.stringify([...workspaceIds]),
        );
        return rows.flatMap(({ agentId, ...row }): OpenDecision[] => {
          try {
            return workspaceIds.has(agents.get(agentId).workspaceId) && !agents.isClosed(agentId)
              ? [row]
              : [];
          } catch (error) {
            if (error instanceof ApiError && error.code === "agent_not_found") return [];
            throw error;
          }
        });
      },
      file: (caller, request) => {
        caller.requireCurrent?.();
        const { question, choices, recommended, steps } = request;
        if (steps && (question !== undefined || choices || recommended !== undefined))
          throw new ApiError(
            400,
            "bad_question",
            "Use either steps or question, choices, and recommended, not both",
          );
        const prompt = steps?.[0]?.prompt ?? question;
        if (prompt === undefined)
          throw new ApiError(400, "bad_question", "Give steps or a question");
        if (recommended !== undefined && (!choices || recommended >= choices.length))
          throw new ApiError(
            400,
            "bad_recommended",
            `recommended index ${recommended} does not match ${choices?.length ?? 0} choices`,
          );
        for (const [index, step] of (steps ?? []).entries()) {
          if (step.type !== "select" && step.type !== "multiselect") continue;
          if (step.recommended !== undefined && step.recommended >= step.options.length)
            throw new ApiError(
              400,
              "bad_recommended",
              `Step ${index + 1}: recommended index ${step.recommended} does not match ${step.options.length} options`,
            );
          if (new Set(step.options.map((option) => option.label)).size !== step.options.length)
            throw new ApiError(400, "bad_question", `Step ${index + 1}: option labels must differ`);
        }
        const workspace = workspaces.get(caller.workspaceId);
        // The caller checked the files exist; here each link gets the folder that owns it.
        const artifacts = request.artifacts?.map((artifact) => ({
          ...artifact,
          ownerId: artifact.scope === "workspace" ? workspace.id : workspace.projectId,
        }));
        const row: Row = {
          id: host.newId(),
          agent_id: caller.agentId,
          workspace_id: workspace.id,
          question: prompt,
          choices: choices ? JSON.stringify(choices) : null,
          recommended: recommended ?? null,
          steps: steps ? JSON.stringify(steps) : null,
          artifacts: artifacts ? JSON.stringify(artifacts) : null,
          state: "open",
          answer: null,
          created_at: host.now(),
          answered_at: null,
        };
        host.store.run(
          `INSERT INTO attention_questions (id, agent_id, workspace_id, question, choices, recommended, steps, artifacts, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
          row.id,
          row.agent_id,
          row.workspace_id,
          row.question,
          row.choices,
          row.recommended,
          row.steps,
          row.artifacts,
          row.created_at,
        );
        return toQuestion(row);
      },
    };
    const questionFiled = (caller: BridgeCaller, id: string) => {
      for (const listener of filed) listener(caller, "question", id);
    };
    host.provide(QuestionsKey, {
      ...questions,
      file(caller, request) {
        const question = host.store.transaction(() => {
          const created = questions.file(caller, request);
          questionFiled(caller, created.id);
          return created;
        });
        changed();
        return question;
      },
    });
    registerProjectPeers(host);
    const projectQuestions = registerProjectQuestions(host, questions, changed, questionFiled);
    sources.set("project-questions", projectQuestions.failures);

    const kinds = new Map<string, ApprovalKind>();
    const loadApproval = (id: string): ApprovalRow => {
      const row = host.store.get<ApprovalRow>("SELECT * FROM attention_approvals WHERE id = ?", id);
      if (!row) throw new ApiError(404, "approval_not_found", `No approval ${id}`);
      return row;
    };
    const kindOf = (name: string): ApprovalKind => {
      const kind = kinds.get(name);
      if (!kind) {
        throw new ApiError(
          409,
          "approval_kind_unknown",
          `No enabled module handles "${name}" approvals; decline it instead`,
        );
      }
      return kind;
    };
    const approvals: Approvals = {
      setTaskPrHooks(hooks) {
        if (taskPr) throw new Error("Task PR hooks already registered");
        taskPr = hooks;
        return (id, version, state, outcome) => {
          const row = openApproval(id);
          const task = proposal(row)?.status(id);
          if (
            !task ||
            task.version !== version ||
            (state === "approved" && task.state !== "claimed")
          )
            throw new ApiError(409, "task_pr_changed", "The task PR decision changed");
          decide(row, state, row.subject, outcome, undefined, true);
          changed();
        };
      },
      register: (kind) => {
        if (kinds.has(kind.kind))
          throw new Error(`Approval kind "${kind.kind}" is registered twice`);
        // SAFETY: every subject is parsed with this kind's own schema before approve() sees it.
        kinds.set(kind.kind, kind as unknown as ApprovalKind);
      },
      current: (kind) =>
        host.store
          .all<ApprovalRow>(
            `SELECT * FROM (
               SELECT *, row_number() OVER (
                 PARTITION BY workspace_id ORDER BY decided_at DESC, rowid DESC
               ) AS position FROM attention_approvals WHERE kind = ?
             ) WHERE state = 'open' OR position = 1`,
            kind,
          )
          .map(toApproval),
      file: (caller, request, beforeNotify) => {
        caller.requireCurrent?.();
        const kind = kindOf(request.kind);
        const subject = parse(kind.subject, request.subject, `${request.kind} approval`);
        const workspace = workspaces.get(caller.workspaceId);
        const row: ApprovalRow = {
          id: host.newId(),
          kind: kind.kind,
          agent_id: caller.agentId,
          workspace_id: workspace.id,
          title: request.title,
          reason: request.reason,
          subject: JSON.stringify(subject),
          state: "open",
          outcome: null,
          created_at: host.now(),
          decided_at: null,
        };
        const approval = toApproval(row);
        host.store.transaction(() => {
          host.store.run(
            `INSERT INTO attention_approvals (id, kind, agent_id, workspace_id, title, reason, subject, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
            row.id,
            row.kind,
            row.agent_id,
            row.workspace_id,
            row.title,
            row.reason,
            row.subject,
            row.created_at,
          );
          beforeNotify?.(approval);
          const event = approval.taskPr?.state === "pending" ? "task-pr" : "approval";
          for (const listener of filed) listener(caller, event, row.id, request.pipelineRunId);
        });
        changed();
        return approval;
      },
    };
    host.provide(ApprovalsKey, approvals);

    host.provide(HomeItemsKey, {
      register: (name, source) => {
        if (sources.has(name)) throw new Error(`Home source "${name}" is registered twice`);
        sources.set(name, source);
      },
      changed() {
        sourceRevision++;
        changed();
      },
    } satisfies HomeItems);

    /** Approvals being carried out, so a second click does not start the work twice. */
    const deciding = new Set<string>();
    const openApproval = (id: string): ApprovalRow => {
      const row = loadApproval(id);
      if (row.state !== "open")
        throw new ApiError(409, "approval_decided", `That approval was already ${row.state}`);
      if (deciding.has(row.id))
        throw new ApiError(409, "approval_deciding", "That approval is being carried out");
      return row;
    };
    /** Stores the decision and queues it for the asking agent in one transaction. */
    const decide = (
      row: ApprovalRow,
      state: "approved" | "declined" | "superseded",
      subject: string,
      outcome: string,
      commit?: () => void,
      delegated = false,
    ) =>
      host.store.transaction(() => {
        const now = host.now();
        const approved = state === "approved";
        if (state === "declined") proposal(row)?.beforeManual(row.id);
        const { changes } = host.store.run(
          `UPDATE attention_approvals SET state = ?, subject = ?, outcome = ?, decided_at = ?
           WHERE id = ? AND state = 'open' AND subject = ?`,
          state,
          subject,
          outcome === "" ? null : outcome,
          now,
          row.id,
          row.subject,
        );
        if (!changes) throw new ApiError(409, "approval_changed", "The approval changed");
        const decided = toApproval({
          ...row,
          state,
          subject,
          outcome: outcome === "" ? null : outcome,
          decided_at: now,
        });
        commit?.();
        kinds.get(row.kind)?.decided?.(decided.subject, decided, approved);
        if (!delegated)
          agents.deliver(row.agent_id, decisionMessage(decided, approved, outcome), "continuation");
        return decided;
      });

    host.routes.get("/approvals", (c) => {
      const state = c.req.query("state");
      if (state !== undefined && !["open", "approved", "declined", "superseded"].includes(state))
        throw new ApiError(
          400,
          "bad_query",
          '"state" must be open, approved, declined or superseded',
        );
      const rows = state
        ? host.store.all<ApprovalRow>(
            "SELECT * FROM attention_approvals WHERE state = ? ORDER BY created_at DESC",
            state,
          )
        : host.store.all<ApprovalRow>("SELECT * FROM attention_approvals ORDER BY created_at DESC");
      return c.json({ approvals: rows.map(presented) });
    });

    host.routes.get("/approvals/:id", (c) =>
      c.json({ approval: presented(loadApproval(c.req.param("id"))) }),
    );

    host.routes.post("/approvals/:id/approve", async (c) => {
      const request = parseJsonBody(ApproveRequest, await c.req.text(), "approve request");
      const row = openApproval(c.req.param("id"));
      const kind = kindOf(row.kind);
      const subject = parse(
        kind.subject,
        request.subject === undefined ? toApproval(row).subject : request.subject,
        `${row.kind} approval`,
      );
      // Even a failed manual send must not restore a delegated decision.
      proposal(row)?.beforeManual(row.id);
      deciding.add(row.id);
      let result: Awaited<ReturnType<ApprovalKind["approve"]>>;
      try {
        result = await kind.approve(subject, toApproval(row));
      } finally {
        deciding.delete(row.id);
      }
      const { outcome, commit } = typeof result === "string" ? { outcome: result } : result;
      const approval = decide(row, "approved", JSON.stringify(subject), outcome, commit);
      changed();
      return c.json({ approval });
    });

    host.routes.post("/approvals/:id/decline", async (c) => {
      const request = parseJsonBody(DeclineRequest, await c.req.text(), "decline request");
      const row = openApproval(c.req.param("id"));
      const approval = decide(row, "declined", row.subject, request.note?.trim() ?? "");
      changed();
      return c.json({ approval });
    });

    host.routes.get("/inbox", async (c) => c.json(await inbox()));

    host.routes.get("/push/key", (c) => c.json({ publicKey: vapid.publicKey }));

    host.routes.post("/push/subscriptions", async (c) => {
      const request = parseJsonBody(
        PushSubscriptionRequest,
        await c.req.text(),
        "push subscription",
      );
      // The schema's pattern does not catch a bad port or IPv4 host; the sender would fail on each push.
      if (!URL.canParse(request.endpoint) || new URL(request.endpoint).protocol !== "https:")
        throw new ApiError(400, "bad_endpoint", "The push endpoint is not a valid https URL");
      const hostHeader = c.req.header("host");
      if (!hostHeader) throw new ApiError(400, "no_host", "The request has no Host header");
      const subject = `https://${hostHeader}`;
      host.store.run(
        `INSERT INTO attention_push_subscriptions (id, endpoint, p256dh, auth, subject, label, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, subject = excluded.subject`,
        host.newId(),
        request.endpoint,
        request.keys.p256dh,
        request.keys.auth,
        subject,
        (c.req.header("user-agent") ?? "").slice(0, 200),
        host.now(),
      );
      const row = host.store.get<{ id: string }>(
        "SELECT id FROM attention_push_subscriptions WHERE endpoint = ?",
        request.endpoint,
      );
      // SAFETY: the row was written just above.
      return c.json({ id: (row as { id: string }).id });
    });

    host.routes.delete("/push/subscriptions", async (c) => {
      const request = parseJsonBody(PushUnsubscribeRequest, await c.req.text(), "push unsubscribe");
      host.store.run(
        "DELETE FROM attention_push_subscriptions WHERE endpoint = ?",
        request.endpoint,
      );
      return c.json({ ok: true });
    });

    host.routes.post("/push/focus", async (c) => {
      const request = parseJsonBody(PushFocusRequest, await c.req.text(), "push focus");
      if (request.focused) focus.set(request.page, host.now() + FOCUS_MS);
      else focus.delete(request.page);
      return c.json({ ok: true });
    });

    host.routes.get("/questions/:id", (c) =>
      c.json({ question: toQuestion(load(c.req.param("id"))) }),
    );

    host.routes.post("/questions/:id/answer", async (c) => {
      const request = parseJsonBody(AnswerQuestionRequest, await c.req.text(), "answer");
      const checkPlan = await projectQuestions.prepareHomePlanCheck(c.req.param("id"));
      const question = host.store.transaction(() => {
        const row = load(c.req.param("id"));
        if (row.state === "closed") {
          throw new ApiError(
            409,
            "question_closed",
            "That question was closed: its chat is no longer the active orchestrator chat",
          );
        }
        if (row.state !== "open")
          throw new ApiError(409, "question_answered", "That question already has an answer");
        const { steps } = toQuestion(row);
        if ("answer" in request && steps.length > 1)
          throw new ApiError(
            400,
            "bad_answer",
            `This question has ${steps.length} steps: send one entry per step in "answers"`,
          );
        if ("answers" in request && request.answers.length !== steps.length)
          throw new ApiError(
            400,
            "bad_answer",
            `This question has ${steps.length} steps, not ${request.answers.length}`,
          );
        const texts =
          "answer" in request
            ? [request.answer]
            : steps.map((step, index) =>
                // SAFETY: the count was checked above.
                answerText(step, request.answers[index] as StepAnswer, index + 1),
              );
        const answer =
          steps.length === 1
            ? texts.join("")
            : steps
                .map(
                  (step, index) =>
                    `${index + 1}. ${step.prompt.trim().split("\n")[0]}\nAnswer: ${texts[index]}`,
                )
                .join("\n\n");
        if (checkPlan && !checkPlan()) return;
        const now = host.now();
        host.store.run(
          "UPDATE attention_questions SET state = 'answered', answer = ?, answered_at = ? WHERE id = ?",
          answer,
          now,
          row.id,
        );
        const answered = toQuestion({ ...row, state: "answered", answer, answered_at: now });
        if (workspaces.get(row.workspace_id).state === "archived") return answered;
        if (!projectQuestions.answerHome(answered, answer, request))
          agents.deliver(row.agent_id, answerMessage(answered, answer), "continuation");
        return answered;
      });
      // Commit closure of a stale plan before returning the conflict.
      if (!question)
        throw new ApiError(409, "plan_changed", "A fresh plan confirmation is required");
      changed();
      return c.json({ question });
    });
  },
});

export const attentionModule = createAttentionModule();
