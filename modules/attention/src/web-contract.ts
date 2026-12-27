import { defineInterface } from "@pi-spore/module-api";
import type { Approval, HomeNotice, LinkedArtifact, PrReviewEvidence } from "@pi-spore/shared";
import type { ComponentType, ReactNode } from "react";

/** What an approval view gets on Home. `approve` may carry a changed subject, which the server checks again. */
export interface ApprovalViewProps {
  approval: Approval;
  busy: boolean;
  approve: (subject?: unknown) => void;
  decline: (note?: string) => void;
}

/** What a question's linked file opens. Another module sets it; without one the card shows the path as text. */
export type ArtifactLink = ComponentType<{ artifact: LinkedArtifact; children: ReactNode }>;

/**
 * Lets the module that owns an approval kind show it on Home with its own details and choices. A kind
 * with no view gets a plain one: its title, the reason, and approve or decline.
 */
export interface AttentionWeb {
  addNoticeView(source: string, view: ComponentType<{ item: HomeNotice }>): void;
  addApprovalView(kind: string, view: ComponentType<ApprovalViewProps>): void;
  /** The optional note for the agent that every approval view offers with Decline. */
  DeclineNote: ComponentType<{ note: string; onChange: (note: string) => void }>;
  /** Server-verified review and gate evidence shown separately from editable PR fields. */
  ReviewEvidence: ComponentType<{ evidence: PrReviewEvidence }>;
  setArtifactLink(component: ArtifactLink): void;
}

export const AttentionWebKey = defineInterface<AttentionWeb>("attention", "web");
