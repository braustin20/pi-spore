import { defineInterface } from "@pi-spore/module-api";

export type DispatchResult =
  | { status: "held"; reason: string }
  | { status: "started"; workspaceId: string; chatId: string; deliveryId: string };

export interface SupervisionDispatch {
  dispatch(reference: string): Promise<DispatchResult>;
}

export const SupervisionDispatchKey = defineInterface<SupervisionDispatch>(
  "supervision-dispatch",
  "dispatch",
);
