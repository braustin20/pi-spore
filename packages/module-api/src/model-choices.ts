import {
  ModelChoices,
  ModelList,
  type ModelServerFailure,
  ModelServerList,
  ModelServerView,
  parse,
} from "@pi-spore/shared";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { ApiRequestError } from "./errors.js";
import { useApi } from "./web-context.js";

export const modelServersPath = "agents/model-servers";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const failures: Record<ModelServerFailure, string> = {
  key: "Could not read a valid desktop key file.",
  network: "Could not reach the model server.",
  timeout: "List request timed out.",
  http: "List request failed. Check the API base URL and access.",
  oversized: "The model list was too large.",
  invalid: "The server returned an invalid model list.",
};

function status(
  { config, lastSuccess, failure, stale }: ModelServerView,
  checking: boolean,
  rejection: string | undefined,
) {
  const error = rejection ?? (failure && failures[failure.reason]);
  const count = lastSuccess?.ids.length;
  const time =
    lastSuccess &&
    new Date(lastSuccess.at).toLocaleString(undefined, {
      dateStyle: "short",
      timeStyle: "short",
    });
  return {
    name: config.name,
    endpoint: config.endpoint,
    checking,
    error,
    lastKnown: error && lastSuccess && time ? { ids: lastSuccess.ids, time } : undefined,
    freshness: !lastSuccess
      ? "Never updated"
      : error
        ? `${count} last known · ${time}`
        : `${count} ${count === 1 ? "model" : "models"} · ${stale ? "Stale" : "Updated"} ${time}`,
  };
}

export type ModelServerStatus = ReturnType<typeof status>;

export function useModelChoices({
  enabled = true,
  chatPath,
  model,
  settings = false,
}: {
  enabled?: boolean;
  chatPath?: string;
  model?: string;
  settings?: boolean;
} = {}) {
  const api = useApi();
  const [list, setList] = useState<
    ModelChoices & { thinkingLevels?: ModelList["thinkingLevels"] }
  >();
  const [servers, setServers] = useState<ModelServerView[]>();
  const [error, setError] = useState<string>();
  const [serverError, setServerError] = useState<string>();
  const [rejected, setRejected] = useState<Map<string, string>>();
  const [checking, setChecking] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const pending = useRef<Promise<PromiseSettledResult<void>[]>>(undefined);

  const load = useCallback(
    async (action: "mount" | "open" | "reload" | { force: string }) => {
      const request = ++latest.current;
      const current = () => request === latest.current;
      setLoading(true);
      setServerError(undefined);
      const readServers = async () => {
        const body = await api.get(modelServersPath);
        const { servers } = parse(ModelServerList, body, "model servers");
        if (current()) setServers(servers);
        return servers;
      };
      try {
        // Reopening during a forced refresh must not replace its result with a pre-refresh read.
        if (pending.current) await pending.current;
        if (!current()) return;
        let names: string[] = [];
        if (typeof action === "object") {
          names = [action.force];
        } else if (action !== "mount" || settings) {
          const views = await readServers();
          if (!current()) return;
          if (action === "open") names = views.filter((s) => s.stale).map((s) => s.config.name);
        }
        setRejected(undefined);
        if (names.length) {
          setChecking(names);
          pending.current = Promise.allSettled(
            names.map(async (name) => {
              const path = `${modelServersPath}/${encodeURIComponent(name)}/refresh`;
              const body = await api.send("POST", path, { force: typeof action === "object" });
              parse(ModelServerView, body, "model server");
            }),
          );
          const results = await pending.current;
          pending.current = undefined;
          if (!current()) return;
          const errors = new Map<string, string>();
          names.forEach((name, i) => {
            const result = results[i];
            if (result?.status !== "rejected") return;
            const reason = result.reason;
            errors.set(
              name,
              (reason instanceof ApiRequestError && reason.message) ||
                "Could not refresh this server.",
            );
          });
          setRejected(errors);
          await readServers();
        }
      } catch (caught) {
        if (!current()) return;
        setServers(undefined);
        setServerError(message(caught));
      }
      if (!current()) return;
      try {
        const body = await api.get(`${chatPath ?? "agents"}/models`);
        if (!current()) return;
        setList(chatPath ? parse(ModelList, body, "models") : parse(ModelChoices, body, "models"));
        setError(undefined);
      } catch (caught) {
        if (!current()) return;
        setList(undefined);
        setError(message(caught));
      } finally {
        if (current()) {
          setChecking([]);
          setLoading(false);
        }
      }
    },
    [api, chatPath, settings],
  );

  useEffect(() => {
    setList(undefined);
    setError(undefined);
    if (enabled) void load(chatPath && model !== undefined ? "open" : "mount");
    return () => {
      latest.current++;
    };
  }, [load, enabled, chatPath, model]);

  const open = () => load("open");
  const refresh = (force: string) => load({ force });
  const views = servers?.map((server) =>
    status(server, checking.includes(server.config.name), rejected?.get(server.config.name)),
  );
  const failed = new Set(views?.filter((server) => server.error).map((server) => server.name));
  const available =
    list && failed.size
      ? { ...list, models: list.models.filter((m) => !failed.has(m.provider)) }
      : list;
  return {
    list: available,
    error,
    unavailable: (ref: string) =>
      servers?.some(
        ({ config, selectableIds }) =>
          ref.startsWith(`${config.name}/`) &&
          (failed.has(config.name) ||
            checking.includes(config.name) ||
            !selectableIds.includes(ref.slice(config.name.length + 1))),
      ),
    reload: () => load("reload"),
    picker: { servers: views, open, refresh, serverError, loading, error },
  };
}

export const SettingsModelsContext = createContext<ReturnType<typeof useModelChoices> | undefined>(
  undefined,
);

export function useSettingsModels() {
  const models = useContext(SettingsModelsContext);
  if (!models) throw new Error("Missing Settings model list");
  return models;
}
