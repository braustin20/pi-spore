import { useApi } from "@pi-spore/module-api";
import { ChatTasksSnapshot, parse } from "@pi-spore/shared";
import { cn } from "@pi-spore/ui";
import { ArrowUpRight, ChevronRight, Circle, CircleCheck, CircleDot } from "lucide-react";
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";

const states = {
  pending: { Icon: Circle, label: "Pending", tone: "text-muted" },
  active: { Icon: CircleDot, label: "Active", tone: "text-run" },
  completed: { Icon: CircleCheck, label: "Done", tone: "text-ok" },
};

export function ChatChecklist({
  agentId,
  className,
  style,
}: {
  agentId: string;
  className: string;
  style: CSSProperties;
}) {
  const api = useApi();
  const [list, setList] = useState<ChatTasksSnapshot>();
  useEffect(
    () =>
      api.subscribe(`agent-tasks:${agentId}`, (raw) => {
        const next = parse(ChatTasksSnapshot, raw, "chat tasks");
        if (next.agentId === agentId) setList(next);
      }),
    [api, agentId],
  );

  const tasks = list?.tasks ?? [];
  const done = tasks.filter((task) => task.status === "completed").length;
  const phase = tasks.length === 0 ? "empty" : done === tasks.length ? "complete" : "unfinished";
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (phase === "complete" && body.current?.contains(document.activeElement))
      toggle.current?.focus();
    setExpanded(phase === "unfinished");
  }, [phase]);

  if (!list || !tasks.length) return null;
  const active = tasks.filter((task) => task.status === "active").length;
  return (
    <section
      aria-label="Chat tasks"
      className={`${className} my-2 flex max-h-[min(14rem,30%)] shrink-0 flex-col rounded-lg border border-line bg-panel text-[13px]`}
      style={style}
    >
      <button
        ref={toggle}
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-9 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-3 text-left hover:bg-raised focus-visible:-outline-offset-2 max-md:min-h-11"
      >
        <ChevronRight
          aria-hidden="true"
          className={cn("size-4 shrink-0 text-muted", expanded && "rotate-90")}
        />
        <span className="shrink-0 font-semibold">Tasks</span>
        <span aria-live="polite" aria-atomic="true" className="shrink-0 text-muted tabular-nums">
          {done}/{tasks.length} done
          {active > 0 && (expanded || !list.activity) && ` · ${active} active`}
        </span>
        {!expanded && list.activity && <span className="truncate text-muted">{list.activity}</span>}
      </button>
      {expanded && (
        <div
          ref={body}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: long checklists need keyboard scrolling even without links
          tabIndex={0}
          className="scroll-py-1 overflow-y-auto overscroll-contain border-t border-line px-3 py-1 focus-visible:-outline-offset-2 [scrollbar-width:thin]"
        >
          {list.activity && <p className="my-1 font-medium">{list.activity}</p>}
          <ol className="m-0 list-none p-0">
            {tasks.map(({ title, status, workspaceId }, index) => {
              const { Icon, label, tone } = states[status];
              return (
                <li
                  // biome-ignore lint/suspicious/noArrayIndexKey: tasks can repeat; don't reuse a focused link for another lane
                  key={`${workspaceId ?? ""}:${index}`}
                  className="flex items-baseline gap-2 py-1"
                >
                  <span className={`inline-flex w-18 shrink-0 items-center gap-1 text-xs ${tone}`}>
                    <Icon aria-hidden="true" className="size-3.5" /> {label}
                  </span>
                  <span className="min-w-0 flex-1">{title}</span>
                  {workspaceId && (
                    <a
                      href={`#/workspaces/${encodeURIComponent(workspaceId)}`}
                      aria-label={`Lane workspace: ${title}`}
                      className="inline-flex shrink-0 items-center gap-0.5 hover:underline max-md:-my-1 max-md:min-h-11"
                    >
                      Lane <ArrowUpRight aria-hidden="true" className="size-3.5" />
                    </a>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
