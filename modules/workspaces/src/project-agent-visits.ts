import { parse } from "@pi-spore/shared";
import { useMemo, useSyncExternalStore } from "react";
import Type from "typebox";

const STORAGE_KEY = "pi-spore.project-agents.visits";
const EXTERNAL_KEY = "pi-spore.project-agents.external";
const VisitList = Type.Array(Type.String({ minLength: 1 }));
const listeners = new Set<() => void>();

function readStored(key = STORAGE_KEY): string | null {
  try {
    return window.localStorage.getItem(key);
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
    if (event.key === STORAGE_KEY || event.key === EXTERNAL_KEY || event.key === null) listener();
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

const readExternal = () => readStored(EXTERNAL_KEY);

export function useExternalVisit(): string | undefined {
  const stored = useSyncExternalStore(subscribe, readExternal, readExternal);
  if (stored === null) return undefined;
  try {
    return parse(Type.String(), JSON.parse(stored), "External agent visit");
  } catch {
    return "#/project-agents";
  }
}

export function recordExternalVisit(href: string): void {
  try {
    window.localStorage.setItem(EXTERNAL_KEY, JSON.stringify(href));
  } catch {
    return;
  }
  notify();
}

export function forgetExternalVisit(href: string): void {
  if (readExternal() === JSON.stringify(href)) recordExternalVisit("#/project-agents");
}

export function recordProjectAgentVisit(projectId: string): void {
  const visits = parseStored(readStored());
  const next = [projectId, ...visits.filter((id) => id !== projectId)];
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    window.localStorage.removeItem(EXTERNAL_KEY);
  } catch {
    return;
  }
  notify();
}
