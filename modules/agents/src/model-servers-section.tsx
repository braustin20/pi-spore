import { type ModelServerStatus, useApi, useSettingsModels } from "@pi-spore/module-api";
import type { TrustedModelServer } from "@pi-spore/shared";
import { Button, Notice, Panel, PanelHeader, useConfirm } from "@pi-spore/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { AddModelServer } from "./add-model-server.js";
import { errorText, removeModelServer, trustModelServer } from "./model-server-api.js";

export function ModelServersSection() {
  const api = useApi();
  const {
    picker: { servers, serverError },
    reload,
  } = useSettingsModels();
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);

  async function trust(config: TrustedModelServer) {
    setSaving(true);
    try {
      await trustModelServer(api, config);
      setAdding(false);
    } finally {
      await reload();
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
        {serverError && (
          <Notice tone="fail">
            {serverError} <Button onClick={reload}>Retry</Button>
          </Notice>
        )}
        {!servers && !serverError && <p className="m-0 text-sm text-muted">Loading…</p>}
        {adding && <AddModelServer busy={saving} cancel={() => setAdding(false)} trust={trust} />}
        {servers?.map((server) => (
          <ServerRow key={server.name} server={server} />
        ))}
      </div>
    </Panel>
  );
}

function ServerRow({ server }: { server: ModelServerStatus }) {
  const api = useApi();
  const { picker, reload } = useSettingsModels();
  const { confirm, dialog } = useConfirm();
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string>();
  const { name, endpoint, checking, freshness, lastKnown } = server;

  async function remove() {
    const yes = await confirm({
      title: "Remove model server?",
      message: `This stops trusted access to ${name} at ${endpoint}. It does not reassign chats, roles, defaults or routes.`,
      confirmLabel: "Remove server",
      tone: "danger",
    });
    if (!yes) return;
    setRemoving(true);
    setError(undefined);
    try {
      await removeModelServer(api, name);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      await reload();
      setRemoving(false);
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
        {checking ? "Checking…" : freshness}
      </span>
      {server.error && (
        <Notice tone="warn" className="md:col-span-full">
          {server.error}
          {lastKnown && " Last-known models can’t be selected."}
        </Notice>
      )}
      {error && (
        <Notice tone="fail" className="md:col-span-full">
          {error}
        </Notice>
      )}
      <div className="flex justify-between gap-2 md:col-start-3 md:row-start-1">
        <Button disabled={removing || picker.loading} onClick={() => picker.refresh(name)}>
          {server.error ? "Retry" : "Refresh"}
        </Button>
        <Button variant="danger" disabled={removing || checking} onClick={remove}>
          Remove
        </Button>
      </div>
    </div>
  );
}
