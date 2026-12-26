import { Portal } from "radix-ui";
import { createContext, type ReactNode, useContext } from "react";

export const PhoneHeaderSlot = createContext<HTMLElement | null>(null);

/** Render once in a page to replace its registered title in the app bar. */
export function PhoneHeader({
  title,
  subtitle,
  actions,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  const slot = useContext(PhoneHeaderSlot);
  if (!slot) return null;
  return (
    <Portal.Root container={slot} className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <div className="max-md:truncate max-md:text-base max-md:font-semibold">{title}</div>
        {subtitle && <div className="truncate text-xs text-muted">{subtitle}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center">{actions}</div>}
    </Portal.Root>
  );
}
