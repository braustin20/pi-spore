import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ApprovalsKey, HomeItemsKey } from "@pi-spore/mod-attention/server";
import { MemoryKey } from "@pi-spore/mod-memory/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { RunsKey } from "@pi-spore/mod-runs/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  type BlockerRef,
  type BoardEvent,
  CARD_COLUMNS,
  type Card,
  type CardAuthor,
  type CardBlocker,
  type CardColumn,
  type CardDetail,
  type CardMove,
  CardStartSubject,
  type CardStartTarget,
  COLUMN_TITLES,
  CreateCardRequest,
  MoveCardRequest,
  parseJsonBody,
  type Run,
  StartCardRequest,
  type StartCardResponse,
  UpdateCardRequest,
  type Workspace,
} from "@pi-spore/shared";
import { dueState, localDay } from "./board.js";
import { cardContext, cardQuery } from "./context.js";
import { type Cards, CardsKey, DelegationsKey } from "./contract.js";
import { TASK_PR_TABLES, taskPrStarts } from "./task-pr.js";

export * from "./contract.js";

const BOARD_TOPIC = "kanban:board";

const MIGRATIONS = [
  `CREATE TABLE kanban_cards (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    project_id TEXT,
    labels TEXT NOT NULL,
    due TEXT,
    column_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    workspace_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  "CREATE INDEX kanban_cards_by_column ON kanban_cards (column_id, position)",
  "CREATE INDEX kanban_cards_by_workspace ON kanban_cards (workspace_id)",
  `CREATE TABLE kanban_links (
    card_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    PRIMARY KEY (card_id, kind, target_id)
  )`,
  `CREATE TABLE kanban_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    from_column TEXT,
    to_column TEXT NOT NULL,
    reason TEXT NOT NULL
  )`,
  "CREATE INDEX kanban_events_by_card ON kanban_events (card_id, id)",
  // The agent that made a card, and the one that changed it last. JSON CardAuthor, NULL for the user.
  "ALTER TABLE kanban_cards ADD COLUMN created_by TEXT",
  "ALTER TABLE kanban_cards ADD COLUMN changed_by TEXT",
  // The model of the chat that work from the card starts, `provider/id`.
  "ALTER TABLE kanban_cards ADD COLUMN model TEXT",
  // Set when retention deletes the card's workspace. The board hides the card until it leaves Done.
  "ALTER TABLE kanban_cards ADD COLUMN archived_at INTEGER",
  `CREATE TABLE kanban_note_receipts (
    project_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    note_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (project_id, workspace_id, scope, note_id)
  )`,
  `ALTER TABLE kanban_note_receipts ADD COLUMN pending_since INTEGER;
   ALTER TABLE kanban_note_receipts ADD COLUMN observed_revision INTEGER;`,
  `ALTER TABLE kanban_note_receipts ADD COLUMN skipped_revision INTEGER;
   UPDATE kanban_note_receipts SET skipped_revision = observed_revision, observed_revision = NULL
     WHERE pending_since IS NULL;`,
  "ALTER TABLE kanban_cards ADD COLUMN delegated INTEGER NOT NULL DEFAULT 0",
  TASK_PR_TABLES,
];

/** The approval kind of `kanban_start_card`. */
export const CARD_START = "card-start";

interface CardRow {
  id: string;
  title: string;
  body: string;
  project_id: string | null;
  labels: string;
  due: string | null;
  model: string | null;
  column_id: CardColumn;
  position: number;
  workspace_id: string | null;
  created_by: string | null;
  changed_by: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
}

interface LinkRow {
  card_id: string;
  kind: BlockerRef["kind"];
  target_id: string;
}

interface EventRow {
  at: number;
  from_column: CardColumn | null;
  to_column: CardColumn;
  reason: string;
}

/** Trimmed, without blanks and repeats, in the order given. */
function cleanLabels(labels: readonly string[]): string[] {
  return [...new Set(labels.map((label) => label.trim()).filter((label) => label !== ""))];
}

/** Labels are stored as a JSON array written by this module; anything else is a broken database. */
function readLabels(row: CardRow): string[] {
  try {
    return JSON.parse(row.labels) as string[];
  } catch {
    throw new Error(`Card ${row.id} has broken labels in kanban_cards: ${row.labels}`);
  }
}

/** Authors are stored as JSON written by this module; anything else is a broken database. */
function readAuthor(row: CardRow, value: string): CardAuthor {
  try {
    return JSON.parse(value) as CardAuthor;
  } catch {
    throw new Error(`Card ${row.id} has a broken author in kanban_cards: ${value}`);
  }
}

/** One line per blocker, with whether it still blocks. */
function blockerLine(blocker: CardBlocker): string {
  return blocker.kind === "card"
    ? `- card "${blocker.title}" (${blocker.id}), ${COLUMN_TITLES[blocker.column]}${blocker.open ? ", still open" : ""}`
    : `- workspace "${blocker.name}" (${blocker.id}), ${blocker.state}${blocker.open ? ", still open" : ""}`;
}

/**
 * The message a worker chat gets when work from a card starts in its workspace. It carries the whole card,
 * so the agent can start from it alone.
 */
export function cardBrief(card: Card, origin: string): string {
  return [
    `Work on this card from the pi-spore board. ${origin}`,
    "",
    `Card: ${card.title} (card ${card.id})`,
    ...(card.labels.length > 0 ? [`Labels: ${card.labels.join(", ")}`] : []),
    ...(card.due ? [`Due: ${card.due}`] : []),
    ...(card.blockedBy.length > 0 ? ["Blocked by:", ...card.blockedBy.map(blockerLine)] : []),
    "",
    card.body.trim() === "" ? "The card has no notes." : card.body.trim(),
  ].join("\n");
}

/** The schema checks the shape; this checks the day exists. */
function checkDue(due: string): string {
  const date = new Date(`${due}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== due) {
    throw new ApiError(400, "bad_due", `"${due}" is not a calendar day (YYYY-MM-DD)`);
  }
  return due;
}

export const kanbanModule: ServerModule = {
  id: "kanban",
  requires: ["projects", "workspaces", "agents", "attention", "runs", "memory"],
  core: false,
  setup(host) {
    host.store.migrate("kanban", MIGRATIONS);
    const projects = host.use(ProjectsKey);
    const workspaces = host.use(WorkspacesKey);
    const agents = host.use(AgentsKey);
    const approvals = host.use(ApprovalsKey);
    const homeItems = host.use(HomeItemsKey);
    const runs = host.use(RunsKey);
    const memory = host.use(MemoryKey);
    const taskPr = taskPrStarts(host, CARD_START);
    const starts: ((workspaceId: string, agentId: string, cardId: string) => void)[] = [];
    host.provide(DelegationsKey, {
      onStart: (listener) => starts.push(listener),
      cardIds: (workspaceId) =>
        host.store
          .all<{ id: string }>(
            "SELECT id FROM kanban_cards WHERE workspace_id = ? AND delegated = 1 ORDER BY id",
            workspaceId,
          )
          .map((row) => row.id),
    });

    const load = (id: string): CardRow => {
      const row = host.store.get<CardRow>("SELECT * FROM kanban_cards WHERE id = ?", id);
      if (!row) throw new ApiError(404, "card_not_found", `No card ${id}`);
      return row;
    };

    const blockerOf = (link: LinkRow): CardBlocker => {
      if (link.kind === "card") {
        const card = load(link.target_id);
        return {
          kind: "card",
          id: card.id,
          title: card.title,
          column: card.column_id,
          open: card.column_id !== "done",
        };
      }
      const workspace = workspaces.get(link.target_id);
      return {
        kind: "workspace",
        id: workspace.id,
        name: workspace.name,
        state: workspace.state,
        open: workspace.state !== "archived",
      };
    };

    const toCard = (row: CardRow): Card => {
      const blockedBy = host.store
        .all<LinkRow>(
          "SELECT * FROM kanban_links WHERE card_id = ? ORDER BY kind, target_id",
          row.id,
        )
        .map(blockerOf);
      return {
        id: row.id,
        title: row.title,
        body: row.body,
        ...(row.project_id === null ? {} : { projectId: row.project_id }),
        labels: readLabels(row),
        ...(row.due === null ? {} : { due: row.due }),
        ...(row.model === null ? {} : { model: row.model }),
        column: row.column_id,
        position: row.position,
        ...(row.workspace_id === null ? {} : { workspaceId: row.workspace_id }),
        blockedBy,
        blocked: blockedBy.some((blocker) => blocker.open),
        ...(row.created_by === null ? {} : { createdBy: readAuthor(row, row.created_by) }),
        ...(row.changed_by === null ? {} : { changedBy: readAuthor(row, row.changed_by) }),
        ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    };

    const listCards = (filter: {
      projectId?: string;
      workspaceId?: string;
      label?: string;
      column?: CardColumn;
    }) => {
      const where: string[] = [];
      const params: string[] = [];
      if (filter.column) {
        where.push("column_id = ?");
        params.push(filter.column);
      }
      if (filter.projectId) {
        where.push("project_id = ?");
        params.push(filter.projectId);
      }
      if (filter.workspaceId) {
        where.push("workspace_id = ?");
        params.push(filter.workspaceId);
      }
      const rows = host.store
        .all<CardRow>(
          `SELECT * FROM kanban_cards ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
           ORDER BY position, created_at`,
          ...params,
        )
        .sort((a, b) => CARD_COLUMNS.indexOf(a.column_id) - CARD_COLUMNS.indexOf(b.column_id));
      const cards = rows.map(toCard);
      const { label } = filter;
      return label ? cards.filter((card) => card.labels.includes(label)) : cards;
    };

    // The board is small and has one user, so every change sends the whole board.
    const publish = () => {
      const event: BoardEvent = { type: "board", cards: listCards({}) };
      host.events.publish(BOARD_TOPIC, event);
      taskPr.changed();
      homeItems.changed();
    };
    // A card that is past due or due today waits for the user until it is done. Days are local, as on the board.
    homeItems.register("kanban", () => {
      const today = localDay(new Date(host.now()));
      return listCards({}).flatMap((card) => {
        const state = dueState(card, today);
        if (!state || card.due === undefined) return [];
        return [
          {
            id: card.id,
            at: new Date(`${card.due}T00:00:00`).getTime(),
            title: `${state === "overdue" ? "Overdue" : "Due today"}: ${card.title}`,
            detail: `Due ${card.due}`,
            href: `#/board/${card.id}`,
          },
        ];
      });
    });
    host.events.onSubscribe(BOARD_TOPIC, (): BoardEvent[] => [
      { type: "board", cards: listCards({}) },
    ]);

    /** Puts a card at `index` in `column` (default: the end) and renumbers that column. */
    const place = (id: string, column: CardColumn, index?: number) => {
      const others = host.store
        .all<{ id: string }>(
          "SELECT id FROM kanban_cards WHERE column_id = ? AND id != ? ORDER BY position, created_at",
          column,
          id,
        )
        .map((row) => row.id);
      others.splice(Math.min(index ?? others.length, others.length), 0, id);
      others.forEach((cardId, position) => {
        host.store.run(
          "UPDATE kanban_cards SET column_id = ?, position = ? WHERE id = ?",
          column,
          position,
          cardId,
        );
      });
    };

    /** Numbers a column from 0 again, after a card left it. */
    const renumber = (column: CardColumn) => {
      host.store
        .all<{ id: string }>(
          "SELECT id FROM kanban_cards WHERE column_id = ? ORDER BY position, created_at",
          column,
        )
        .forEach((other, position) => {
          host.store.run("UPDATE kanban_cards SET position = ? WHERE id = ?", position, other.id);
        });
    };

    const record = (id: string, from: CardColumn | null, to: CardColumn, reason: string) => {
      host.store.run(
        "INSERT INTO kanban_events (card_id, at, from_column, to_column, reason) VALUES (?, ?, ?, ?, ?)",
        id,
        host.now(),
        from,
        to,
        reason,
      );
    };

    /** Moves a card. A move to another column goes into its history; a reorder in the same column does not. */
    const move = (row: CardRow, column: CardColumn, index: number | undefined, reason: string) => {
      host.store.transaction(() => {
        // Without an index, a card that stays in its column keeps its place.
        if (column !== row.column_id || index !== undefined) place(row.id, column, index);
        if (column !== row.column_id) {
          renumber(row.column_id);
          record(row.id, row.column_id, column, reason);
          if (column === "done")
            host.store.run("UPDATE kanban_cards SET delegated = 0 WHERE id = ?", row.id);
          // A card the user moves has come back to the board.
          host.store.run(
            "UPDATE kanban_cards SET updated_at = ?, archived_at = NULL WHERE id = ?",
            host.now(),
            row.id,
          );
        }
      });
    };

    /** Checks that the project and blockers exist. Blockers come back without repeats. */
    const checkRefs = async (
      projectId: string | null | undefined,
      blockers: readonly BlockerRef[] | undefined,
      selfId?: string,
    ): Promise<BlockerRef[] | undefined> => {
      if (projectId) await projects.get(projectId);
      if (!blockers) return undefined;
      const unique = new Map(blockers.map((ref) => [`${ref.kind}:${ref.id}`, ref]));
      for (const ref of unique.values()) {
        if (ref.kind === "card") {
          if (ref.id === selfId)
            throw new ApiError(422, "self_blocker", "A card cannot block itself");
          load(ref.id);
        } else workspaces.get(ref.id);
      }
      return [...unique.values()];
    };

    const setBlockers = (id: string, blockers: readonly BlockerRef[]) => {
      host.store.run("DELETE FROM kanban_links WHERE card_id = ?", id);
      for (const ref of blockers) {
        host.store.run(
          "INSERT INTO kanban_links (card_id, kind, target_id) VALUES (?, ?, ?)",
          id,
          ref.kind,
          ref.id,
        );
      }
    };

    const workChanged: Cards["workChanged"] = (workspaceId, column, reason) => {
      const rows = host.store.all<CardRow>(
        "SELECT * FROM kanban_cards WHERE workspace_id = ? AND column_id != ?",
        workspaceId,
        column,
      );
      for (const row of rows) move(row, column, undefined, reason);
      if (rows.length > 0) publish();
    };

    /** `by`: the agent that made the card; undefined for the user. */
    const createCard = async (
      request: CreateCardRequest,
      by?: CardAuthor,
      requireCurrent?: () => void,
    ): Promise<Card> => {
      const blockers = await checkRefs(request.projectId, request.blockedBy);
      requireCurrent?.();
      if (request.model) agents.checkModelSelection(request.model);
      const column = request.column ?? "backlog";
      const id = host.newId();
      const now = host.now();
      const author = by ? JSON.stringify(by) : null;
      host.store.transaction(() => {
        host.store.run(
          `INSERT INTO kanban_cards
            (id, title, body, project_id, labels, due, model, column_id, position, created_by, changed_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          id,
          request.title.trim(),
          request.body ?? "",
          request.projectId ?? null,
          JSON.stringify(cleanLabels(request.labels ?? [])),
          request.due === undefined ? null : checkDue(request.due),
          request.model ?? null,
          column,
          author,
          author,
          now,
          now,
        );
        place(id, column);
        if (blockers) setBlockers(id, blockers);
        record(id, null, column, "created");
      });
      publish();
      return toCard(load(id));
    };

    /** A change by the user (`by` undefined) clears `changed_by`, so the board never credits an agent with it. */
    const updateCard = async (
      id: string,
      request: UpdateCardRequest & { column?: CardColumn },
      by?: CardAuthor,
      requireCurrent?: () => void,
    ): Promise<Card> => {
      const blockers = await checkRefs(request.projectId, request.blockedBy, id);
      requireCurrent?.();
      const row = load(id);
      if (request.model && request.model !== row.model) agents.checkModelSelection(request.model);
      const next: CardRow = {
        ...row,
        ...(request.title === undefined ? {} : { title: request.title.trim() }),
        ...(request.body === undefined ? {} : { body: request.body }),
        ...(request.projectId === undefined ? {} : { project_id: request.projectId }),
        ...(request.labels === undefined
          ? {}
          : { labels: JSON.stringify(cleanLabels(request.labels)) }),
        ...(request.due === undefined
          ? {}
          : { due: request.due === null ? null : checkDue(request.due) }),
        ...(request.model === undefined ? {} : { model: request.model }),
        changed_by: by ? JSON.stringify(by) : null,
        updated_at: host.now(),
      };
      host.store.transaction(() => {
        host.store.run(
          `UPDATE kanban_cards SET title = ?, body = ?, project_id = ?, labels = ?, due = ?, model = ?,
             changed_by = ?, updated_at = ?, delegated = delegated AND project_id IS ?
           WHERE id = ?`,
          next.title,
          next.body,
          next.project_id,
          next.labels,
          next.due,
          next.model,
          next.changed_by,
          next.updated_at,
          next.project_id,
          row.id,
        );
        if (blockers) setBlockers(row.id, blockers);
        if (request.column !== undefined)
          move(load(row.id), request.column, undefined, by ? "agent" : "manual");
      });
      publish();
      return toCard(load(row.id));
    };

    const openBlockers = (card: Card) =>
      card.blockedBy
        .filter((blocker) => blocker.open)
        .map((blocker) => (blocker.kind === "card" ? blocker.title : blocker.name));

    /** An active workspace that work from a card may start in. Parked ones are refused. */
    const targetWorkspace = (id: string): Workspace => {
      const workspace = workspaces.get(id);
      // The planner workspace is where plans are written, not where they are built.
      if (workspace.planner)
        throw new ApiError(
          409,
          "planner_workspace",
          "Work from a card does not start in the planner workspace",
        );
      if (workspace.state !== "active") {
        throw new ApiError(
          409,
          "workspace_not_active",
          `The workspace "${workspace.name}" is ${workspace.state}; work from a card starts only in an active workspace`,
        );
      }
      return workspace;
    };

    /**
     * A card an open workspace already holds cannot start elsewhere. `keepId` is the workspace the card may
     * keep: the run workspace of a lane that names the card.
     */
    const refuseOpenWorkspace = (row: CardRow, keepId?: string) => {
      if (row.workspace_id !== null && row.workspace_id !== keepId) {
        const workspace = workspaces.get(row.workspace_id);
        if (workspace.state !== "archived") {
          throw new ApiError(
            409,
            "card_has_workspace",
            `This card already has the open workspace "${workspace.name}"; archive it first`,
          );
        }
      }
    };

    const starting = new Set<string>();
    const startCard = async (...args: Parameters<typeof performStart>) => {
      const [id] = args;
      if (starting.has(id)) {
        throw new ApiError(409, "card_starting", "Work is already starting for this card");
      }
      starting.add(id);
      try {
        return await performStart(...args);
      } finally {
        starting.delete(id);
      }
    };

    /**
     * Starts work from a card in a new workspace named after it, in an active workspace of its
     * project, or in a new run. The card links to the workspace and moves to In progress, and its brief goes to the
     * workspace's worker chat, or the run's coordinator chat, in the same transaction. `origin` says who started it,
     * for the brief.
     */
    const performStart = async (
      id: string,
      target: CardStartTarget,
      options: {
        projectId?: string;
        confirmBlocked?: boolean;
        model?: string;
        origin: string;
        plannerRequest?: boolean;
        verifyStart?: (workspace: Workspace) => Promise<void>;
      },
    ): Promise<StartCardResponse> => {
      const row = load(id);
      refuseOpenWorkspace(row);
      const existing = target.kind === "existing" ? targetWorkspace(target.workspaceId) : undefined;
      if (existing && options.model !== undefined) {
        throw new ApiError(
          400,
          "model_needs_new_workspace",
          `The workspace "${existing.name}" keeps the model of its chat; choose a model only for a new workspace`,
        );
      }
      const asked = existing?.projectId ?? options.projectId;
      if (row.project_id && asked && asked !== row.project_id) {
        throw new ApiError(
          422,
          "project_mismatch",
          existing
            ? "The workspace belongs to another project than the card"
            : "The card belongs to another project",
        );
      }
      const projectId = row.project_id ?? asked;
      if (!projectId) {
        throw new ApiError(400, "project_required", "The card has no project; choose one");
      }
      const card = toCard(row);
      if (card.blocked && options.confirmBlocked !== true) {
        throw new ApiError(
          409,
          "card_blocked",
          `This card is blocked by: ${openBlockers(card).join(", ")}`,
        );
      }
      let created: StartCardResponse["created"];
      let run: Run | undefined;
      let workspace: Workspace;
      const model = options.model ?? row.model ?? undefined;
      if (model && !existing) agents.checkModelSelection(model);
      if (target.kind === "run") {
        run = await runs.create(
          {
            projectId,
            name: row.title.slice(0, 120),
            ...(target.base ? { base: target.base } : {}),
          },
          { ...(model === undefined ? {} : { model }), requireSetup: !!options.verifyStart },
        );
        workspace = workspaces.get(run.workspaceId);
      } else if (target.kind === "new") {
        created = await workspaces.create({
          projectId,
          name: row.title,
          isolation: target.isolation,
          ...(target.line ? { line: target.line } : {}),
          ...(target.base ? { base: target.base } : {}),
        });
        if (options.verifyStart && created.steps.some((step) => !step.ok))
          throw new ApiError(409, "setup_failed", "Workspace setup failed; no task PR grant");
        workspace = created.workspace;
      } else workspace = existing as Workspace;
      const chatId =
        run?.coordinatorAgentId ??
        (await agents.activeWorker(workspace.id, model === undefined ? {} : { model })).id;
      if (options.verifyStart) await options.verifyStart(workspace);
      host.store.transaction(() => {
        const coordinator = run ?? runs.runOf(workspace.id);
        const lane = runs.laneOf(workspace.id);
        const ordinary = !coordinator && !lane;
        const delegated =
          options.plannerRequest === true &&
          options.projectId === workspace.projectId &&
          !lane &&
          coordinator?.state !== "cancelled";
        host.store.run(
          "UPDATE kanban_cards SET workspace_id = ?, project_id = ?, updated_at = ?, delegated = ? WHERE id = ?",
          workspace.id,
          projectId,
          host.now(),
          Number(delegated),
          row.id,
        );
        move(load(row.id), "in-progress", undefined, run ? "run-started" : "workspace-started");
        const linked = toCard(load(row.id));
        if (delegated) for (const listener of starts) listener(workspace.id, chatId, id);
        agents.deliver(
          chatId,
          cardBrief(linked, options.origin),
          ordinary ? cardQuery(linked) : undefined,
        );
      });
      publish();
      return {
        card: toCard(load(row.id)),
        workspace,
        ...(created ? { created } : {}),
        ...(run ? { run } : {}),
        chatId,
      };
    };

    approvals.register({
      kind: CARD_START,
      subject: CardStartSubject,
      approve: async (subject, approval) => {
        const filed = approval.subject as CardStartSubject;
        if (subject.cardId !== filed.cardId) {
          throw new ApiError(
            422,
            "approval_card_changed",
            "Approve can change the target, not the card",
          );
        }
        const asking = workspaces.get(approval.workspaceId);
        const requester = agents.get(approval.agentId);
        const grant = await taskPr.prepare(approval, subject);
        const scope = subject.scope;
        const context =
          grant?.brief ??
          (scope &&
            [
              scope.description,
              ...(scope.companionIds.length && subject.target.kind === "run"
                ? [`Listed companion cards (not started): ${scope.companionIds.join(", ")}`]
                : []),
              "No task PR authority. Use the ordinary approval.",
            ].join("\n"));
        const result = await startCard(subject.cardId, subject.target, {
          ...(grant ? { verifyStart: grant.verify } : {}),
          projectId: asking.projectId,
          plannerRequest:
            asking.planner &&
            requester.workspaceId === asking.id &&
            requester.kind === "worker" &&
            requester.role === "planner",
          confirmBlocked: true,
          ...(subject.model === undefined ? {} : { model: subject.model }),
          origin: `The user approved starting it here, as an agent asked. The agent's reason: ${approval.reason}${context ? `\n\n${context}` : ""}`,
        });
        const outcome = result.run
          ? `Card "${result.card.title}" (${result.card.id}) started the new run "${result.workspace.name}" (run ${result.run.id}, workspace ${result.workspace.id}). Its brief went to the run's coordinator chat (${result.chatId}).`
          : `Card "${result.card.title}" (${result.card.id}) started in ${
              result.created ? "the new" : "the existing"
            } workspace "${result.workspace.name}" (${result.workspace.id}). Its brief went to that workspace's worker chat (${result.chatId}).`;
        return grant ? { outcome, commit: () => grant.bind(result) } : outcome;
      },
    });

    const describeTarget = (target: CardStartTarget): string =>
      target.kind === "run"
        ? "a new run"
        : target.kind === "new"
          ? `a new workspace (${target.isolation === "new" ? "new worktree or copy" : target.isolation})`
          : `the workspace "${workspaces.get(target.workspaceId).name}"`;

    host.provide(CardsKey, {
      forWorkspace: (workspaceId) => listCards({ workspaceId }),
      workChanged,
      list: (filter) => listCards(filter),
      get: (id) => toCard(load(id)),
      create: createCard,
      update: updateCard,
      requestStart: (caller, cardId, request, scope) => {
        const own = workspaces.get(caller.workspaceId);
        if (scope) {
          if (caller.readOnly)
            throw new ApiError(
              403,
              "wrong_chat",
              "Read-only callers cannot request task PR authority",
            );
          taskPr.planner(caller.workspaceId, caller.agentId);
        }
        const row = load(cardId);
        // Another project's card looks like it does not exist.
        if (row.project_id !== own.projectId)
          throw new ApiError(404, "card_not_found", `No card ${cardId}`);
        refuseOpenWorkspace(row);
        if (request.target.kind === "existing") {
          const workspace = workspaces.get(request.target.workspaceId);
          if (workspace.projectId !== own.projectId) {
            throw new ApiError(
              404,
              "workspace_not_found",
              `No workspace ${request.target.workspaceId}`,
            );
          }
          targetWorkspace(workspace.id);
        }
        const card = toCard(row);
        const blocked = card.blocked ? ` (blocked by: ${openBlockers(card).join(", ")})` : "";
        return approvals.file(caller, {
          kind: CARD_START,
          title: `Start card "${card.title}" in ${describeTarget(request.target)}${blocked}`,
          reason: request.reason,
          subject: {
            cardId: card.id,
            target: request.target,
            ...(scope && {
              scope,
              ...(taskPr.enabled() && { taskPrStart: true }),
              ...(request.suggestion && { suggestion: request.suggestion }),
            }),
          },
        });
      },
    });

    // A lane names the card it does, and the card follows the run. The runs module calls the linker inside
    // the lane's transaction, so it is synchronous and a refusal rolls the lane back.
    runs.setCardLinker(({ cardId, projectId, runWorkspaceId }) => {
      const row = load(cardId);
      // A card with no project, or one of another project, is not there.
      if (row.project_id !== projectId)
        throw new ApiError(404, "card_not_found", `No card ${cardId}`);
      if (row.column_id === "done") {
        throw new ApiError(
          409,
          "card_done",
          `Card "${row.title}" is done; a lane does not take it back`,
        );
      }
      if (starting.has(cardId))
        throw new ApiError(409, "card_starting", "Work is already starting for this card");
      refuseOpenWorkspace(row, runWorkspaceId);
      // The card links to the run workspace, not the lane's: the run's PR and archive move it, not the lane's state.
      host.store.run(
        "UPDATE kanban_cards SET workspace_id = ?, delegated = delegated AND workspace_id IS ?, updated_at = ? WHERE id = ?",
        runWorkspaceId,
        runWorkspaceId,
        host.now(),
        row.id,
      );
      move(load(row.id), "in-progress", undefined, "lane-started");
      // The lane's transaction is still open, so the board publishes after it commits, as runs does.
      queueMicrotask(publish);
      // The labels tell runs whether the card makes the lane a bug fix.
      return { labels: readLabels(row) };
    });

    workspaces.afterStateChange((workspace) => {
      // Any archive counts as done. The user moves the card back if the work was dropped.
      if (workspace.state === "archived") workChanged(workspace.id, "done", "workspace-archived");
      // Blockers show the workspace's state, so the board changes either way.
      publish();
    });

    // The cards of a deleted workspace stay, archived and without the link. An archived workspace
    // no longer blocks, so its blocker links go.
    workspaces.beforeDeleteWorkspace(async (workspace) => {
      host.store.transaction(() => {
        host.store.run("DELETE FROM kanban_pr_grants WHERE workspace_id = ?", workspace.id);
        host.store.run("DELETE FROM kanban_note_receipts WHERE workspace_id = ?", workspace.id);
        host.store.run(
          "UPDATE kanban_cards SET workspace_id = NULL, delegated = 0, archived_at = ? WHERE workspace_id = ?",
          host.now(),
          workspace.id,
        );
        host.store.run(
          "DELETE FROM kanban_links WHERE kind = 'workspace' AND target_id = ?",
          workspace.id,
        );
      });
      publish();
    });

    host.routes.get("/cards", (c) => {
      const projectId = c.req.query("projectId");
      const workspaceId = c.req.query("workspaceId");
      const label = c.req.query("label");
      return c.json({
        cards: listCards({
          ...(projectId ? { projectId } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(label ? { label } : {}),
        }),
      });
    });

    host.routes.post("/cards", async (c) => {
      const request = parseJsonBody(CreateCardRequest, await c.req.text(), "create card request");
      return c.json({ card: await createCard(request) }, 201);
    });

    host.routes.get("/cards/:id", (c) => {
      const row = load(c.req.param("id"));
      const history = host.store
        .all<EventRow>(
          "SELECT at, from_column, to_column, reason FROM kanban_events WHERE card_id = ? ORDER BY id",
          row.id,
        )
        .map(
          (event): CardMove => ({
            at: event.at,
            ...(event.from_column === null ? {} : { from: event.from_column }),
            to: event.to_column,
            reason: event.reason,
          }),
        );
      const body: CardDetail = { card: toCard(row), history };
      return c.json(body);
    });

    host.routes.patch("/cards/:id", async (c) => {
      const request = parseJsonBody(UpdateCardRequest, await c.req.text(), "update card request");
      return c.json({ card: await updateCard(c.req.param("id"), request) });
    });

    host.routes.post("/cards/:id/move", async (c) => {
      const request = parseJsonBody(MoveCardRequest, await c.req.text(), "move card request");
      const row = load(c.req.param("id"));
      host.store.transaction(() => {
        move(row, request.column, request.index, "manual");
        host.store.run("UPDATE kanban_cards SET changed_by = NULL WHERE id = ?", row.id);
      });
      publish();
      return c.json({ card: toCard(load(row.id)) });
    });

    host.routes.delete("/cards/:id", (c) => {
      const row = load(c.req.param("id"));
      host.store.transaction(() => {
        host.store.run("DELETE FROM kanban_cards WHERE id = ?", row.id);
        host.store.run(
          "DELETE FROM kanban_links WHERE card_id = ? OR (kind = 'card' AND target_id = ?)",
          row.id,
          row.id,
        );
        host.store.run("DELETE FROM kanban_events WHERE card_id = ?", row.id);
        renumber(row.column_id);
      });
      publish();
      return c.json({ removed: row.id });
    });

    host.routes.post("/cards/:id/start", async (c) => {
      const request = parseJsonBody(StartCardRequest, await c.req.text(), "start card request");
      const target: CardStartTarget =
        "workspaceId" in request
          ? { kind: "existing", workspaceId: request.workspaceId }
          : "run" in request
            ? { kind: "run", ...(request.base ? { base: request.base } : {}) }
            : {
                kind: "new",
                isolation: request.isolation,
                ...(request.line ? { line: request.line } : {}),
                ...(request.base ? { base: request.base } : {}),
              };
      const body = await startCard(c.req.param("id"), target, {
        ...("projectId" in request && request.projectId ? { projectId: request.projectId } : {}),
        ...(request.confirmBlocked ? { confirmBlocked: true } : {}),
        ...(request.model === undefined ? {} : { model: request.model }),
        origin: "The user started it here.",
      });
      return c.json(body, 201);
    });
    return cardContext(host, memory, agents, workspaces);
  },
};
