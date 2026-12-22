import { type ApiClient, ApiRequestError, useApi } from "@pi-spore/module-api";
import { useEffect, useState } from "react";

export function agentUnavailable(error: unknown): boolean {
  return error instanceof ApiRequestError && [401, 403, 404].includes(error.status);
}

export function useAgentRead<T>(
  load: ((api: ApiClient) => Promise<T>) | undefined,
  poll = false,
  refreshKey?: string,
) {
  const api = useApi();
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: navigation and successful sends trigger a fresh read.
  useEffect(() => {
    if (!load) return;
    let current = true;
    let pending = false;
    const read = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await load(api);
        if (!current) return;
        setData(result);
        setError(undefined);
        setUnavailable(false);
      } catch (caught) {
        if (!current) return;
        setError(caught instanceof Error ? caught.message : String(caught));
        if (agentUnavailable(caught)) {
          setUnavailable(true);
          setData(undefined);
        }
      } finally {
        pending = false;
      }
    };
    const refresh = () => {
      if (!document.hidden) void read();
    };
    void read();
    const timer = poll ? setInterval(refresh, 10_000) : undefined;
    if (poll) document.addEventListener("visibilitychange", refresh);
    return () => {
      current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [api, load, poll, refreshKey]);
  return { data, error, unavailable };
}
