import { defineInterface } from "@pi-spore/module-api";
import type {
  CorrectMemoryRequest,
  CreateMemoryRequest,
  ForgetMemoryRequest,
  MemoryList,
  MemoryNote,
  MemoryReceipt,
  MemoryScope,
} from "@pi-spore/shared";

export interface MemoryTarget {
  projectId: string;
  scope: MemoryScope;
  id: string;
}

export interface MemoryChange extends Omit<MemoryReceipt, "version"> {
  action: "create" | "correct" | "forget";
}

export interface Memory {
  list(projectId: string): Promise<MemoryList>;
  read(target: MemoryTarget): Promise<MemoryNote>;
  create(projectId: string, input: CreateMemoryRequest): Promise<MemoryReceipt>;
  correct(target: MemoryTarget, input: CorrectMemoryRequest): Promise<MemoryReceipt>;
  forget(target: MemoryTarget, input: ForgetMemoryRequest): Promise<MemoryReceipt>;
  onChange(listener: (change: MemoryChange) => void): void;
}

export const MemoryKey = defineInterface<Memory>("memory", "memory");
