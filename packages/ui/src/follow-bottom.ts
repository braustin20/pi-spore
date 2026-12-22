import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

type Geometry = { height: number; top: number; viewport: number };

/** Follow output at the bottom. Desktop allows an 80 px gap; phones allow only rounding. */
export function useFollowBottom(phone = false, output?: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const last = useRef<Geometry | undefined>(undefined);
  const scrolling = useRef(false);
  const travel = useRef(0);
  const [hidden, setHidden] = useState(false);
  const [away, setAway] = useState(false);

  const start = () => {
    scrolling.current = true;
  };

  const measure = useCallback(
    (cause: "output" | "scroll" | "details" | "jump") => {
      const box = ref.current;
      const content = box?.firstElementChild;
      if (!box || !(content instanceof HTMLElement)) return;
      if (cause === "details" || cause === "jump") content.style.minHeight = "";
      const height = box.scrollHeight;
      const viewport = box.clientHeight;
      if (!viewport) return;
      // Ignore rubber-band overscroll and the bounce back on touch screens.
      let top = Math.max(0, Math.min(box.scrollTop, height - viewport));
      const previous = last.current;
      const gap = height - viewport - top;
      const delta = previous ? top - previous.top : 0;
      const resized = previous && previous.viewport !== viewport;
      const clamped = previous && height < previous.height && gap <= 1;
      if (cause === "details" || resized || clamped || !phone) scrolling.current = false;
      // Growth can arrive before the scroll event for a return to the old bottom.
      const returned =
        phone && previous && !resized && delta > 0 && top + viewport >= previous.height - 1;
      const near = gap <= (phone ? 1 : 80) || !!returned;

      // A render can precede the scroll event. Count the move once, whichever arrives first.
      if (cause === "jump" || !phone) {
        travel.current = 0;
        setHidden(false);
      } else if (scrolling.current && delta) {
        travel.current = Math.max(0, travel.current + (hidden ? delta : -delta));
        if (near || travel.current >= (hidden ? 24 : viewport / 2)) {
          setHidden(!near && !hidden);
          travel.current = 0;
        }
      }

      if (cause === "jump") {
        stick.current = true;
      } else if (cause === "details") {
        stick.current = near && !hidden;
      } else if ((!previous && cause === "scroll") || (delta && !resized && !clamped)) {
        stick.current = near && (!hidden || scrolling.current);
      }
      if ((cause === "output" || cause === "jump") && stick.current && gap > 1) {
        scrolling.current = false;
        box.scrollTop = height;
        top = box.scrollTop;
      }
      last.current = { height, top, viewport };
      const away = height - viewport - top > 1;
      // Keep the scroll range before a taller viewport or shorter footer can clamp the reader.
      content.style.minHeight = away ? `calc(100% + ${height - viewport}px)` : "";
      setAway(away);
    },
    [phone, hidden],
  );

  const follow = useCallback(() => measure("output"), [measure]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow new output, not a render that shows the jump button.
  useLayoutEffect(follow, [follow, output]);
  // A panel can grow independently, and the keyboard can resize the list itself.
  useEffect(() => {
    const box = ref.current;
    const content = box?.firstElementChild;
    if (!box || !content) return;
    const observer = new ResizeObserver(follow);
    observer.observe(content, { box: "border-box" });
    observer.observe(box);
    return () => observer.disconnect();
  }, [follow]);

  return {
    ref,
    away,
    hidden: phone && hidden,
    events: {
      onTouchMove: start,
      onWheel: start,
      onKeyDown: ({ key }: { key: string }) => {
        if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(key))
          start();
      },
      onScrollEnd: () => {
        scrolling.current = false;
      },
      onScroll: () => measure("scroll"),
    },
    onDetailsToggle: () => measure("details"),
    toBottom: () => measure("jump"),
  };
}
