import { Button, Dialog, ListRow, Menu, SectionLabel, usePhone } from "@pi-spore/ui";
import { ChevronDown, ChevronRight, Ellipsis, Plus, X } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { type ChatBarProps, group, hint, isWorking, label, NEW_CHATS } from "./chats.js";

type ActionsRef = RefObject<HTMLButtonElement | null>;

export function ChatMenu({
  children,
  trigger,
}: {
  children: ReactNode;
  trigger?: ActionsRef | undefined;
}) {
  return (
    <Menu
      align="end"
      tooltip={usePhone() ? undefined : "Chat actions"}
      trigger={
        <Button ref={trigger} variant="ghost" size="icon-sm" aria-label="Chat actions">
          <Ellipsis />
        </Button>
      }
    >
      {children}
    </Menu>
  );
}

export function PhoneSheet({
  title,
  children,
  returnFocus,
}: {
  title: string;
  children: ReactNode;
  returnFocus?: ActionsRef;
}) {
  return (
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-x-0 top-[var(--app-top,0px)] z-50 flex h-[var(--app-height,100dvh)] items-end bg-bg/75 pt-[env(safe-area-inset-top)]">
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (returnFocus?.current) {
              event.preventDefault();
              returnFocus.current.focus();
            }
          }}
          className="flex max-h-[90%] w-full flex-col rounded-t-2xl border border-line bg-panel pt-3 pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))]"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-line">
            <Dialog.Title className="m-0 px-3 py-3 text-base font-semibold">{title}</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="ghost" size="icon" aria-label="Close">
                <X />
              </Button>
            </Dialog.Close>
          </div>
          <div className="overflow-y-auto overscroll-contain text-sm [overflow-wrap:anywhere]">
            {children}
          </div>
        </Dialog.Content>
      </Dialog.Overlay>
    </Dialog.Portal>
  );
}

const descriptions = {
  worker: "Active",
  side: "Side chat · Read-only",
  stage: "Pipeline stage",
  older: "Earlier · Read-only",
};

export function PhoneChatPicker({
  bar,
  name,
  status,
  destinations,
}: {
  bar: ChatBarProps;
  name: string;
  status: ReactNode;
  destinations: ReactNode;
}) {
  const { href, chats, selected, planner, canStart, onNew } = bar;
  const identity = `${name} · ${planner ? "Project Agent" : "Workspace"}`;
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <button
          type="button"
          className="flex min-h-11 w-full cursor-pointer items-center gap-1 rounded-lg text-left hover:bg-raised focus-visible:-outline-offset-2"
        >
          <span className="sr-only">Switch conversation: </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1 text-xs font-normal text-muted">
              <span className="truncate">{identity}</span>
              {status}
            </span>
            <span className="block truncate text-sm font-semibold">{label(selected)}</span>
          </span>
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted" />
        </button>
      </Dialog.Trigger>
      <PhoneSheet title="Switch conversation">
        <SectionLabel className="px-3 pb-1 pt-4">{identity}</SectionLabel>
        <nav aria-label="Chats">
          {chats.map((chat) => {
            const viewing = chat.id === selected.id;
            return (
              <Dialog.Close key={chat.id} asChild>
                <ListRow
                  href={`${href}/chats/${encodeURIComponent(chat.id)}`}
                  selected={viewing}
                  title={hint(chat)}
                  className="flex min-h-14 items-center gap-2"
                >
                  <span className="min-w-0 flex-1">
                    <bdi>{label(chat)}</bdi>
                    <span className="block text-xs text-muted">
                      {descriptions[group(chat)]}
                      {isWorking(chat) && " · Working"}
                    </span>
                  </span>
                  {viewing ? (
                    <span className="text-accent-strong">Viewing</span>
                  ) : (
                    <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
                  )}
                </ListRow>
              </Dialog.Close>
            );
          })}
        </nav>
        {NEW_CHATS.map((item) =>
          planner && item.kind === "side" ? null : (
            <Dialog.Close key={item.label} asChild>
              <Button
                variant="ghost"
                className="w-full justify-start px-3 text-fg"
                disabled={!canStart}
                onClick={() => onNew(item.kind, item.fork)}
              >
                <Plus aria-hidden="true" /> {item.label}
              </Button>
            </Dialog.Close>
          ),
        )}
        {destinations}
      </PhoneSheet>
    </Dialog.Root>
  );
}
