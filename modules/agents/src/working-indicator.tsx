import { Spinner, SporeLogo } from "@pi-spore/ui";
import { useEffect, useState } from "react";

export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function WorkingIndicator({
  label,
  since,
  compacting,
}: {
  label: string;
  since: number;
  compacting?: boolean;
}) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1_000);
    return () => clearInterval(timer);
  }, []);
  const time = elapsed(Date.now() - since);
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-full border border-line bg-panel/90 px-3 py-1.5 text-sm text-accent-strong shadow-sm backdrop-blur-md">
      {compacting ? (
        <Spinner className="size-3 border-accent-strong border-t-transparent" />
      ) : (
        <SporeLogo working className="size-4" />
      )}
      <span role="status" aria-live="polite" className="truncate" title={label}>
        {label}
      </span>
      <span className="shrink-0 font-mono text-xs text-muted">{time}</span>
    </div>
  );
}
