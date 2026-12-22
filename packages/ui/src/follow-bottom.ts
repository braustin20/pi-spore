import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";

type Geometry = { height: number; top: number };

// Growth can arrive before the scroll event for a return to the old bottom.
function returnedToPreviousBottom(
  box: HTMLDivElement,
  previous: Geometry | undefined,
  phone: boolean,
  tolerance: number,
): boolean {
  if (!phone || !previous || box.scrollTop === previous.top) return false;
  return box.scrollTop + box.clientHeight >= previous.height - tolerance;
}

/**
 * Keeps a scrolling list at its bottom. Put `ref` and `onScroll` on the list's box.
 * Follow new output only while the reader is already at the bottom. Phones allow only rounding at the bottom;
 * desktop keeps an 80 px tolerance. `toBottom` moves the reader down, for example when they send a message.
 */
export function useFollowBottom(phone = false): {
  ref: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  /** Recheck after a disclosure toggle without treating its height change as new output. */
  onDetailsToggle: () => void;
  /** Go to the bottom on the next render, and follow from there. */
  toBottom: () => void;
} {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastGeometry = useRef<Geometry | undefined>(undefined);
  const tolerance = phone ? 1 : 80;
  const onScroll = () => {
    const box = ref.current;
    if (!box) return;
    const height = box.scrollHeight;
    const top = box.scrollTop;
    const previous = lastGeometry.current;
    const contentGrowth =
      phone && previous && height > previous.height && top === previous.top && stick.current;
    if (!contentGrowth) {
      stick.current =
        top + box.clientHeight >= height - tolerance ||
        returnedToPreviousBottom(box, previous, phone, tolerance);
    }
    lastGeometry.current = { height, top };
  };
  const onDetailsToggle = () => {
    // A disclosure is a reader action, not output growth; clear the growth history first.
    lastGeometry.current = undefined;
    onScroll();
  };
  const follow = useCallback(() => {
    const box = ref.current;
    if (!box) return;
    const height = box.scrollHeight;
    const top = box.scrollTop;
    const atBottom = top + box.clientHeight >= height - tolerance;
    const previous = lastGeometry.current;
    // A render can precede the scroll event, so check for a reader move before writing.
    if (phone && previous && previous.top !== top) {
      stick.current = atBottom || returnedToPreviousBottom(box, previous, phone, tolerance);
    }
    if (!stick.current || (phone && atBottom)) {
      lastGeometry.current = { height, top };
      return;
    }
    box.scrollTop = height;
    lastGeometry.current = { height: box.scrollHeight, top: box.scrollTop };
  }, [phone, tolerance]);
  useLayoutEffect(follow);
  // Content can grow without a render of the list's owner, such as a panel fed by its own store.
  useEffect(() => {
    const box = ref.current;
    const content = box?.firstElementChild;
    if (!box || !content) return;
    const observer = new ResizeObserver(follow);
    observer.observe(content);
    return () => observer.disconnect();
  }, [follow]);
  const toBottom = () => {
    stick.current = true;
    lastGeometry.current = undefined;
  };
  return { ref, onScroll, onDetailsToggle, toBottom };
}
