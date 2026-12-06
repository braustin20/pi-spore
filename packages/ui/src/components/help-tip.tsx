import { CircleHelp } from "lucide-react";
import { Popover } from "radix-ui";
import { type ReactNode, useId, useRef, useState } from "react";

/**
 * A help icon whose text opens on hover, keyboard focus, and click or tap. Built on Popover because a Radix Tooltip
 * does not open on tap.
 */
export function HelpTip({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  // The pointer type of the press in progress: a click focuses the button first, and that focus must not count as
  // keyboard focus, or the click would close what the focus just opened.
  const pressed = useRef<string | undefined>(undefined);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label={`Help: ${label}`}
          aria-describedby={open ? id : undefined}
          aria-controls={open ? id : undefined}
          // The trigger would announce a dialog, but this opens a tooltip and keeps focus here.
          aria-haspopup={false}
          className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded text-muted hover:text-fg max-md:size-11"
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse") setOpen(true);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") setOpen(false);
          }}
          onPointerDown={(event) => {
            pressed.current = event.pointerType;
          }}
          onPointerCancel={() => {
            pressed.current = undefined;
          }}
          onFocus={() => {
            if (pressed.current === undefined) setOpen(true);
          }}
          onBlur={() => {
            pressed.current = undefined;
            setOpen(false);
          }}
          onClick={(event) => {
            // Replaces the trigger's own toggle. A mouse click keeps open what the hover opened.
            event.preventDefault();
            const pointer = pressed.current;
            pressed.current = undefined;
            setOpen((was) => pointer === "mouse" || !was);
          }}
        >
          <CircleHelp aria-hidden="true" className="size-4" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          id={id}
          role="tooltip"
          sideOffset={6}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          className="z-50 max-w-72 rounded-md border border-line bg-raised px-2 py-1 text-xs font-normal tracking-normal whitespace-normal text-fg normal-case"
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
