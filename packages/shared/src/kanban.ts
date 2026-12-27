import Type, { type Static } from "typebox";
import { ModelRef } from "./agents.js";
import { Run } from "./runs.js";
import { CreateWorkspaceResponse, Isolation, Workspace, WorkspaceState } from "./workspaces.js";

/** The fixed board columns. */
export const CardColumn = Type.Union([
  Type.Literal("backlog"),
  Type.Literal("ready"),
  Type.Literal("in-progress"),
  Type.Literal("review"),
  Type.Literal("done"),
]);
export type CardColumn = Static<typeof CardColumn>;

/** The columns in board order. */
export const CARD_COLUMNS: readonly CardColumn[] = [
  "backlog",
  "ready",
  "in-progress",
  "review",
  "done",
];

export const COLUMN_TITLES: Readonly<Record<CardColumn, string>> = {
  backlog: "Backlog",
  ready: "Ready",
  "in-progress": "In progress",
  review: "Review",
  done: "Done",
};

/** A calendar day, `YYYY-MM-DD`. */
export const DueDate = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });

/** What blocks a card, as a request names it. */
export const BlockerRef = Type.Object(
  {
    kind: Type.Union([Type.Literal("card"), Type.Literal("workspace")]),
    id: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type BlockerRef = Static<typeof BlockerRef>;

/**
 * What blocks a card, with what the board shows. A blocker is open while its card is not done or its workspace is
 * not archived.
 */
export const CardBlocker = Type.Union([
  Type.Object({
    kind: Type.Literal("card"),
    id: Type.String(),
    title: Type.String(),
    column: CardColumn,
    open: Type.Boolean(),
  }),
  Type.Object({
    kind: Type.Literal("workspace"),
    id: Type.String(),
    name: Type.String(),
    state: WorkspaceState,
    open: Type.Boolean(),
  }),
]);
export type CardBlocker = Static<typeof CardBlocker>;

/** The agent (chat) that made or changed a card through spore-bridge. */
export const CardAuthor = Type.Object({ agentId: Type.String(), workspaceId: Type.String() });
export type CardAuthor = Static<typeof CardAuthor>;

export const Card = Type.Object({
  id: Type.String(),
  title: Type.String(),
  /** Markdown. */
  body: Type.String(),
  projectId: Type.Optional(Type.String()),
  labels: Type.Array(Type.String()),
  due: Type.Optional(DueDate),
  /** The model of the chat that work from this card starts. */
  model: Type.Optional(ModelRef),
  column: CardColumn,
  /** Order within the column, from 0. */
  position: Type.Integer(),
  /** The workspace started from this card. */
  workspaceId: Type.Optional(Type.String()),
  blockedBy: Type.Array(CardBlocker),
  /** True while any blocker is open. */
  blocked: Type.Boolean(),
  /** Absent when the user made it. */
  createdBy: Type.Optional(CardAuthor),
  /** The agent that changed it last. A change by the user clears it. */
  changedBy: Type.Optional(CardAuthor),
  /** When retention deleted the card's workspace. The board hides the card until it leaves Done. */
  archivedAt: Type.Optional(Type.Number()),
  createdAt: Type.Integer(),
  updatedAt: Type.Integer(),
});
export type Card = Static<typeof Card>;

/**
 * Why a card moved. `manual` is the user; the others are automatic moves. Later modules add their own,
 * such as a passed pipeline or an open PR.
 */
export const CardMove = Type.Object({
  at: Type.Integer(),
  from: Type.Optional(CardColumn),
  to: CardColumn,
  reason: Type.String(),
});
export type CardMove = Static<typeof CardMove>;

export const CardList = Type.Object({ cards: Type.Array(Card) });
export type CardList = Static<typeof CardList>;

export const CardDetail = Type.Object({ card: Card, history: Type.Array(CardMove) });
export type CardDetail = Static<typeof CardDetail>;

const Title = Type.String({ minLength: 1, maxLength: 200 });
const Body = Type.String({ maxLength: 50_000 });
const Labels = Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { maxItems: 20 });
const Blockers = Type.Array(BlockerRef, { maxItems: 50 });

export const CreateCardRequest = Type.Object(
  {
    title: Title,
    body: Type.Optional(Body),
    projectId: Type.Optional(Type.String({ minLength: 1 })),
    labels: Type.Optional(Labels),
    due: Type.Optional(DueDate),
    model: Type.Optional(ModelRef),
    /** Default: backlog. The card goes to the end of the column. */
    column: Type.Optional(CardColumn),
    blockedBy: Type.Optional(Blockers),
  },
  { additionalProperties: false },
);
export type CreateCardRequest = Static<typeof CreateCardRequest>;

/** Changes the fields given. `null` clears an optional field. */
export const UpdateCardRequest = Type.Object(
  {
    title: Type.Optional(Title),
    body: Type.Optional(Body),
    projectId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
    labels: Type.Optional(Labels),
    due: Type.Optional(Type.Union([DueDate, Type.Null()])),
    model: Type.Optional(Type.Union([ModelRef, Type.Null()])),
    blockedBy: Type.Optional(Blockers),
  },
  { additionalProperties: false },
);
export type UpdateCardRequest = Static<typeof UpdateCardRequest>;

export const MoveCardRequest = Type.Object(
  {
    column: CardColumn,
    /** Place in the target column, from 0. Default: the end. */
    index: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type MoveCardRequest = Static<typeof MoveCardRequest>;

/** Where work from a card starts: a new workspace, an active workspace of the card's project, or a new run. */
export const CardStartTarget = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("new"),
      isolation: Isolation,
      line: Type.Optional(Type.String({ minLength: 1 })),
      base: Type.Optional(Type.String({ minLength: 1 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("existing"), workspaceId: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("run"), base: Type.Optional(Type.String({ minLength: 1 })) },
    { additionalProperties: false },
  ),
]);
export type CardStartTarget = Static<typeof CardStartTarget>;

/**
 * Starts work from a card: a new workspace named after the card, with the fields of `CreateWorkspaceRequest`,
 * or an existing workspace by `workspaceId`. Either way the card's brief goes to the workspace's worker chat.
 */
export const StartCardRequest = Type.Union([
  Type.Object(
    {
      /** Needed when the card has no project; must match it when it has one. */
      projectId: Type.Optional(Type.String({ minLength: 1 })),
      isolation: Isolation,
      line: Type.Optional(Type.String({ minLength: 1 })),
      base: Type.Optional(Type.String({ minLength: 1 })),
      /** The model of the new chat. Default: the card's model. */
      model: Type.Optional(ModelRef),
      /** The user said yes to starting a blocked card. Without it a blocked card answers 409 `card_blocked`. */
      confirmBlocked: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      /** An active workspace of the card's project. */
      workspaceId: Type.String({ minLength: 1 }),
      /** Refused: the workspace's chat keeps its model. */
      model: Type.Optional(ModelRef),
      confirmBlocked: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      projectId: Type.Optional(Type.String({ minLength: 1 })),
      /** A new run named after the card; its brief goes to the run's coordinator chat. */
      run: Type.Literal(true),
      /** The line the run starts from. Default: the project's current line. */
      base: Type.Optional(Type.String({ minLength: 1 })),
      /** The model of the coordinator chat. Default: the card's model. */
      model: Type.Optional(ModelRef),
      confirmBlocked: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
]);
export type StartCardRequest = Static<typeof StartCardRequest>;

export const StartCardResponse = Type.Object({
  card: Card,
  workspace: Workspace,
  /** Only for a new workspace. */
  created: Type.Optional(CreateWorkspaceResponse),
  /** Only for a new run. */
  run: Type.Optional(Run),
  /** The worker chat, or the run's coordinator chat, that got the card's brief. */
  chatId: Type.String(),
});
export type StartCardResponse = Static<typeof StartCardResponse>;

const nonblank = Type.String({ pattern: "\\S" });
const strict = { additionalProperties: false };
export const TaskPrScope = Type.Object(
  {
    description: Type.String({ pattern: "\\S", maxLength: 50_000 }),
    companionIds: Type.Array(nonblank, { uniqueItems: true, maxItems: 50 }),
  },
  strict,
);
export type TaskPrScope = Static<typeof TaskPrScope>;

/** Canonical GitHub names, never raw remote URLs or credentials. */
export const TaskPrDestination = Type.Object(
  {
    repository: Type.String({ pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$" }),
    pushDestination: Type.String({ pattern: "^github\\.com/[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$" }),
    base: nonblank,
    initialOid: Type.String({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" }),
  },
  strict,
);
export type TaskPrDestination = Static<typeof TaskPrDestination>;

const TaskCard = Type.Object({ id: nonblank, title: nonblank, body: Body }, strict);
export const TaskPrSnapshot = Type.Object(
  {
    approvalId: nonblank,
    projectId: nonblank,
    plannerId: nonblank,
    plannerWorkspaceId: nonblank,
    target: CardStartTarget,
    destination: TaskPrDestination,
    description: nonblank,
    card: TaskCard,
    companions: Type.Array(TaskCard),
  },
  strict,
);
export type TaskPrSnapshot = Static<typeof TaskPrSnapshot>;

const level = Type.Union([Type.Literal("open"), Type.Literal("open-and-merge")]);
const version = Type.String({ pattern: "^[0-9a-f]{64}$" });
export const TaskPrPreview = Type.Object({ snapshot: TaskPrSnapshot, version }, strict);
export type TaskPrPreview = Static<typeof TaskPrPreview>;

export const TaskPrDecision = Type.Object(
  {
    snapshot: TaskPrSnapshot,
    level,
  },
  strict,
);
export type TaskPrDecision = Static<typeof TaskPrDecision>;

export const TaskPrGrant = Type.Object(
  {
    ...TaskPrDecision.properties,
    workspaceId: nonblank,
    line: nonblank,
    runId: Type.Optional(nonblank),
    /** Present on grants created after pre-work task-plan confirmations were retired; absent on legacy grants. */
    directStart: Type.Optional(Type.Literal(true)),
  },
  strict,
);
export type TaskPrGrant = Static<typeof TaskPrGrant>;

export const TaskPrStatus = Type.Object({
  grant: TaskPrGrant,
  blocked: Type.Optional(Type.String()),
  history: Type.Array(
    Type.Object({
      event: Type.Union([Type.Literal("bound"), Type.Literal("revoked")]),
      actor: Type.Literal("user"),
      at: Type.Integer(),
      reason: nonblank,
    }),
  ),
});
export type TaskPrStatus = Static<typeof TaskPrStatus>;

export const TaskPrActivity = Type.Object({
  at: Type.Integer(),
  actor: Type.String(),
  event: Type.String(),
  reason: Type.String(),
  reference: Type.Optional(Type.String()),
});
export type TaskPrActivity = Static<typeof TaskPrActivity>;
export const TaskPrRecord = Type.Object({
  status: Type.Union([TaskPrStatus, Type.Null()]),
  activity: Type.Array(TaskPrActivity),
  reserved: Type.Boolean(),
});
export type TaskPrRecord = Static<typeof TaskPrRecord>;

const suggestion = Type.Optional(Type.Union([Type.Literal("ask"), level]));
/** The subject of a `card-start` approval. */
export const CardStartSubject = Type.Object(
  {
    cardId: Type.String({ minLength: 1 }),
    target: CardStartTarget,
    scope: Type.Optional(TaskPrScope),
    taskPrStart: Type.Optional(Type.Literal(true)),
    suggestion,
    prChoice: Type.Optional(Type.Object({ version, level }, strict)),
    /** The model of the new chat, when the user changed it on approval. */
    model: Type.Optional(ModelRef),
  },
  { additionalProperties: false },
);
export type CardStartSubject = Static<typeof CardStartSubject>;

/** spore-bridge's card tools. Cards and blockers are always of the calling agent's project. */
const CardIds = Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 });

export const BridgeAddCardRequest = Type.Object(
  {
    title: Title,
    body: Type.Optional(Body),
    labels: Type.Optional(Labels),
    due: Type.Optional(DueDate),
    model: Type.Optional(ModelRef),
    column: Type.Optional(CardColumn),
    /** Card ids. */
    blockedBy: Type.Optional(CardIds),
  },
  { additionalProperties: false },
);
export type BridgeAddCardRequest = Static<typeof BridgeAddCardRequest>;

export const BridgeUpdateCardRequest = Type.Object(
  {
    title: Type.Optional(Title),
    body: Type.Optional(Body),
    labels: Type.Optional(Labels),
    due: Type.Optional(Type.Union([DueDate, Type.Null()])),
    model: Type.Optional(Type.Union([ModelRef, Type.Null()])),
    column: Type.Optional(CardColumn),
    /** Card ids; replaces the list. */
    blockedBy: Type.Optional(CardIds),
  },
  { additionalProperties: false },
);
export type BridgeUpdateCardRequest = Static<typeof BridgeUpdateCardRequest>;

export const BridgeStartCardRequest = Type.Object(
  {
    target: CardStartTarget,
    reason: Type.String({ minLength: 1, maxLength: 4_000 }),
    description: Type.Optional(TaskPrScope.properties.description),
    companionIds: Type.Optional(TaskPrScope.properties.companionIds),
    suggestion,
  },
  { additionalProperties: false },
);
export type BridgeStartCardRequest = Static<typeof BridgeStartCardRequest>;

/** What `kanban_list_cards` gets: the project's cards, and its active workspaces as start targets. */
export const BridgeCardList = Type.Object({
  cards: Type.Array(Card),
  workspaces: Type.Array(
    Type.Object({ id: Type.String(), name: Type.String(), current: Type.Boolean() }),
  ),
});
export type BridgeCardList = Static<typeof BridgeCardList>;

/** The only event of topic `kanban:board`: every card, on subscribe and after every change. */
export const BoardEvent = Type.Object({ type: Type.Literal("board"), cards: Type.Array(Card) });
export type BoardEvent = Static<typeof BoardEvent>;
