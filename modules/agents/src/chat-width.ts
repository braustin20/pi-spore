import { useEffect, useState } from "react";

const STORAGE_KEY = "pi-spore.chat-width";
const wide = { id: "wide", label: "Wide", limit: 1500 };
export const CHAT_WIDTHS = [
  { id: "full", label: "Full width", limit: undefined },
  wide,
  { id: "comfortable", label: "Comfortable", limit: 1100 },
  { id: "compact", label: "Compact", limit: 800 },
];

type ChatWidth = (typeof CHAT_WIDTHS)[number];

function readWidth(): ChatWidth {
  const stored = localStorage.getItem(STORAGE_KEY);
  if (stored === null) return wide;
  const width = CHAT_WIDTHS.find(({ id }) => id === stored);
  if (width) return width;
  console.warn(`pi-spore: unknown chat width "${stored}" in localStorage; using Wide`);
  return wide;
}

export function useChatWidth() {
  const [width, setWidth] = useState(readWidth);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) setWidth(readWidth());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const chooseWidth = (next: ChatWidth) => {
    localStorage.setItem(STORAGE_KEY, next.id);
    setWidth(next);
  };
  return { width, chooseWidth };
}
