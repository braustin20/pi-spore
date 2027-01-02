import { ApiError } from "@pi-spore/module-api";
import type {
  Agent,
  AgentDialog,
  AgentModel,
  ChatMessage,
  ChildRun,
  ChildTranscript,
  ContextUsage,
  DialogAnswer,
  Workspace,
} from "@pi-spore/shared";
import type { DispatchQuestion, LaunchContext, ModelCall, Workbench } from "./contract.js";
import type { RoleDefaults } from "./launch.js";

export interface SessionHistory {
  messages: ChatMessage[];
  /** Stable prefix fingerprints for paged history. */
  branch: string[];
  /** Latest spore/auto router state on the active branch, separate from the selected model. */
  autoState?: unknown;
  model?: AgentModel;
  thinkingLevel?: string;
}

export interface Permission {
  requestId: string;
  toolId: string;
  choices: readonly { id: string; label: string }[];
}

export type Call = Omit<
  ModelCall,
  "agentId" | "workspaceId" | "role" | "kind" | "sessionFile" | "requestedModel"
>;

export type SessionEvent =
  | { kind: "started" }
  | {
      kind: "finished";
      outcome: "completed" | "failed" | "cancelled" | "unknown";
      /** Unconsumed entries remain queued for another run, even after cancellation. */
      retainsQueue?: boolean;
    }
  | { kind: "step" }
  | { kind: "stream"; message: ChatMessage }
  | { kind: "text"; chunk: string }
  | { kind: "message"; message: ChatMessage }
  | { kind: "historyEstablished" }
  | { kind: "toolStarted"; id: string; name: string; args: unknown }
  | { kind: "toolProgress"; id: string; partial: unknown }
  | { kind: "toolEnded"; id: string; failed: boolean; result: unknown }
  | { kind: "permission"; request: Permission; respond(choiceId: string): void }
  | { kind: "exit"; reason: string }
  | { kind: "queue"; steering: string[]; followUp: string[] }
  | { kind: "compacting"; since: number }
  | { kind: "compacted" | "display" }
  | { kind: "effort"; level: string }
  | { kind: "call"; call: Call }
  | { kind: "dialog"; dialog: AgentDialog; timeoutMs: number | undefined }
  | { kind: "notice"; level: string; message: string }
  | { kind: "helpers"; children: ChildRun[] }
  | { kind: "router"; text: string | undefined };

/** The optional original presentation preserves existing browser events, never lifecycle semantics. */
export type Emit = (event: SessionEvent, presentation?: Record<string, unknown>) => void;

export interface Launch {
  agent: Agent;
  workspace: Workspace;
  context: LaunchContext;
  defaults: RoleDefaults;
  resume?: string;
  fork?: string;
  bridgeToken?: string;
}

export interface SessionPrompt {
  workbench?: Workbench;
  text: string;
  images: readonly { type: "image"; data: string; mimeType: string }[];
  whileBusy: "steer" | "followUp";
}

export interface SessionState {
  ref: string;
  /** A new path, not yet written. Cleared by historyEstablished or a successful read. */
  reserved?: boolean;
  model?: AgentModel;
  thinkingLevel?: string;
  busy?: boolean;
}

/** Acceptance is unknown, not a definite refusal. */
export class PromptUnconfirmed extends Error {}

export interface Session {
  readonly alive: boolean;
  /** A session deadline can revoke the workbench before process cleanup finishes. */
  readonly signal?: AbortSignal;
  ready(workbench?: Workbench): Promise<SessionState>;
  /** Acceptance, not completion. Events, including requests, may arrive before this resolves. */
  prompt(prompt: SessionPrompt): Promise<"started" | "queued" | "handled">;
  cancel(): Promise<void>;
  /** Emits exit before resolving. */
  stop(reason?: "startup-failed"): Promise<void>;
}

interface SessionOperations {
  stats?(session: Session): Promise<ContextUsage | undefined>;
  answerDialog?(session: Session, answer: DialogAnswer): void;
  models?(session: Session): Promise<AgentModel[]>;
  levels?(session: Session): Promise<string[]>;
  syncCatalog?(session: Session, name: string): Promise<number>;
  select?(session: Session, provider: string, id: string, managed: boolean): Promise<AgentModel>;
  effort?(session: Session, level: string): Promise<void>;
  compact?(session: Session): Promise<void>;
  commands?(session: Session): Promise<{ name: string; description?: string; source: string }[]>;
  inspect?(session: Session, ids: string[]): Promise<ChildTranscript>;
}

type Capability = "bridge" | "mcp" | "fork" | "images" | "queue";

export interface Runtime {
  readonly id: string;
  readonly capabilities?: readonly Capability[];
  readonly operations?: Readonly<SessionOperations>;
  launch(input: Launch, emit: Emit): Promise<Session>;
  /** Reject incompatible references. Only a reserved, never written Pi session may return undefined. */
  history(
    ref: string,
    purpose: "read" | "page" | "resume" | "fork",
    reserved: boolean,
  ): Promise<SessionHistory | undefined>;
  roleDefaults?(role: string): Promise<RoleDefaults>;
  probe?(candidate?: string): Promise<AgentModel[]>;
  question?(dispatch: DispatchQuestion): Promise<string>;
  queueText?(text: string, images: number): string;
}

export function unsupported(runtime: Runtime, operation: string): never {
  throw new ApiError(
    409,
    "runtime_unsupported",
    `Runtime ${runtime.id} does not support ${operation}`,
  );
}

const operationLabels: Partial<Record<keyof SessionOperations, string>> = {
  levels: "effort levels",
  select: "model selection",
  syncCatalog: "trusted model servers",
  answerDialog: "dialog replies",
};

export function requireOperation<K extends keyof SessionOperations>(
  runtime: Runtime,
  key: K,
): NonNullable<SessionOperations[K]> {
  return runtime.operations?.[key] ?? unsupported(runtime, operationLabels[key] ?? key);
}

export function requireCapability(runtime: Runtime, capability: Capability): void {
  if (!runtime.capabilities?.includes(capability)) unsupported(runtime, capability);
}
