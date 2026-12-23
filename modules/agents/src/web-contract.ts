import { defineInterface } from "@pi-spore/module-api";
import type { AgentDialog, ChatMessage } from "@pi-spore/shared";
import type { ComponentType, ReactNode } from "react";

export interface DialogAnswerFields {
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

/** Why a chat waits for the user: an open question, approval, or dialog. */
export type UserWait = "question" | "approval" | "dialog";

/** A React hook that returns the waits of all chats, keyed by chat id. */
export type UseUserWaits = () => ReadonlyMap<string, UserWait>;

/** A React hook that returns, for one chat, what to show under the reply that ends a run; undefined shows nothing. */
export type UseReplyFooter = (agentId: string) => ((message: ChatMessage) => ReactNode) | undefined;

export interface CurrentWorkExtension {
  topic(projectId: string): string;
  read(projectId: string): Promise<
    | {
        summary: ReactNode;
        details(refresh: () => Promise<void>): ReactNode;
      }
    | undefined
  >;
}

/** What the agents web module shares with other pages, so Home shows the same dialog cards as the chat. */
export interface AgentsWeb {
  ModelServersSection: ComponentType;
  setCurrentWork(extension: CurrentWorkExtension): void;
  /**
   * Adds (or replaces, by `id`) a component the chat page shows at the end of an active chat's scrolling list. It gets the chat's id. The attention
   * module uses it for the chat's open questions and approvals.
   */
  addChatPanel(id: string, panel: ComponentType<{ chatId: string }>): void;
  /** Sets the hook that tells which chats wait for the user, for the workspace list. The attention module sets it. */
  setUserWaits(hook: UseUserWaits): void;
  /** A hook that returns which chats wait for the user, from the hook `setUserWaits` set. The agent graph reads it. */
  useUserWaits: UseUserWaits;
  /** Sets the hook that gives the line under the reply that ends a run. The usage module sets it, for the call's stats. */
  setReplyFooter(hook: UseReplyFooter): void;
  /** The id of the chat the chat pane shows now, or undefined when no chat pane is on the page. */
  shownChat(): string | undefined;
  /**
   * Sets the component that renders a link to a Markdown file in a message (`.md`, `.markdown`). It gets the chat's workspace id and the
   * path as written. The artifacts module sets it, to open the file in its viewer. Without one the link stays plain.
   */
  setFileLink(
    component: ComponentType<{ workspaceId: string; path: string; children: ReactNode }>,
  ): void;
  DialogCard: ComponentType<{
    dialog: AgentDialog;
    onAnswer: (answer: DialogAnswerFields) => void;
  }>;
}

export const AgentsWebKey = defineInterface<AgentsWeb>("agents", "web");
