import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type {
  Approval,
  OpenWorkspacePrRequest,
  ProposeProviderRequest,
  ProviderProbe,
  PrState,
} from "@pi-spore/shared";

/**
 * Files a `provider-apply` approval for a manifest after its probe passed. It changes no
 * file: the user's approve on Home does. The bridge refuses read-only side chats and lane chats first.
 */
export interface ProviderProposer {
  propose(
    caller: BridgeCaller,
    request: ProposeProviderRequest,
  ): Promise<{ approval: Approval; probe: ProviderProbe }>;
}

export interface CachedPr {
  number: number;
  state: PrState;
  stale: boolean;
  checkedAt: number;
}

export type CachedPrReader = (workspaceId: string) => CachedPr | undefined;

/** What other modules set on the bridge. */
export interface Bridge {
  setCachedPrReader(read: CachedPrReader): void;
  /**
   * Sets how `POST /api/bridge/workspace/pr` files a `workspace-pr` approval. The github-pr module sets it, so the
   * bridge does not depend on it. At most one requester; without one the route answers 422 `not_supported`.
   */
  setPrRequester(
    request: (caller: BridgeCaller, request: OpenWorkspacePrRequest) => Promise<Approval>,
  ): void;
  /**
   * Sets who answers `POST /api/bridge/providers/proposals`. The providers module sets it, so the bridge does not
   * depend on it, and without that module the route answers 422 `not_supported`. At most one proposer.
   */
  setProviderProposer(proposer: ProviderProposer): void;
}

export const BridgeKey = defineInterface<Bridge>("bridge", "bridge");
