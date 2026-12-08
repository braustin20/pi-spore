import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

/**
 * Keeps a scrolling list at its bottom. Put `ref` and `onScroll` on the list's box.
 * Follow new output only while the reader is already at the bottom.
 * `toBottom` moves the reader down, for example when they send a message.
 */
export function useFollowBottom(): {
  ref: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  /** Go to the bottom on the next render, and follow from there. */
  toBottom: () => void;
} {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const onScroll = () => {
    const box = ref.current;
    if (box) stick.current = box.scrollTop + box.clientHeight >= box.scrollHeight - 80;
  };
  useLayoutEffect(() => {
    const box = ref.current;
    if (box && stick.current) box.scrollTop = box.scrollHeight;
  });
  // Content can grow without a render of the list's owner, such as a panel fed by its own store.
  useEffect(() => {
    const box = ref.current;
    const content = box?.firstElementChild;
    if (!box || !content) return;
    const observer = new ResizeObserver(() => {
      if (stick.current) box.scrollTop = box.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  const toBottom = () => {
    stick.current = true;
  };
  return { ref, onScroll, toBottom };
}
