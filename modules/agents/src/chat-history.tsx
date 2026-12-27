import { ApiRequestError, useApi } from "@pi-spore/module-api";
import type { ChatHistoryPage, ChatTurns, ChatWindow } from "@pi-spore/shared";
import { cn, type useFollowBottom } from "@pi-spore/ui";
import { type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

interface HistoryProps {
  agentId: string;
  history: ChatWindow;
  refresh: () => void;
}

const stale = (error: unknown) => error instanceof ApiRequestError && error.status === 409;

export function EarlierMessages({
  agentId,
  history,
  refresh,
  prepend,
}: HistoryProps & {
  prepend: (page: ChatHistoryPage) => void;
}) {
  const api = useApi();
  const [status, setStatus] = useState<"idle" | "loading" | "failed">("idle");
  const pending = useRef(false);
  useLayoutEffect(
    () => () => {
      pending.current = false;
    },
    [],
  );
  const load = async () => {
    if (pending.current || !history.before) return;
    pending.current = true;
    setStatus("loading");
    try {
      const page = (await api.get(
        `agents/${agentId}/history?before=${history.before}`,
      )) as ChatHistoryPage;
      if (!pending.current) return;
      prepend(page);
      setStatus("idle");
    } catch (error) {
      if (!pending.current) return;
      if (stale(error)) refresh();
      setStatus("failed");
    } finally {
      pending.current = false;
    }
  };
  return (
    <div className="mb-2 text-center text-[13px] text-muted">
      {status === "failed" && <p role="alert">Could not load earlier messages. Try again.</p>}
      <button
        data-earlier=""
        type="button"
        aria-disabled={status === "loading"}
        onClick={load}
        className="rounded-full border border-line px-3.5 py-1.5 leading-4 hover:bg-panel hover:text-fg max-md:min-h-11 max-md:px-[18px]"
      >
        {status === "loading" ? "Loading…" : "Show earlier messages"}
      </button>
    </div>
  );
}

function usePosition(ref: RefObject<HTMLDivElement | null>, history: ChatWindow) {
  const [position, setPosition] = useState(history.turnCount);
  const { turnCount, start } = history;
  // The first loaded row may continue a turn whose prompt is still outside the window.
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const users = Array.from(box.querySelectorAll<HTMLElement>("[data-turn]"));
    const first = users[0]?.dataset.position === String(start) ? 1 : 0;
    const track = () => {
      if (box.scrollHeight - box.scrollTop - box.clientHeight <= 1) return setPosition(turnCount);
      const edge = box.getBoundingClientRect().top + 12;
      const above = users.findLast((user) => user.getBoundingClientRect().top <= edge);
      setPosition(
        above ? Number(above.dataset.turn) : Math.max(1, turnCount - users.length + first),
      );
    };
    track();
    box.addEventListener("scroll", track);
    const observer = new ResizeObserver(track);
    observer.observe(box);
    if (box.firstElementChild) observer.observe(box.firstElementChild);
    return () => {
      box.removeEventListener("scroll", track);
      observer.disconnect();
    };
  }, [ref, turnCount, start]);
  return position;
}

// Marker offsets include compactions. Resolve the requested user ordinal lazily, never from raw prompt text.
function usePreview({ agentId, history, refresh }: HistoryProps, ordinal: number | undefined) {
  const api = useApi();
  const pages = useRef(new Map<number, Promise<ChatTurns>>());
  const [result, setResult] = useState<{ ordinal: number; text: string }>();
  const { revision, markerCount } = history;
  useEffect(() => {
    if (!ordinal) {
      setResult(undefined);
      return;
    }
    let cancelled = false;
    const load = async (turn: number) => {
      let start = Math.floor((turn - 1) / 100) * 100;
      while (start < markerCount && !cancelled) {
        let pending = pages.current.get(start);
        if (!pending) {
          const path = `agents/${agentId}/turns?revision=${revision}&start=${start}&limit=100`;
          pending = api.get(path) as Promise<ChatTurns>;
          pages.current.set(start, pending);
        }
        try {
          const page = await pending;
          if (cancelled) return;
          if (page.revision !== revision || !page.markers.length) return refresh();
          for (const marker of page.markers) {
            if (marker.type === "user" && marker.ordinal === turn) {
              setResult({ ordinal: turn, text: marker.excerpt || "Message without text" });
              return;
            }
          }
          // A cached partial page can predate a live append.
          start += page.markers.length;
        } catch (error) {
          pages.current.delete(start);
          if (cancelled) return;
          if (stale(error)) return refresh();
          setResult({ ordinal: turn, text: "Preview unavailable. Hover or focus again to retry." });
          return;
        }
      }
    };
    void load(ordinal);
    return () => {
      cancelled = true;
    };
  }, [api, agentId, ordinal, revision, markerCount, refresh]);
  return result?.ordinal === ordinal ? result?.text : undefined;
}

export function TurnRail({
  follow,
  ...props
}: HistoryProps & { follow: ReturnType<typeof useFollowBottom> }) {
  const rail = useRef<HTMLOListElement>(null);
  const id = useId();
  const { turnCount } = props.history;
  const current = usePosition(follow.ref, props.history);
  const [capacity, setCapacity] = useState(48);
  const [preview, show] = useState<number>();
  const text = usePreview(props, preview);
  useLayoutEffect(() => {
    const node = rail.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (node.clientHeight) setCapacity(Math.max(1, Math.floor(node.clientHeight / 10)));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!preview) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") show(undefined);
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [preview]);
  const count = Math.min(capacity, turnCount);
  const bucket = (ordinal: number) => Math.floor(((ordinal - 1) * count) / turnCount);
  return (
    <ol
      ref={rail}
      onMouseDown={(event) => event.preventDefault()}
      aria-label="User messages. Use up and down arrows to preview. Escape dismisses."
      aria-describedby={preview ? id : undefined}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: one tab stop for all previews
      tabIndex={0}
      className="absolute top-[8%] right-[9px] bottom-[calc(8%+var(--chat-clearance,0px))] flex w-[30px] cursor-default flex-col"
      onFocus={() => show(current)}
      onBlur={() => show(undefined)}
      onMouseLeave={() => show(undefined)}
      onWheel={(event) => {
        follow.events.onWheel(event);
        const box = follow.ref.current;
        if (box) box.scrollTop += event.deltaY;
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          show(
            Math.max(
              1,
              Math.min(turnCount, (preview ?? current) + (event.key === "ArrowUp" ? -1 : 1)),
            ),
          );
        }
      }}
    >
      {Array.from({ length: count }, (_, index) => {
        const here = bucket(current) === index;
        const over = preview && bucket(preview) === index;
        const turn = here ? current : Math.floor(((index + 0.5) * turnCount) / count) + 1;
        return (
          <li
            key={Math.ceil((index * turnCount) / count)}
            aria-current={here ? "location" : undefined}
            onMouseEnter={() => show(turn)}
            className="relative flex min-h-0 flex-1 items-center justify-end pr-1.5"
          >
            <span
              className={cn(
                here ? "h-0.5 w-4 bg-fg" : over ? "h-px w-[17px] bg-muted" : "h-px w-2 bg-muted/60",
              )}
            />
            {over && (
              <span
                id={id}
                role="tooltip"
                aria-live="polite"
                className="pointer-events-none absolute right-[30px] z-10 w-max max-w-[min(380px,60cqw)] rounded-[5px] bg-fg px-3 py-[7px] text-right text-[13px] leading-[1.4] text-bg shadow-sm [overflow-wrap:anywhere] after:absolute after:top-1/2 after:left-full after:-translate-y-1/2 after:border-5 after:border-transparent after:border-l-fg"
              >
                {text ?? "Loading…"}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
