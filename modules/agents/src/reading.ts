import type { useFollowBottom } from "@pi-spore/ui";
import { useLayoutEffect, useRef } from "react";
import type { ChatDraft } from "./composer.js";
import type { PageState } from "./page-state.js";

// Pin a character, not just the row: a reply may contain images or span many screens.
function firstText(row: HTMLElement, edge: number) {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    // A newly joined reply can lose its repeated speaker heading.
    if (!(node instanceof Text) || !node.length || node.parentElement?.closest("[data-speaker]"))
      continue;
    range.selectNodeContents(node);
    if (range.getBoundingClientRect().bottom <= edge) continue;
    let low = 0;
    let high = node.length;
    while (low + 1 < high) {
      const mid = (low + high) >> 1;
      range.setEnd(node, mid);
      if (range.getBoundingClientRect().bottom <= edge) low = mid;
      else high = mid;
    }
    range.setEnd(node, high);
    range.setStart(node, low);
    return range;
  }
}

function capture(box: HTMLElement) {
  const edge = box.getBoundingClientRect().top;
  const rows = box.querySelector("[data-transcript]")?.children;
  if (!rows) return;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((rows[mid]?.getBoundingClientRect().bottom ?? 0) > edge) high = mid;
    else low = mid + 1;
  }
  const row = rows[low];
  if (!(row instanceof HTMLElement)) return;
  const text = firstText(row, edge);
  const details = text?.startContainer.parentElement?.closest("details");
  const call = details?.dataset.call ?? details?.dataset.group ?? row.dataset.result;
  const top = (node: Element | Range) => node.getBoundingClientRect().top - edge;
  const rowTop = top(call && details ? details : row);
  const offset = text ? top(text) : rowTop;
  const scroll = box.scrollTop;
  return (prepend: boolean) => {
    if (!prepend && box.scrollTop !== scroll) return;
    let target: Element = row;
    const retained = text && !text.collapsed && row.contains(text.startContainer);
    if (!retained && call) {
      const item = box.querySelector<HTMLElement>(`[data-call="${CSS.escape(call)}"]`);
      const group = item?.parentElement?.closest("details");
      if (item) target = group && (!group.open || details?.dataset.group) ? group : item;
    }
    if (!target.isConnected) return;
    const rect = retained ? text : target;
    const y = retained ? offset : rowTop;
    const delta = rect.getBoundingClientRect().top - box.getBoundingClientRect().top - y;
    if (Math.abs(delta) >= 0.5) box.scrollTop += delta;
    if (
      prepend &&
      (document.activeElement === document.body ||
        document.activeElement?.hasAttribute("data-earlier"))
    ) {
      target.closest<HTMLElement>("[data-position]")?.focus({ preventScroll: true });
    }
  };
}

export function useReading(
  follow: ReturnType<typeof useFollowBottom>,
  state: PageState,
  draft: ChatDraft,
) {
  const anchor = useRef<ReturnType<typeof capture>>(undefined);
  const previous = useRef(state);
  const { ref, events } = follow;
  const sample = () => {
    const box = ref.current;
    anchor.current = box && draft.reading.top !== undefined ? capture(box) : undefined;
  };
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = state;
    if (!state.history) return;
    draft.resume = undefined;
    if (old.reset !== state.reset) {
      follow.toBottom();
    } else {
      const prepend = !!old.history && state.history.start < old.history.start;
      anchor.current?.(prepend);
      if (prepend) follow.onDetailsToggle();
    }
    sample();
  });
  useLayoutEffect(() => {
    const transcript = ref.current?.querySelector("[data-transcript]");
    if (!transcript || !state.history?.revision) return;
    const observer = new ResizeObserver(() => anchor.current?.(false));
    observer.observe(transcript);
    return () => observer.disconnect();
  }, [ref, state.history?.revision]);
  useLayoutEffect(
    () => () => {
      const { chat, history } = previous.current;
      if (history && draft.reading.top !== undefined)
        draft.resume = { history, messages: chat.messages };
    },
    [draft],
  );
  return {
    beforePrepend() {
      if (ref.current) anchor.current = capture(ref.current);
    },
    onScroll() {
      events.onScroll();
      sample();
    },
    onDetailsToggle() {
      follow.onDetailsToggle();
      sample();
    },
  };
}
