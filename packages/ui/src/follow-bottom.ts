import {
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

type Position = { bottom: number; top: number };

/** Follow until the reader scrolls up. Proximity matters only on the way back. */
export function useFollowBottom(
  phone = false,
  output?: unknown,
  reading?: { top: number | undefined; hidden: boolean },
) {
  const restored = useRef(false);
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const last = useRef<Position | undefined>(undefined);
  const gesture = useRef<"pending" | "moving" | "scrollbar" | null>(null);
  const travel = useRef(0);
  const [hidden, setHidden] = useState(false);
  const [away, setAway] = useState(false);

  const start = () => {
    gesture.current ??= "pending";
  };

  const measure = useCallback(
    (action?: "details" | "jump" | "release") => {
      const box = ref.current;
      const content = box?.firstElementChild;
      if (!box || !(content instanceof HTMLElement)) return;
      if (action === "jump" || action === "details") {
        gesture.current = null;
        content.style.minHeight = "";
      }
      if (action === "jump") stick.current = true;
      const viewport = box.clientHeight;
      if (!viewport) return;
      // More than one scroll or resize can arrive before React paints the new visibility.
      let hide = reading?.hidden ?? hidden;
      if (reading && !restored.current) {
        restored.current = true;
        if (reading.top !== undefined) {
          stick.current = false;
          content.style.minHeight = `calc(100% + ${reading.top}px)`;
          box.scrollTop = reading.top;
        }
      }
      let bottom = box.scrollHeight - viewport;
      let top = Math.max(0, Math.min(box.scrollTop, bottom));
      const previous = last.current;
      // A render or resize can see a gesture before scroll does. Exclude layout clamps and bounce.
      const delta = gesture.current ? top - Math.min(previous?.top ?? bottom, bottom) : 0;
      if (action === "details") stick.current = bottom - top <= 1 && !hide;
      if (delta) {
        // Output may already have grown past the end the reader scrolled toward.
        const end = Math.min(previous?.bottom ?? bottom, bottom);
        stick.current = delta > 0 && end - top <= 80;
        if (gesture.current !== "scrollbar") gesture.current = stick.current ? null : "moving";
      }
      if (action === "release" && gesture.current !== "moving") gesture.current = null;

      if (stick.current || !phone) {
        travel.current = 0;
        hide = false;
      } else if (delta) {
        travel.current = Math.max(0, travel.current + (hide ? delta : -delta));
        if (travel.current >= (hide ? 24 : viewport / 2)) {
          hide = !hide;
          travel.current = 0;
        }
      }

      // Pinning under a held thumb would make the next downward step look like a reversal.
      const dragging = gesture.current === "scrollbar";
      if (stick.current && !dragging && (bottom - top > 1 || content.style.minHeight)) {
        content.style.minHeight = "";
        bottom = box.scrollHeight - viewport;
        box.scrollTop = bottom;
        top = box.scrollTop;
      }
      setHidden(hide);
      if (reading) {
        reading.top = stick.current ? undefined : top;
        reading.hidden = hide;
      }
      last.current = { bottom, top };
      const away = bottom - top > 1;
      // A paused reader can be at the temporary bottom while history is still loading.
      content.style.minHeight = !stick.current || dragging ? `calc(100% + ${bottom}px)` : "";
      setAway(away);
    },
    [phone, hidden, reading],
  );

  const release = () => {
    // Release may precede the first scroll event. Keep counting momentum if the drag moved.
    if (gesture.current) measure("release");
  };
  const releaseScrollbar = () => {
    if (gesture.current === "scrollbar") measure("release");
  };
  const follow = useCallback(() => measure(), [measure]);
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
      onTouchEnd: release,
      onTouchCancel: release,
      onWheel: ({ deltaY }: { deltaY: number }) => {
        if (deltaY < 0 || (deltaY > 0 && !stick.current)) start();
      },
      onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerType !== "mouse" || event.button !== 0) return;
        if (event.target === event.currentTarget) gesture.current = "scrollbar";
      },
      onPointerUp: releaseScrollbar,
      onPointerLeave: releaseScrollbar,
      onPointerCancel: releaseScrollbar,
      onKeyDown: ({ key, shiftKey }: { key: string; shiftKey: boolean }) => {
        const up = ["ArrowUp", "PageUp", "Home"].includes(key) || (key === " " && shiftKey);
        if (up || (!stick.current && ["ArrowDown", "PageDown", "End", " "].includes(key))) start();
      },
      onScrollEnd: () => {
        if (gesture.current !== "scrollbar") gesture.current = null;
      },
      onScroll: follow,
    },
    onDetailsToggle: () => measure("details"),
    toBottom: () => measure("jump"),
  };
}
