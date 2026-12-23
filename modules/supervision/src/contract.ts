import { defineInterface } from "@pi-spore/module-api";
import type {
  Project,
  ProposeSupervisionRequest,
  ReviewSupervisionRequest,
  SupervisionDraft,
  SupervisionReview,
} from "@pi-spore/shared";

export interface Supervision {
  /** The caller supplies the registered project, agent-scoped call key and request body hash. */
  propose(
    project: Project,
    call: { key: string; hash: string },
    request: ProposeSupervisionRequest,
  ): SupervisionDraft;
  review(project: Omit<Project, "traits">, request: ReviewSupervisionRequest): SupervisionReview;
  superseded(projectId: string, versionId: string): boolean;
}

export const SupervisionKey = defineInterface<Supervision>("supervision", "drafts");
