import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type {
  AnswerProjectQuestionRequest,
  Approval,
  AskProjectAgentRequest,
  AssignedInquiry,
  AssignedReply,
  FileQuestionRequest,
  HomeNotice,
  ProjectQuestionReceipt,
  Question,
  WorkspaceInquiry,
} from "@pi-spore/shared";
import type { Static, TSchema } from "typebox";

export interface OpenDecision {
  id: string;
  workspaceId: string;
  kind: "question" | "approval";
  approvalKind: string | null;
  supervised?: { versionId: string; cardId: string; affected: string[] };
}

/** Questions agents file for the user, for the bridge module. */
export interface Questions {
  onDecisionChange(listener: () => void): void;
  openDecisions(workspaceIds: ReadonlySet<string>): OpenDecision[];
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

export interface Assignment {
  workspaceId: string;
  versionId: string;
  cardId: string;
  reference: string;
  grantHash: string;
}

export interface SupervisedMember {
  projectId: string;
  versionId: string;
  cardId: string;
}

export interface SupervisedIssue extends SupervisedMember {
  issueId: string;
}

export interface SupervisedDecision {
  id: string;
  state: Question["state"] | Approval["state"];
  answer?: string;
}

export const RECHECK_PUBLICATION = "Recheck after review";
export type ExceptionCause =
  | "authority"
  | "scope"
  | "failure"
  | "evidence"
  | "delivery"
  | "publication";

export interface ExceptionFact {
  cause: ExceptionCause;
  observed: boolean;
}

export interface DecisionImpact {
  workspaceId?: string;
  held: { id: string; title: string }[];
  continuing(): { id: string; title: string }[];
}

export interface Assignments {
  publicationDetail?(workspaceId: string): string | undefined;
  impact(member: SupervisedMember): Promise<() => DecisionImpact>;
  hold(issue: SupervisedIssue, affected: string[], fact?: ExceptionFact): void;
  ended(versionId: string): boolean;
  reserved(workspaceId: string): boolean;
  resolve(
    projectId: string,
    target: { workspaceId: string; newAsk?: true } | AssignedInquiry,
  ): Assignment | undefined;
  verify(
    assignment: Assignment,
    agentId: string,
    sendingToWorker: boolean,
    consultation?: string,
  ): Promise<() => void>;
}

export interface ProjectQuestions {
  setWorkerCheck(check: (caller: BridgeCaller, role: "planner" | "orchestrator") => void): void;
  setAssignments(owner: Assignments): void;
  consultation(reference: string): { requestId?: string; failed: boolean } | undefined;
  decision(issue: SupervisedIssue): SupervisedDecision | undefined;
  resolution(issue: SupervisedIssue):
    | {
        state: "needed" | "reported" | "unresolved";
        deliveryId: string;
        agentId: string;
        message: string;
        record(promptId: string, reply?: string): void;
      }
    | undefined;
  ensureDecision(
    issue: SupervisedIssue,
    source: { existingId: string } | { cause: ExceptionCause; detail?: string },
    beforeFile?: () => void,
  ): Promise<SupervisedDecision>;
  reconcile(): void;
  prepareDelivery(deliveryId: string, agentId: string): Promise<false | (() => boolean)>;
  inquire(
    caller: BridgeCaller,
    request: AssignedInquiry | WorkspaceInquiry,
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
    request: AskProjectAgentRequest,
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
   * error.
   */
  approve(subject: Static<S>, approval: Approval): Promise<string>;
  /**
   * Runs for an approve and for a decline, inside the transaction that stores the decision, with the decided
   * approval and its final subject. A throw rolls the decision back, so the approval stays open and the user gets
   * the error. For a gate that must record the decision together with it. Not called for a kind no module handles.
   */
  decided?(subject: Static<S>, approval: Approval, approved: boolean): void;
}

/** Decision gates on Home. Only the user decides them, through the attention routes. */
export interface Approvals {
  register<S extends TSchema>(kind: ApprovalKind<S>): void;
  /** Open approvals and the last decision per workspace, for a returning gate owner. */
  current(kind: string): Approval[];
  /** Files an open approval for the calling agent. The kind must be registered; its schema checks the subject. */
  file<S extends TSchema>(
    caller: BridgeCaller,
    request: { kind: string; title: string; reason: string; subject: Static<S> },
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
