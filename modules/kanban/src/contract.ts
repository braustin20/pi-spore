import type { WorkspaceReservation } from "@pi-spore/mod-workspaces/server";
import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type {
  Approval,
  BridgeStartCardRequest,
  Card,
  CardAuthor,
  CardColumn,
  CreateCardRequest,
  CreateWorkspaceResponse,
  UpdateCardRequest,
  Workspace,
} from "@pi-spore/shared";

/**
 * Cards for other modules. `workChanged` is the seam for automatic moves: the pipelines module calls it
 * with `review` when a pipeline passes, the PR module with `review` when a PR opens and `done` when it merges.
 */
export interface Cards {
  /** The cards started from this workspace. */
  forWorkspace(workspaceId: string): Card[];
  /**
   * Moves every card started from this workspace to `column`, unless it is there already, and records `reason` in
   * its history. A manual move stays until the next call.
   */
  workChanged(workspaceId: string, column: CardColumn, reason: string): void;
  /** Cards in board order, as `GET /api/kanban/cards` lists them. */
  list(filter: { projectId?: string; label?: string; column?: CardColumn }): Card[];
  /** Throws a 404 ApiError for an unknown card. */
  get(id: string): Card;
  /** Adds a card as `POST /api/kanban/cards` does, made by `by`. */
  create(request: CreateCardRequest, by: CardAuthor): Promise<Card>;
  /** Changes a card as `PATCH` does, and moves it to `column` if given, as changed by `by`. */
  update(
    id: string,
    request: UpdateCardRequest & { column?: CardColumn },
    by: CardAuthor,
  ): Promise<Card>;
  /**
   * Files a `card-start` approval on Home for the calling agent. Checks the card and target first: the
   * card must be in the agent's project, and an existing target must be an active workspace of that project.
   */
  requestStart(caller: BridgeCaller, cardId: string, request: BridgeStartCardRequest): Approval;
}

/** The caller owns the reservation and joins the card and delivery transaction. */
export interface IsolatedStart extends WorkspaceReservation {
  projectId: string;
  base: string;
  model: string;
  origin: string;
  prepare(create: () => Promise<CreateWorkspaceResponse>): Promise<Workspace>;
  complete(chatId: string, deliveryId: string): void;
}

export const IsolatedStartKey = defineInterface<
  (cardId: string, start: IsolatedStart) => Promise<void>
>("kanban", "start-isolated");

export const BoardChangesKey = defineInterface<(listener: () => void) => void>(
  "kanban",
  "board-changes",
);

export const CardsKey = defineInterface<Cards>("kanban", "cards");
