import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type { Approval, OpenWorkspacePrRequest, PlanCoverage, PrState } from "@pi-spore/shared";

export interface CachedPr {
  number: number;
  state: PrState;
  stale: boolean;
  checkedAt: number;
}

export type CachedPrReader = (workspaceId: string) => CachedPr | undefined;

export interface DeclinedPr {
  workspaceId: string;
  approvalId: string;
  agentId: string;
  /** Only runs started strictly later can count. */
  declinedAt: number;
  base: string;
  line: string | null;
  headId: string | null;
}

/** What other modules set on the bridge. */
export interface Bridge {
  setCachedPrReader(read: CachedPrReader): void;
  setPrDeclineReader(read: (workspaceId: string) => DeclinedPr | undefined): void;
  /** Only the requesting ordinary chat, with no new approval pending. Not consent to edit. */
  declinedPr(caller: BridgeCaller): Promise<DeclinedPr | undefined>;
  setCoverageReader(read: (caller: BridgeCaller) => Promise<PlanCoverage>): void;
  /**
   * Sets how `POST /api/bridge/workspace/pr` files a `workspace-pr` approval. The github-pr module sets it, so the
   * bridge does not depend on it. At most one requester; without one the route answers 422 `not_supported`.
   */
  setPrRequester(
    request: (caller: BridgeCaller, request: OpenWorkspacePrRequest) => Promise<Approval>,
  ): void;
}

export const BridgeKey = defineInterface<Bridge>("bridge", "bridge");
