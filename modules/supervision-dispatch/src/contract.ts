import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";

export type DispatchResult =
  | { status: "held"; reason: string }
  | { status: "started"; workspaceId: string; chatId: string; deliveryId: string };

export interface DispatchPlan {
  projectId: string;
  versionId: string;
  activeLimit: number;
  state: "active" | "paused" | "ended";
  generation: number;
}

export interface DispatchSlot {
  ticket: number;
  state: "active" | "queued" | "waiting";
}

export interface DispatchAuthority {
  reference: string;
  versionId: string;
  cardId: string;
  generation: number;
  ticket: number;
  recheck(): void;
}

export interface MemberProgress {
  cardId: string;
  workspaceId?: string;
  chatId?: string;
  runId?: string;
  decisionId?: string;
  approvalId?: string;
  prNumber?: number;
  slot?: DispatchSlot;
  state: "active" | "queued" | "returning" | "ready" | "waiting" | "blocked" | "complete";
  reason: string;
}

export interface CurrentWork extends DispatchPlan {
  working: number;
  members: MemberProgress[];
  next: string[];
}

export interface SupervisionDispatch {
  requestApproval(
    caller: BridgeCaller,
    versionId: string,
    callKey: string,
  ): Promise<{ approvalId: string }>;
  currentWork(versionId: string): Promise<CurrentWork | undefined>;
  dispatch(reference: string): Promise<DispatchResult>;
  plan(versionId: string): DispatchPlan | undefined;
  slot(reference: string): DispatchSlot | undefined;
  release(reference: string, ticket: number): boolean;
  /** Keep FIFO position even when a return is temporarily ineligible. */
  queueReturn(reference: string, eligible: boolean): void;
  reacquire(reference: string): Promise<DispatchResult>;
  work(reference: string): { busy: boolean; pending: boolean } | undefined;
  wake(reference: string): void;
  /** Undefined for ordinary work. Recheck in the caller's transaction after any further awaits. */
  authority(workspaceId: string, chatId: string): Promise<DispatchAuthority | undefined>;
}

export const SupervisionDispatchKey = defineInterface<SupervisionDispatch>(
  "supervision-dispatch",
  "dispatch",
);
