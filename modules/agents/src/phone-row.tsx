import { Button, Menu, MenuItem } from "@pi-spore/ui";
import { ChevronDown } from "lucide-react";
import {
  type ChatBarProps,
  group,
  HINTS,
  ICONS,
  isWorking,
  label,
  newChats,
  SR_LABELS,
} from "./chats.js";

export function PhoneChatPicker({ workspaceId, chats, selected }: ChatBarProps) {
  return (
    <Menu
      trigger={
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Chats: ${label(selected)}`}
          className="min-w-11 flex-1 justify-start text-sm text-fg"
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
            href={`#/workspaces/${workspaceId}/chats/${chat.id}`}
            current={chat.id === selected.id}
            title={`${label(chat)}. ${HINTS[kind]}`}
          >
            <Icon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{label(chat)}</span>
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
      {newChats(planner).map((item) => (
        <MenuItem
          key={item.label}
          onSelect={() => onNew(item.kind, item.fork)}
          disabled={!canStart}
        >
          {planner ? (
            <span className="flex flex-col">
              {item.label}
              <span className="text-xs text-muted">{item.hint}</span>
            </span>
          ) : (
            item.label
          )}
        </MenuItem>
      ))}
      <MenuItem onSelect={() => onClose(selected)} disabled={isWorking(selected)}>
        Close this chat
      </MenuItem>
    </>
  );
}
