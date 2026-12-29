import type { Context } from "hono";
import { ApiError } from "./errors.js";

/** The agent process a spore-bridge request comes from, known from its agent token. */
export interface BridgeCaller {
  agentId: string;
  workspaceId: string;
  /** A read-only chat: bridge routes that edit or run commands refuse it. */
  readOnly?: boolean;
  /** Permits read-only GET requests on non-bridge `/api/*` routes; mutating routes still require the user token. */
  readApi?: boolean;
  /** Recheck a short-lived grant at dispatch, including before replaying a receipt. */
  requireCurrent?(): void;
  /** Lifetime of work owned by this prompt, independent of any HTTP request. */
  promptSignal?: AbortSignal;
}

/**
 * Tokens for agent processes. Each process gets its own; it is valid on bridge routes (`/api/bridge/`) and names
 * that process's agent and workspace. Tokens with `readApi` may also call read-only `GET /api/*` routes. The user's
 * token never reaches an agent.
 */
export interface AgentTokens {
  issue(caller: BridgeCaller): string;
  /** Ends a token, for example when its process exits. */
  revoke(token: string): void;
}

/** The context key the server sets on bridge requests. */
export const BRIDGE_CALLER = "bridgeCaller";

/** The agent behind a bridge request. Throws a 401 outside bridge routes, where no agent token was checked. */
export function bridgeCaller(c: Context): BridgeCaller {
  const caller = c.get(BRIDGE_CALLER as never) as BridgeCaller | undefined;
  if (!caller) throw new ApiError(401, "unauthorized", "This route needs an agent token");
  caller.requireCurrent?.();
  return caller;
}
