import type { WorkspaceChat } from "@pi-spore/mod-workspaces/web";
import { type Agent, orderChats } from "@pi-spore/shared";
import { Button, Input } from "@pi-spore/ui";
import { Copy, Eye, History, MessageSquare, MessageSquarePlus, Workflow } from "lucide-react";
import { type FormEvent, useState } from "react";

export const label = (chat: Agent) => chat.title ?? "New chat";

const roles = {
  orchestrator: "Orchestrator",
  planner: "Project Agent",
  worker: "Worker",
  reviewer: "Reviewer",
  "adversarial-reviewer": "Adversarial reviewer",
};

export const agentName = (chat: Agent) => (chat.kind === "side" ? "Side chat" : roles[chat.role]);

const ICONS = { worker: MessageSquare, side: Eye, stage: Workflow, older: History } as const;

export const group = (chat: Agent) => {
  if (chat.kind === "side") return "side";
  if (chat.kind === "stage") return "stage";
  return chat.active ? "worker" : "older";
};

const HINTS = {
  worker: "Orchestrator chat: the one chat that can change files",
  side: "Side chat: read-only",
  stage: "Pipeline stage agent",
  older: "Older orchestrator chat: read-only history",
} as const;

export function hint(chat: Agent) {
  if (chat.role === "planner")
    return chat.active
      ? "Active Project Agent chat"
      : "Older Project Agent chat: read-only history";
  return HINTS[group(chat)];
}

/** A chat that runs or waits for a slot; it must be aborted or stopped before it can close. */
export const isWorking = (chat: Agent) => ["busy", "starting", "waiting"].includes(chat.status);

/** A workspace's chats for its list row. Older orchestrator chats stay in the picker only. */
export const rowChats = (chats: readonly Agent[]): WorkspaceChat[] =>
  orderChats(chats)
    .filter((chat) => group(chat) !== "older")
    .map((chat) => {
      const kind = group(chat);
      return {
        id: chat.id,
        label: label(chat),
        hint: hint(chat),
        icon: ICONS[kind],
        working: isWorking(chat),
      };
    });

/** The form that renames a chat. Escape or Cancel ends it without a change. */
export function TitleForm({
  chat,
  onRename,
  onDone,
}: {
  chat: Agent;
  onRename: (title: string) => Promise<void>;
  onDone: () => void;
}) {
  const [editing, setEditing] = useState(chat.title ?? "");
  const save = (event: FormEvent) => {
    event.preventDefault();
    const title = editing.trim();
    if (!title) return;
    void onRename(title).then(onDone);
  };
  return (
    <form onSubmit={save} className="flex w-full items-center gap-1.5 max-md:px-3">
      <span aria-hidden="true" className="hidden shrink-0 text-xs text-muted md:@xs:inline">
        Chat title
      </span>
      <Input
        value={editing}
        onChange={(event) => setEditing(event.target.value)}
        onKeyDown={(event) => event.key === "Escape" && onDone()}
        aria-label="Chat title"
        maxLength={120}
        className="min-w-0 max-w-80 flex-1"
        autoFocus
      />
      <Button size="sm" type="submit" disabled={!editing.trim()}>
        Save
      </Button>
      <Button size="sm" variant="ghost" onClick={onDone}>
        Cancel
      </Button>
    </form>
  );
}

export const NEW_CHATS = [
  {
    label: "New chat",
    icon: MessageSquarePlus,
    hint: "Start a fresh orchestrator chat. The current one stops and stays readable.",
    kind: "worker",
    fork: false,
  },
  {
    label: "Side chat",
    icon: Eye,
    hint: "A read-only chat next to the orchestrator, started empty.",
    kind: "side",
    fork: false,
  },
  {
    label: "Side chat with context",
    icon: Copy,
    hint: "A read-only chat that starts with a copy of the orchestrator chat's context.",
    kind: "side",
    fork: true,
  },
] as const;

export type ChatBarProps = {
  href: string;
  chats: readonly Agent[];
  selected: Agent;
  canStart: boolean;
  planner: boolean;
  onNew: (kind: "worker" | "side", fork: boolean) => void;
  onRename: (title: string) => Promise<void>;
  onClose: (chat: Agent) => void;
};
