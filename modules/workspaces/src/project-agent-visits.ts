import { parse } from "@pi-spore/shared";
import { useMemo, useSyncExternalStore } from "react";
import Type from "typebox";

const STORAGE_KEY = "pi-spore.project-agents.visits";
const VisitList = Type.Array(Type.String({ minLength: 1 }));
const listeners = new Set<() => void>();

function readStored(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function parseStored(stored: string | null): string[] {
  if (stored === null) return [];
  try {
    return parse(VisitList, JSON.parse(stored), "Project Agent visits");
  } catch {
    return [];
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function useProjectAgentVisits(): readonly string[] {
  const stored = useSyncExternalStore(subscribe, readStored, readStored);
  return useMemo(() => parseStored(stored), [stored]);
}

export function recordProjectAgentVisit(projectId: string): void {
  const visits = parseStored(readStored());
  const next = [projectId, ...visits.filter((id) => id !== projectId)];
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    return;
  }
  notify();
}
