import { Button, Dialog, ListRow, Menu, SectionLabel, usePhone } from "@pi-spore/ui";
import { ChevronDown, ChevronRight, Ellipsis, X } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { agentName, type ChatBarProps, group, hint, isWorking, label, NEW_CHATS } from "./chats.js";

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
      <Dialog.Overlay className="fixed inset-x-0 top-[var(--app-top,0px)] z-50 flex h-[var(--app-height,100dvh)] items-end bg-bg/75 pt-[env(safe-area-inset-top)] md:items-center md:justify-center">
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (returnFocus?.current) {
              event.preventDefault();
              returnFocus.current.focus();
            }
          }}
          className="flex max-h-[90%] w-full flex-col rounded-t-2xl md:max-w-md md:rounded-2xl border border-line bg-panel pt-3 pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))]"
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

export function ConversationPicker({
  bar,
  name,
  status,
  branch,
  destinations,
}: {
  bar: ChatBarProps;
  name: string;
  status: ReactNode;
  branch: string | undefined;
  destinations: ReactNode;
}) {
  const { href, chats, selected, planner, canStart, onNew } = bar;
  const identity = `${name} · ${planner ? "Project Agent" : "Workspace"}`;
  const primary = group(selected) === "worker";
  const phone = usePhone();
  const title = primary && (!planner || phone) ? name : label(selected);
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <button
          type="button"
          title={`${identity} / ${label(selected)}`}
          aria-label={`Switch conversation: ${identity} / ${label(selected)}`}
          className="flex min-h-9 min-w-0 cursor-pointer items-center gap-1.5 rounded-lg text-left text-[13px] font-semibold hover:bg-raised focus-visible:-outline-offset-2 max-md:min-h-11 max-md:w-full max-md:text-sm"
        >
          <bdi className="truncate">{title}</bdi>
          <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
        </button>
      </Dialog.Trigger>
      <PhoneSheet title="Switch conversation">
        <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-4">
          <SectionLabel>{identity}</SectionLabel>
          <span className="max-w-[45%] shrink-0 truncate">{status}</span>
        </div>
        {branch && <p className="px-3 pb-2 font-mono text-xs text-muted">{branch}</p>}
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
                      {chat.kind === "stage" && ` · ${agentName(chat)}`}
                      {isWorking(chat) && " · Working"}
                      {chat.status === "failed" && <span className="text-fail"> · Failed</span>}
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
                className="w-full justify-start gap-2 px-3 text-fg md:h-10"
                title={planner ? "Start an empty Project Agent chat" : item.hint}
                disabled={!canStart}
                onClick={() => onNew(item.kind, item.fork)}
              >
                <item.icon aria-hidden="true" /> {item.label}
              </Button>
            </Dialog.Close>
          ),
        )}
        {destinations}
      </PhoneSheet>
    </Dialog.Root>
  );
}
