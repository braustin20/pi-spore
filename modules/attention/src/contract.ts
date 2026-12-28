import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type {
  AnswerProjectQuestionRequest,
  Approval,
  AskProjectAgentRequest,
  AssignedReply,
  FileQuestionRequest,
  HomeNotice,
  PeerMessage,
  PeerReceipt,
  ProjectPeers,
  ProjectQuestionReceipt,
  Question,
  RoutinePlan,
  TaskPrProposalStatus,
  WorkspaceInquiry,
} from "@pi-spore/shared";
import type { Static, TSchema } from "typebox";

export interface OpenDecision {
  id: string;
  workspaceId: string;
  kind: "question" | "approval";
  approvalKind: string | null;
}

/** Questions agents file for the user, for the bridge module. */
export interface Questions {
  openDecisions(workspaceIds: ReadonlySet<string>): OpenDecision[];
  /** Direct Home questions and approvals only, inside the filing transaction. */
  onFiled(
    listener: (
      caller: BridgeCaller,
      kind: "question" | "approval" | "task-pr",
      id: string,
      pipelineRunId?: string,
    ) => void,
  ): void;
  /**
   * Files an open question from the calling agent. It shows on Home until the user answers it.
   * The caller checks that the request's `artifacts` exist; this only records their paths.
   */
  file(caller: BridgeCaller, request: FileQuestionRequest): Question;
}

export const QuestionsKey = defineInterface<Questions>("attention", "questions");

export interface ProjectCall {
  key: string;
  hash: string;
}

export const ProjectPeersKey = defineInterface<{
  list(caller: BridgeCaller): ProjectPeers;
  send(caller: BridgeCaller, message: PeerMessage, call: ProjectCall): PeerReceipt;
}>("attention", "project-peers");

export interface PlanConfirmation {
  cardId?: string;
  prompt: string;
  artifacts: RoutinePlan["artifacts"];
  revision: string;
  hashes: string[];
  task?: {
    approvalId: string;
    runId?: string;
    action: string;
    summary: string;
    runs: NonNullable<RoutinePlan["taskRuns"]>;
  };
}

export interface TaskPlan extends PlanConfirmation {
  task: NonNullable<PlanConfirmation["task"]>;
  id: string;
  agentId: string;
  decision: { homeId: string } | { plannerId: string };
}

export interface ProjectQuestions {
  setPlanChecks(checks: {
    current(caller: BridgeCaller, plan: PlanConfirmation): boolean;
    eligible(caller: BridgeCaller, cardId?: string): boolean;
    hashes(caller: BridgeCaller, artifacts: RoutinePlan["artifacts"]): Promise<string[]>;
  }): void;
  confirm(
    caller: BridgeCaller,
    plan: PlanConfirmation,
    call: ProjectCall,
    homeOnly?: boolean,
  ): ProjectQuestionReceipt;
  taskPlans(caller: BridgeCaller): TaskPlan[];
  failCancelled(isCancelled: (workspaceId: string) => boolean): void;
  setWorkerCheck(check: (caller: BridgeCaller, role: "planner" | "orchestrator") => void): void;
  inquire(
    caller: BridgeCaller,
    request: WorkspaceInquiry,
    call: ProjectCall,
  ): Promise<ProjectQuestionReceipt>;
  reply(
    caller: BridgeCaller,
    request: AssignedReply,
    call: ProjectCall,
    parent: boolean,
  ): Promise<ProjectQuestionReceipt>;
  replayAsk(call: ProjectCall): ProjectQuestionReceipt | undefined;
  ask(
    caller: BridgeCaller,
    plannerId: string,
    request: Exclude<AskProjectAgentRequest, { plan: RoutinePlan }>,
    call: ProjectCall,
  ): Promise<ProjectQuestionReceipt>;
  answer(
    caller: BridgeCaller,
    request: AnswerProjectQuestionRequest,
    call: ProjectCall,
  ): Promise<ProjectQuestionReceipt>;
}

export const ProjectQuestionsKey = defineInterface<ProjectQuestions>(
  "attention",
  "project-questions",
);

/** One kind of approval, registered by the module that owns the gate. */
export interface ApprovalKind<S extends TSchema = TSchema> {
  /** Such as `card-start`. */
  kind: string;
  /** Checks the subject when an approval is filed and when the user changes it on approve. */
  subject: S;
  /**
   * Carries out the approved request with the subject the user approved, which may differ from the filed one.
   * Returns what happened, for the asking agent. A throw leaves the approval open and answers the user with the
   * error. Return a commit callback to store evidence from this attempt in the decision transaction.
   */
  approve(
    subject: Static<S>,
    approval: Approval,
  ): Promise<string | { outcome: string; commit(): void }>;
  /**
   * Runs for an approve and for a decline, inside the transaction that stores the decision, with the decided
   * approval and its final subject. A throw rolls the decision back, so the approval stays open and the user gets
   * the error. For a gate that must record the decision together with it. Not called for a kind no module handles.
   */
  decided?(subject: Static<S>, approval: Approval, approved: boolean): void;
}

/** Decision gates on Home. Only the user decides them, through the attention routes. */
export interface Approvals {
  setTaskPrHooks(hooks: {
    status(approvalId: string): TaskPrProposalStatus | undefined;
    beforeManual(approvalId: string): void;
  }): (
    approvalId: string,
    version: string,
    state: "approved" | "superseded",
    outcome: string,
  ) => void;
  register<S extends TSchema>(kind: ApprovalKind<S>): void;
  /** Open approvals and the last decision per workspace, for a returning gate owner. */
  current(kind: string): Approval[];
  /** Files an open approval for the calling agent. The kind must be registered; its schema checks the subject. */
  file<S extends TSchema>(
    caller: BridgeCaller,
    request: {
      kind: string;
      title: string;
      reason: string;
      subject: Static<S>;
      pipelineRunId?: string;
    },
    beforeNotify?: (approval: Approval) => void,
  ): Approval;
}

export const ApprovalsKey = defineInterface<Approvals>("attention", "approvals");

/** Reads the items one module adds to Home. Runs each time the inbox is built, so it returns what is true now. */
export type HomeSource = (
  projectNames: ReadonlyMap<string, string>,
) => HomeNotice[] | Promise<HomeNotice[]>;

/** Items from other modules on Home. A source has no state in attention: the module owns the condition. */
export interface HomeItems {
  /** `name` is the source's key in the inbox, such as `github-pr`. Registering a name twice throws. */
  register(name: string, source: HomeSource): void;
  /** Builds and pushes the inbox on the next tick. Call it when a source's items change. */
  changed(): void;
}

export const HomeItemsKey = defineInterface<HomeItems>("attention", "home-items");
