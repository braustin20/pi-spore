/**
 * Kanban tools: agents list, read, add, change, and ask to start cards of their own project. The server
 * limits every call to that project; a start only files an approval for the user on Home.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import Type, { type Static } from "typebox";
import type { BridgeClient, BridgeEnv } from "./client.js";

/**
 * `{ type: "string", enum: [...] }`, the enum shape every model provider accepts; a union of literals becomes
 * `anyOf`, which some do not. Pi's own StringEnum returns another schema library's type.
 */
export function StringEnum<const T extends readonly string[]>(
  values: T,
  options: { description?: string } = {},
) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

export const DiagnosticNoteParam = Type.Object(
  {
    action: Type.String({
      minLength: 1,
      description: "Name of a completed nonmandatory local-only diagnostic action",
    }),
    category: StringEnum(["pre-existing", "environmental"] as const, {
      description: "Why this local diagnostic failure is unrelated to the change",
    }),
    evidence: Type.String({
      minLength: 1,
      maxLength: 4_000,
      description: "Concrete evidence showing the failure is unrelated to this change",
    }),
  },
  { additionalProperties: false },
);

export const ReviewAcceptanceFields = {
  explanation: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 4_000,
      description:
        "Concise explanation attributed to you when proceeding despite a reviewer revise verdict",
    }),
  ),
  diagnosticNotes: Type.Optional(
    Type.Array(DiagnosticNoteParam, {
      minItems: 1,
      description:
        "Evidence for each completed nonzero nonmandatory local-only diagnostic failure you are accepting",
    }),
  ),
};

const COLUMNS = ["backlog", "ready", "in-progress", "review", "done"] as const;

const Blocker = Type.Object({
  kind: Type.String(),
  id: Type.String(),
  title: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
  open: Type.Boolean(),
});

export const CardSchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
  body: Type.String(),
  labels: Type.Array(Type.String()),
  due: Type.Optional(Type.String()),
  column: Type.String(),
  workspaceId: Type.Optional(Type.String()),
  blockedBy: Type.Array(Blocker),
  blocked: Type.Boolean(),
});
export type CardSchema = Static<typeof CardSchema>;

export const CardAnswer = Type.Object({ card: CardSchema });
export const CardListAnswer = Type.Object({
  cards: Type.Array(CardSchema),
  workspaces: Type.Array(
    Type.Object({ id: Type.String(), name: Type.String(), current: Type.Boolean() }),
  ),
});
export const ApprovalAnswer = Type.Object({
  approval: Type.Object({ id: Type.String(), title: Type.String() }),
});

export const PushAnswer = Type.Object({ remote: Type.String(), line: Type.String() });

const text = (value: string) => [{ type: "text" as const, text: value }];

/** One line per card, with what an agent needs to link or start it. */
export function cardLine(card: CardSchema): string {
  const open = card.blockedBy.filter((blocker) => blocker.open);
  return [
    `${card.id}  [${card.column}]  ${card.title}`,
    card.labels.length > 0 ? `labels: ${card.labels.join(", ")}` : "",
    card.due ? `due ${card.due}` : "",
    open.length > 0
      ? `blocked by: ${open.map((blocker) => `${blocker.title ?? blocker.name} (${blocker.id})`).join(", ")}`
      : "",
    card.workspaceId ? `workspace ${card.workspaceId}` : "",
  ]
    .filter((part) => part !== "")
    .join("  ");
}

const Title = Type.String({ minLength: 1, maxLength: 200, description: "Short card title" });
const Body = Type.String({
  maxLength: 50_000,
  description: "Markdown notes: the goal, the steps, and how to check the work",
});
const Labels = Type.Array(Type.String({ minLength: 1, maxLength: 40 }), {
  maxItems: 20,
  description: "Labels, such as plan:<short name> for the cards of one plan",
});
const Due = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "A day, YYYY-MM-DD" });
const Model = Type.String({
  description: "provider/id; the model of the chat that work from this card starts",
});
const BlockedBy = Type.Array(Type.String({ minLength: 1 }), {
  maxItems: 50,
  description: "Ids of cards that must be done first",
});

export function registerCardTools(
  pi: ExtensionAPI,
  client: BridgeClient,
  env: BridgeEnv,
  evidenceKey?: string,
): void {
  const planner = env.chatKind === "planner" && !env.helper;
  pi.registerTool({
    name: "kanban_list_cards",
    label: "List cards",
    description:
      "List the kanban cards of this project, with their ids, columns, labels, and blockers, and the project's " +
      "active workspaces (the targets kanban_start_card can use). Call kanban_read_card for a card's notes.",
    promptSnippet: "List this project's kanban cards and active workspaces",
    parameters: Type.Object({
      label: Type.Optional(
        Type.String({ minLength: 1, description: "Only cards with this label" }),
      ),
      column: Type.Optional(StringEnum(COLUMNS, { description: "Only cards in this column" })),
    }),
    async execute(_toolCallId, params, signal) {
      const query = new URLSearchParams();
      if (params.label) query.set("label", params.label);
      if (params.column) query.set("column", params.column);
      const { cards, workspaces } = await client.call(CardListAnswer, `cards?${query}`, {
        ...(signal ? { signal } : {}),
      });
      const lines = [
        cards.length === 0 ? "No cards match." : `Cards (${cards.length}):`,
        ...cards.map(cardLine),
        "",
        "Active workspaces of this project:",
        ...workspaces.map(
          (workspace) =>
            `${workspace.id}  ${workspace.name}${workspace.current ? "  (this workspace)" : ""}`,
        ),
      ];
      return { content: text(lines.join("\n")), details: { count: cards.length } };
    },
  });

  // The list leaves out bodies, so a card that names other cards needs one read call per card.
  pi.registerTool({
    name: "kanban_read_card",
    label: "Read card",
    description: "Read one kanban card of this project: its title line and its full notes.",
    promptSnippet: "Read one card of this project with its full notes",
    parameters: Type.Object({ cardId: Type.String({ minLength: 1 }) }),
    async execute(_toolCallId, params, signal) {
      const { card } = await client.call(CardAnswer, `cards/${encodeURIComponent(params.cardId)}`, {
        ...(signal ? { signal } : {}),
      });
      const notes = card.body.trim();
      return {
        content: text(`${cardLine(card)}\n\n${notes === "" ? "The card has no notes." : notes}`),
        details: { cardId: card.id },
      };
    },
  });

  pi.registerTool({
    name: "kanban_add_card",
    label: "Add card",
    description:
      "Add a kanban card to this project. It goes to the end of its column (default backlog). The board shows " +
      "that you added it.",
    promptSnippet: "Add a kanban card to this project",
    promptGuidelines: [
      env.runRole === "coordinator"
        ? "Use kanban_add_card for follow-up work that is out of scope for the lanes, once per item, after kanban_list_cards."
        : "Use kanban_add_card and kanban_update_card only when the user asks for cards or card changes.",
      "When the user asks to turn a plan with phases into cards, call kanban_add_card once per phase, in order. Give every card the same label plan:<short name>, and set blockedBy of each phase to the id of the phase before it.",
    ],
    parameters: Type.Object({
      title: Title,
      body: Type.Optional(Body),
      labels: Type.Optional(Labels),
      due: Type.Optional(Due),
      model: Type.Optional(Model),
      column: Type.Optional(StringEnum(COLUMNS, { description: "Default: backlog" })),
      blockedBy: Type.Optional(BlockedBy),
    }),
    async execute(toolCallId, params, signal) {
      const { card } = await client.call(CardAnswer, "cards", {
        body: params,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return { content: text(`Added card ${cardLine(card)}`), details: { cardId: card.id } };
    },
  });

  // A run's coordinator lists and adds cards; the user changes and starts them.
  if (env.runRole === "coordinator") return;

  pi.registerTool({
    name: "kanban_update_card",
    label: "Change card",
    description:
      "Change a kanban card of this project: the fields given are replaced, blockedBy replaces the whole list, " +
      "column moves the card to the end of that column, and due or model null clears it.",
    promptSnippet: "Change or move a kanban card of this project",
    parameters: Type.Object({
      cardId: Type.String({ minLength: 1 }),
      title: Type.Optional(Title),
      body: Type.Optional(Body),
      labels: Type.Optional(Labels),
      due: Type.Optional(Type.Union([Due, Type.Null()])),
      model: Type.Optional(Type.Union([Model, Type.Null()])),
      column: Type.Optional(StringEnum(COLUMNS)),
      blockedBy: Type.Optional(BlockedBy),
    }),
    async execute(toolCallId, params, signal) {
      const { cardId, ...fields } = params;
      const { card } = await client.call(CardAnswer, `cards/${encodeURIComponent(cardId)}`, {
        body: fields,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return { content: text(`Changed card ${cardLine(card)}`), details: { cardId: card.id } };
    },
  });

  pi.registerTool({
    name: "kanban_start_card",
    label: "Ask to start card",
    description:
      "Ask the user to start work from a card of this project, then end your turn. Nothing starts until the " +
      "user approves on pi-spore's Home page; they may change the target or decline. The decision arrives as a " +
      "new user message. Target: an active workspace of this project by workspaceId (for related work, see " +
      "kanban_list_cards), a new coordinator run with run true, or a new workspace without workspaceId, with " +
      "isolation new (a new worktree or copy, the default), existing (an existing branch, given as line), or " +
      "in-place (the main checkout).",
    promptSnippet: "Ask the user to approve starting work from a card",
    promptGuidelines: [
      "Use kanban_start_card only when the user asks you to start a card. Call it alone, as the last tool call of your turn, then stop.",
    ],
    parameters: Type.Object({
      cardId: Type.String({ minLength: 1 }),
      reason: Type.String({
        minLength: 1,
        maxLength: 4_000,
        description: "Why this card, and why this target; the user reads it on Home",
      }),
      ...(planner && {
        description: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 50000,
            description:
              "Complete fixed task scope. Required for combined runs; otherwise defaults to reason.",
          }),
        ),
        companionIds: Type.Optional(
          Type.Array(Type.String({ minLength: 1 }), {
            maxItems: 50,
            uniqueItems: true,
            description:
              "All other cards of this project for one new run PR. Listing does not start them.",
          }),
        ),
        suggestion: Type.Optional(
          StringEnum(["ask", "open", "open-and-merge"], {
            description:
              "Optional PR suggestion only. Ask first stays selected. Only the user can delegate.",
          }),
        ),
      }),
      workspaceId: Type.Optional(
        Type.String({ minLength: 1, description: "An active workspace of this project" }),
      ),
      isolation: Type.Optional(
        StringEnum(["new", "existing", "in-place"] as const, {
          description: "For a new workspace only. Default: new",
        }),
      ),
      line: Type.Optional(
        Type.String({ minLength: 1, description: "Branch for isolation existing" }),
      ),
      base: Type.Optional(
        Type.String({ minLength: 1, description: "Branch a new worktree or run starts from" }),
      ),
      run: Type.Optional(
        Type.Boolean({
          description:
            "Start a new coordinator run instead of a workspace; base is the line it starts from",
        }),
      ),
    }),
    async execute(toolCallId, params, signal) {
      if (params.workspaceId && (params.isolation || params.line || params.base)) {
        throw new Error(
          "Give either workspaceId (an existing workspace) or isolation, line, and base (a new one), not both",
        );
      }
      if (params.run && (params.workspaceId || params.isolation || params.line)) {
        throw new Error(
          "Give run (a new run, with an optional base) or workspaceId, isolation, and line (a workspace), not both",
        );
      }
      const target = params.workspaceId
        ? { kind: "existing", workspaceId: params.workspaceId }
        : params.run
          ? { kind: "run", ...(params.base ? { base: params.base } : {}) }
          : {
              kind: "new",
              isolation: params.isolation ?? "new",
              ...(params.line ? { line: params.line } : {}),
              ...(params.base ? { base: params.base } : {}),
            };
      const { approval } = await client.call(
        ApprovalAnswer,
        `cards/${encodeURIComponent(params.cardId)}/start`,
        {
          body: {
            target,
            reason: params.reason,
            description: params.description,
            companionIds: params.companionIds,
            suggestion: params.suggestion,
          },
          ...(planner && evidenceKey && { evidenceKey }),
          receipt: toolCallId,
          ...(signal ? { signal } : {}),
        },
      );
      return {
        content: text(
          `The request is on the user's Home page (approval ${approval.id}: ${approval.title}). Stop now. ` +
            "The decision arrives as a new user message.",
        ),
        details: { approvalId: approval.id },
        terminate: true,
      };
    },
  });

  // Only the orchestrator chat ends card work with a PR. Side, stage, and run agents never ask for one.
  if (env.chatKind !== "worker" || env.runRole) return;

  pi.registerTool({
    name: "open_pr",
    label: "Ask to open the workspace's PR",
    description:
      "File one workspace PR request, then end your turn. The user decides on Home unless their task grant and exact review allow a Project Agent decision. " +
      "When proceeding despite a reviewer revise verdict or a completed nonmandatory local-only diagnostic failure, pass explanation and/or diagnosticNotes. " +
      "The decision arrives as a new user message.",
    promptSnippet: "Ask the user to open this workspace's PR when the work is done",
    promptGuidelines: [
      "After a decline, refile only by direction. Changed work needs independent review and gates on the final commit. Never push instead.",
      "Call open_pr alone, as the last tool call of your turn, then stop.",
    ],
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 256, description: "The PR title" }),
      body: Type.String({
        maxLength: 65_536,
        description: "The PR body: what changed, what was tested, what the user must decide",
      }),
      reviewRunId: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Exact pass covering the full PR diff when tasks share this workspace",
        }),
      ),
      ...ReviewAcceptanceFields,
    }),
    async execute(toolCallId, params, signal) {
      const { approval } = await client.call(ApprovalAnswer, "workspace/pr", {
        body: params,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: text(
          `The request is on the user's Home page (approval ${approval.id}: ${approval.title}). Stop now. ` +
            "The decision arrives as a new user message.",
        ),
        details: { approvalId: approval.id },
        terminate: true,
      };
    },
  });

  pi.registerTool({
    name: "push_line",
    label: "Push the workspace's branch",
    description:
      "Push fixes to this workspace's nondelegated PR. Never force. Delegated PRs require a reviewed user push in the PR tab.",
    promptSnippet: "Push this workspace's branch to its remote",
    parameters: Type.Object({}),
    async execute(toolCallId, _params, signal) {
      const { remote, line } = await client.call(PushAnswer, "workspace/push", {
        body: {},
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return { content: text(`Pushed ${line} to ${remote}.`), details: { remote, line } };
    },
  });
}
