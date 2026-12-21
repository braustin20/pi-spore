import { useApi } from "@pi-spore/module-api";
import { ModelServerList, ModelServerView, parse, type TrustedModelServer } from "@pi-spore/shared";
import { Button, Notice, Panel, PanelHeader, useConfirm } from "@pi-spore/ui";
import { Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AddModelServer } from "./add-model-server.js";
import {
  discoveryFailure,
  listModelServers,
  modelServersPath,
  refreshModelServer,
} from "./model-server-api.js";

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : String(caught));

export function ModelServersSection() {
  const api = useApi();
  const [servers, setServers] = useState<ModelServerView[]>();
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const latest = useRef<Promise<ModelServerList>>(undefined);
  const load = useCallback(async () => {
    const request = listModelServers(api);
    latest.current = request;
    try {
      const list = await request;
      if (latest.current !== request) return;
      setServers(list.servers);
      setError(undefined);
    } catch (caught) {
      if (latest.current !== request) return;
      setServers(undefined);
      setError(errorText(caught));
    }
  }, [api]);

  useEffect(() => {
    void load();
    return () => {
      latest.current = undefined;
    };
  }, [load]);

  async function trust(config: TrustedModelServer) {
    setSaving(true);
    try {
      parse(ModelServerView, await api.send("POST", modelServersPath, config), "model server");
      setAdding(false);
      await load();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Panel>
      <PanelHeader title="Model servers">
        {!adding && (
          <Button disabled={!servers || saving} onClick={() => setAdding(true)}>
            <Plus aria-hidden="true" /> Add server
          </Button>
        )}
      </PanelHeader>
      <div className="flex flex-col gap-3">
        {error && (
          <Notice tone="fail">
            Could not load model servers: {error} <Button onClick={load}>Retry</Button>
          </Notice>
        )}
        {!servers && !error && <p className="m-0 text-sm text-muted">Loading…</p>}
        {adding && <AddModelServer busy={saving} cancel={() => setAdding(false)} trust={trust} />}
        {servers?.map((server) => (
          <ServerRow key={server.config.name} server={server} reload={load} />
        ))}
      </div>
    </Panel>
  );
}

function freshness({ lastSuccess, stale, failure }: ModelServerView) {
  if (!lastSuccess) return "Never updated";
  const count = lastSuccess.ids.length;
  const time = new Date(lastSuccess.at).toLocaleString(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  });
  if (failure) return `${count} last known · ${time}`;
  return `${count} ${count === 1 ? "model" : "models"} · ${stale ? "Stale" : "Updated"} ${time}`;
}

function ServerRow({ server, reload }: { server: ModelServerView; reload: () => Promise<void> }) {
  const api = useApi();
  const { confirm, dialog } = useConfirm();
  const [busy, setBusy] = useState<"refresh" | "remove">();
  const [error, setError] = useState<string>();
  const {
    config: { name, endpoint },
    failure,
    lastSuccess,
  } = server;

  async function run(action: "refresh" | "remove") {
    if (action === "remove") {
      const yes = await confirm({
        title: "Remove model server?",
        message: `This stops trusted access to ${name} at ${endpoint}. It does not reassign chats, roles, defaults or routes.`,
        confirmLabel: "Remove server",
        tone: "danger",
      });
      if (!yes) return;
    }
    setBusy(action);
    setError(undefined);
    try {
      if (action === "refresh") {
        await refreshModelServer(api, name, true);
      } else {
        const path = `${modelServersPath}/${encodeURIComponent(name)}`;
        parse(ModelServerList, await api.send("DELETE", path), "model servers");
      }
      await reload();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <div className="grid items-center gap-2 text-sm [overflow-wrap:anywhere] md:grid-cols-[minmax(0,1fr)_auto_auto]">
      {dialog}
      <div className="flex min-w-0 flex-col gap-1 md:flex-row md:items-center md:gap-3">
        <code className="md:max-w-2/5 md:shrink-0">{name}</code>
        <span className="text-muted">{endpoint}</span>
      </div>
      <span aria-live="polite" className="text-muted">
        {busy === "refresh" ? "Checking…" : freshness(server)}
      </span>
      {failure && (
        <Notice tone="warn" className="md:col-span-full">
          {discoveryFailure[failure.reason]}
          {lastSuccess && " Last-known models can’t be selected."}
        </Notice>
      )}
      {error && (
        <Notice tone="fail" className="md:col-span-full">
          {error}
        </Notice>
      )}
      <div className="flex justify-between gap-2 md:col-start-3 md:row-start-1">
        <Button disabled={!!busy} onClick={() => run("refresh")}>
          {failure ? "Retry" : "Refresh"}
        </Button>
        <Button variant="danger" disabled={!!busy} onClick={() => run("remove")}>
          Remove
        </Button>
      </div>
    </div>
  );
}
