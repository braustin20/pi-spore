import { defineInterface } from "@pi-spore/module-api";
import type {
  CorrectMemoryRequest,
  CreateMemoryRequest,
  ForgetMemoryRequest,
  KnowledgeDocument,
  KnowledgeDocumentRequest,
  KnowledgeNote,
  KnowledgeQuery,
  KnowledgeResult,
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

export interface MemoryDirection {
  key: string;
  source:
    | { kind: "request"; chatId: string; requestId: string }
    | { kind: "approval"; approvalId: string };
}

export interface MemoryLesson {
  key: string;
  source:
    | { kind: "report"; runId: string; turnId: string }
    | { kind: "planner"; chatId: string; citation: string; explanation: string };
}

export interface Memory {
  search(projectId: string, input: KnowledgeQuery): Promise<KnowledgeResult>;
  projectEvidence(
    projectId: string,
    query: string,
  ): Promise<{
    partial: boolean;
    matches: (
      | Pick<KnowledgeDocument, "kind" | "text" | "clipped">
      | Pick<KnowledgeNote, "kind" | "title" | "conditions" | "text" | "status" | "clipped">
    )[];
  }>;
  inspectDocument(projectId: string, input: KnowledgeDocumentRequest): Promise<KnowledgeDocument>;
  list(projectId: string): Promise<MemoryList>;
  read(target: MemoryTarget): Promise<MemoryNote>;
  /** A replacement passage for a prior recipient. Only a missing file means withdrawal. */
  passage(target: MemoryTarget): Promise<KnowledgeNote | undefined>;
  create(
    projectId: string,
    input: CreateMemoryRequest,
    operation?: MemoryDirection | MemoryLesson,
  ): Promise<MemoryReceipt>;
  correct(
    target: MemoryTarget,
    input: CorrectMemoryRequest,
    operation?: MemoryDirection,
  ): Promise<MemoryReceipt>;
  forget(
    target: MemoryTarget,
    input: ForgetMemoryRequest,
    operation?: MemoryDirection,
  ): Promise<MemoryReceipt>;
  onChange(listener: (change: MemoryChange) => void): void;
}

export const MemoryKey = defineInterface<Memory>("memory", "memory");
