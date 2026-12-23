import { Check, ChevronRight, Palette } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { cn } from "../cn.js";
import { setTheme, THEMES, useTheme } from "../themes.js";
import { Button } from "./button.js";

/** Four swatches of a theme. They sit inside the theme's own data-theme scope, so they show its real colors. */
function Swatches({ id }: { id: string }) {
  return (
    <span
      data-theme={id}
      aria-hidden="true"
      className="flex shrink-0 overflow-hidden rounded-md border border-line bg-bg"
    >
      <span className="size-4 bg-bg" />
      <span className="size-4 bg-panel" />
      <span className="size-4 bg-fg" />
      <span className="size-4 bg-accent" />
    </span>
  );
}

/** Lists the themes with a color preview. A choice applies at once and is remembered. */
export function ThemeMenu({ drawer = false }: { drawer?: boolean }) {
  const current = useTheme();
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        {drawer ? (
          <button
            type="button"
            className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 text-left font-medium hover:bg-raised"
          >
            <Palette className="size-5 shrink-0 text-muted" />
            Theme
            <span className="min-w-0 flex-1 text-right text-[13px] text-muted">
              {THEMES.find((theme) => theme.id === current)?.name}
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted" />
          </button>
        ) : (
          <Button variant="ghost" size="icon" aria-label="Theme">
            <Palette />
          </Button>
        )}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align={drawer ? "center" : "end"}
          collisionPadding={drawer ? 12 : 0}
          sideOffset={6}
          className={cn(
            "z-50 min-w-56 overflow-y-auto rounded-xl border border-line bg-panel p-1 text-sm text-fg",
            "max-h-[var(--radix-dropdown-menu-content-available-height)]",
            drawer &&
              "data-[side=top]:max-h-[calc(var(--radix-dropdown-menu-content-available-height)-env(safe-area-inset-top))] data-[side=bottom]:max-h-[calc(var(--radix-dropdown-menu-content-available-height)-env(safe-area-inset-bottom))]",
          )}
        >
          <DropdownMenu.Label className="px-2 py-1.5 text-[11px] font-semibold tracking-wider text-muted uppercase">
            Theme
          </DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={current} onValueChange={setTheme}>
            {THEMES.map((theme) => (
              <DropdownMenu.RadioItem
                key={theme.id}
                value={theme.id}
                className={cn(
                  "flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 data-[highlighted]:bg-raised",
                  drawer ? "min-h-11 focus-visible:-outline-offset-2" : "outline-none",
                )}
              >
                <Swatches id={theme.id} />
                <span className="flex-1">{theme.name}</span>
                <DropdownMenu.ItemIndicator>
                  <Check aria-hidden="true" className="size-4 text-accent-strong" />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
