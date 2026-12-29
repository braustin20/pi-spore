import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type {
  Approval,
  BridgeStartCardRequest,
  Card,
  CardAuthor,
  CardColumn,
  CardStartSubject,
  CardStartTarget,
  CreateCardRequest,
  Project,
  TaskPrDecision,
  TaskPrDestination,
  TaskPrRecord,
  TaskPrScope,
  TaskPrSnapshot,
  TaskPrStatus,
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
  create(request: CreateCardRequest, by: CardAuthor, requireCurrent?: () => void): Promise<Card>;
  /** Changes a card as `PATCH` does, and moves it to `column` if given, as changed by `by`. */
  update(
    id: string,
    request: UpdateCardRequest & { column?: CardColumn },
    by: CardAuthor,
    requireCurrent?: () => void,
  ): Promise<Card>;
  /**
   * Files a `card-start` approval on Home for the calling agent. Checks the card and target first: the
   * card must be in the agent's project, and an existing target must be an active workspace of that project.
   */
  requestStart(
    caller: BridgeCaller,
    cardId: string,
    request: BridgeStartCardRequest,
    scope?: TaskPrScope,
  ): Approval;
}

export const CardsKey = defineInterface<Cards>("kanban", "cards");

export interface TaskPrGrants {
  /** Only for a verified planner filing and a typed user choice. No registration means Ask first. */
  setStartChecks(checks: {
    decision?(approval: Approval, subject: CardStartSubject): TaskPrDecision | undefined;
    publication?(workspaceId: string): Pick<TaskPrRecord, "activity" | "reserved">;
    /** Resolve again against the created checkout, including its actual branch and push remote. */
    resolve(
      project: Project,
      target: CardStartTarget,
      workspace?: Workspace,
    ): Promise<TaskPrDestination>;
  }): void;
  snapshot(approval: Approval, target: CardStartTarget): Promise<TaskPrSnapshot>;
  /** Local eligibility only. A grant is not evidence of a reviewed revision or permission to send it. */
  status(workspaceId: string): TaskPrStatus | undefined;
  changed(): void;
  onRevoke(listener: (workspaceId: string) => void): void;
}

export const TaskPrGrantsKey = defineInterface<TaskPrGrants>("kanban", "task-pr-grants");

export const DelegationsKey = defineInterface<{
  cardIds(workspaceId: string): string[];
  /** Inside the transaction that links the card and queues its brief. */
  onStart(listener: (workspaceId: string, agentId: string, cardId: string) => void): void;
}>("kanban", "delegations");
