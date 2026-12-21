import { Button, Menu, MenuItem } from "@pi-spore/ui";
import { ChevronDown } from "lucide-react";
import {
  type ChatBarProps,
  group,
  hint,
  ICONS,
  isWorking,
  label,
  NEW_CHATS,
  SR_LABELS,
} from "./chats.js";

export function PhoneChatPicker({ href, chats, selected, planner }: ChatBarProps) {
  return (
    <Menu
      trigger={
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Chats: ${label(selected)}`}
          className={
            planner
              ? "min-w-11 max-w-full bg-accent/20 text-sm text-accent-strong"
              : "min-w-11 flex-1 justify-start text-sm text-fg"
          }
        >
          <span className="min-w-0 truncate">{label(selected)}</span>
          <ChevronDown />
        </Button>
      }
    >
      {chats.map((chat) => {
        const kind = group(chat);
        const Icon = ICONS[kind];
        return (
          <MenuItem
            key={chat.id}
            href={`${href}/chats/${chat.id}`}
            current={chat.id === selected.id}
            title={`${label(chat)}. ${hint(chat)}`}
          >
            <Icon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{label(chat)}</span>
            {planner && chat.active && <span className="shrink-0 text-xs text-muted">Active</span>}
            {planner && chat.id === selected.id && (
              <span className="ml-auto text-accent-strong">Viewing</span>
            )}
            {kind !== "worker" && <span className="sr-only">{SR_LABELS[kind]}</span>}
          </MenuItem>
        );
      })}
    </Menu>
  );
}

/** Actions that have their own buttons in the desktop tab bar. */
export function PhoneChatItems({ selected, canStart, planner, onNew, onClose }: ChatBarProps) {
  return (
    <>
      {!planner &&
        NEW_CHATS.map((item) => (
          <MenuItem
            key={item.label}
            onSelect={() => onNew(item.kind, item.fork)}
            disabled={!canStart}
          >
            {item.label}
          </MenuItem>
        ))}
      <MenuItem onSelect={() => onClose(selected)} disabled={isWorking(selected)}>
        Close this chat
      </MenuItem>
    </>
  );
}
