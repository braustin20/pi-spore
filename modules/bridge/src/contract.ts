import type { ProjectCall } from "@pi-spore/mod-attention/server";
import type { PrDecline, TaskPrEvidence } from "@pi-spore/mod-pipelines/server";
import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type {
  Approval,
  DecideTaskPr,
  OpenWorkspacePrRequest,
  PrState,
  ReadTaskPr,
  TaskPrPage,
  TaskPrProposalStatus,
} from "@pi-spore/shared";

export interface TaskPrTools {
  read(caller: BridgeCaller, input: ReadTaskPr): Promise<TaskPrPage>;
  decide(
    caller: BridgeCaller,
    input: DecideTaskPr,
    call: ProjectCall,
  ): Promise<TaskPrProposalStatus>;
}

export interface CachedPr {
  number: number;
  state: PrState;
  stale: boolean;
  checkedAt: number;
}

export type CachedPrReader = (workspaceId: string) => CachedPr | undefined;

export interface DeclinedPr extends PrDecline {
  headId: string | null;
}

/** What other modules set on the bridge. */
export interface Bridge {
  setTaskPrTools(tools: TaskPrTools): void;
  currentProofs(proofs: TaskPrEvidence["proofs"]): boolean;
  taskPrAttachments(
    evidence: Pick<TaskPrEvidence, "plans" | "grant" | "proofs">,
  ): Promise<Record<string, string>>;
  setCachedPrReader(read: CachedPrReader): void;
  setPrDeclineReader(read: (workspaceId: string) => DeclinedPr | undefined): void;
  /** Only the requesting ordinary chat, with no new approval pending. Not consent to edit. */
  declinedPr(caller: BridgeCaller): Promise<DeclinedPr | undefined>;
  /**
   * Sets how `POST /api/bridge/workspace/pr` files a `workspace-pr` approval. The github-pr module sets it, so the
   * bridge does not depend on it. At most one requester; without one the route answers 422 `not_supported`.
   */
  setPrRequester(
    request: (caller: BridgeCaller, request: OpenWorkspacePrRequest) => Promise<Approval>,
  ): void;
}

export const BridgeKey = defineInterface<Bridge>("bridge", "bridge");
