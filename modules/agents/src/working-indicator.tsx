import { Spinner } from "@pi-spore/ui";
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
    <div className="flex min-w-0 flex-1 items-center gap-3 rounded-lg bg-bg/95 py-2 pl-1 text-xs text-muted backdrop-blur-md max-md:mx-1.5">
      {compacting ? (
        <Spinner className="size-3 border-accent-strong border-t-transparent" />
      ) : (
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-ok ring-4 ring-ok/10"
        />
      )}
      <span role="status" aria-live="polite" className="truncate" title={label}>
        {label}
      </span>
      <span className="ml-auto shrink-0 font-mono text-[11px]">{time}</span>
    </div>
  );
}
