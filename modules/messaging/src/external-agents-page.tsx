import {
  type ApiClient,
  SettingsModelsContext,
  useApi,
  useModelChoices,
} from "@pi-spore/module-api";
import { MessagingAssistant, MessagingAssistantList, ProjectList, parse } from "@pi-spore/shared";
import {
  Button,
  Checkbox,
  Chip,
  Field,
  Input,
  Notice,
  Page,
  PageHeader,
  Panel,
  PanelHeader,
  useConfirm,
} from "@pi-spore/ui";
import {
  type ComponentType,
  type PropsWithChildren,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const path = "messaging/assistants";

type Access = {
  assistants: MessagingAssistant[];
  projects: Map<string, string>;
};

async function loadAccess(api: ApiClient): Promise<Access> {
  const [list, registered] = await Promise.all([api.get(path), api.get("projects")]);
  const { assistants } = parse(MessagingAssistantList, list, "messaging assistants");
  const { projects } = parse(ProjectList, registered, "projects");
  const names = new Map<string, string>();
  for (const { id, name, slug } of projects) {
    const duplicate = projects.some((p) => p.id !== id && p.name === name);
    names.set(id, duplicate ? `${name} · ${slug}` : name);
  }
  return { assistants, projects: names };
}

const reveal = (node: HTMLElement | null) => node?.scrollIntoView({ block: "nearest" });

function AccessEditor({
  assistant,
  projects,
  Servers,
  busy,
  cancel,
  save,
}: {
  assistant: MessagingAssistant | null;
  projects: Access["projects"];
  Servers: ComponentType;
  busy: boolean;
  cancel: () => void;
  save: (label: string, projectIds: string[]) => void;
}) {
  const [name, setName] = useState(assistant?.label ?? "");
  const [selected, setSelected] = useState(
    () => new Set(assistant?.grants.map((grant) => grant.projectId)),
  );
  const [manage, setManage] = useState(false);
  const models = useModelChoices({ settings: true });
  const { servers, serverError } = models.picker;
  const projectIds = [...projects.keys()].filter((id) => selected.has(id));
  const granting = projectIds.some((id) => !assistant?.grants.some((g) => g.projectId === id));
  const label = name.trim();

  return (
    <Panel ref={reveal}>
      <PanelHeader title={assistant ? "Edit access" : "Add assistant"} />
      <div className="flex flex-col gap-4 text-sm">
        {assistant ? (
          <strong>
            <bdi>{assistant.label}</bdi> · {assistant.id}
          </strong>
        ) : (
          <Field label="Name">
            <Input
              value={name}
              maxLength={100}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
        )}
        <fieldset className="min-w-0" disabled={busy}>
          <legend className="mb-1 font-medium">Allowed projects</legend>
          <div className="flex flex-wrap gap-x-6 max-md:flex-col">
            {[...projects].map(([id, project]) => (
              <Checkbox
                key={id}
                className="min-h-8 max-md:min-h-11"
                label={project}
                checked={selected.has(id)}
                onChange={(event) => {
                  const next = new Set(selected);
                  if (event.target.checked) next.add(id);
                  else next.delete(id);
                  setSelected(next);
                }}
              />
            ))}
            {!projects.size && <a href="#/settings/projects">Add a project</a>}
          </div>
          {assistant && (
            <p className="m-0 text-muted">
              Saving replaces all access. Clear every project to end all grants. Restoring access
              starts a new conversation.
            </p>
          )}
        </fieldset>
        <p className="m-0">
          Questions can use paid model calls and share project facts from notes and docs without
          asking you first.
        </p>
        <div>
          <div className="flex flex-wrap items-center justify-between gap-1">
            <strong>Trusted model servers</strong>
            <Button
              variant="ghost"
              aria-expanded={manage}
              disabled={busy}
              onClick={() => setManage(!manage)}
            >
              {manage ? "Close server settings" : "Manage servers →"}
            </Button>
          </div>
          {serverError ? (
            <Notice tone="fail">
              Could not load trusted servers.{" "}
              <Button disabled={busy} onClick={models.reload}>
                Retry
              </Button>
            </Notice>
          ) : (
            <div className="text-muted">
              {servers ? servers.map((server) => server.name).join(", ") || "None" : "Loading…"}
            </div>
          )}
          <p className="mt-1 mb-0">
            Any allowed project lets <bdi>{label || "this assistant"}</bdi> request a refresh on all
            trusted servers. This can affect other projects.
          </p>
        </div>
        {manage && (
          <SettingsModelsContext value={models}>
            <Servers />
          </SettingsModelsContext>
        )}
        {!assistant && (
          <span className="text-muted">Transfer the credential file privately after setup.</span>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={busy} onClick={cancel}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || !label || (granting && (!servers || models.picker.loading))}
            onClick={() => save(label, projectIds)}
          >
            {assistant ? "Save access" : "Add assistant"}
          </Button>
        </div>
      </div>
    </Panel>
  );
}

export function ExternalAgentsPage({
  Servers,
  children,
}: PropsWithChildren<{ Servers: ComponentType }>) {
  const api = useApi();
  const { confirm, dialog } = useConfirm();
  const [access, setAccess] = useState<Access>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [enrolled, setEnrolled] = useState<string>();
  const [editing, setEditing] = useState<MessagingAssistant | null>();
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const request = ++latest.current;
    setAccess(undefined);
    setFailed(false);
    try {
      const result = await loadAccess(api);
      if (request === latest.current) setAccess(result);
    } catch {
      if (request === latest.current) setFailed(true);
    }
  }, [api]);
  useEffect(() => {
    void reload();
  }, [reload]);

  async function change(method: "POST" | "PUT" | "DELETE", url: string, body?: unknown) {
    setBusy(true);
    setUncertain(false);
    setEnrolled(undefined);
    try {
      const result = parse(MessagingAssistant, await api.send(method, url, body), "assistant");
      if (method === "POST") setEnrolled(result.id);
    } catch {
      setUncertain(true);
    }
    setEditing(undefined);
    await reload();
    setBusy(false);
  }

  async function revoke({ id, label }: MessagingAssistant) {
    const yes = await confirm({
      title: "Permanently revoke access?",
      message: `Revoke ${label} (${id})? This invalidates its credential and ends access to every project. This cannot be undone.`,
      confirmLabel: "Revoke permanently",
      tone: "danger",
    });
    if (yes) await change("DELETE", `${path}/${encodeURIComponent(id)}`);
  }

  return (
    <Page className="[overflow-wrap:anywhere]">
      {dialog}
      <PageHeader title="External agents" above={<a href="#/settings">Settings</a>}>
        {editing === undefined && access && (
          <Button variant="primary" disabled={busy} onClick={() => setEditing(null)}>
            + Add assistant
          </Button>
        )}
      </PageHeader>
      <p className="text-sm text-muted">
        Enrollment is for Tailscale only. With loopback enabled, all local clients share replies for
        every project without setup. They can trigger paid answers, disclose private project context
        and refresh trusted model servers.
      </p>
      {uncertain && (
        <Notice tone="fail">
          Could not confirm the change. Check current access before trying again.
        </Notice>
      )}
      {failed ? (
        <Notice tone="fail">
          Could not load access. <Button onClick={reload}>Retry</Button>
        </Notice>
      ) : !access ? (
        <p className="text-muted">Loading…</p>
      ) : (
        <>
          {!access.assistants.length && editing === undefined && (
            <p className="text-muted">No assistants enrolled.</p>
          )}
          {access.assistants.map((assistant) => {
            const { id, label, grants, revokedAt } = assistant;
            const revoked = revokedAt !== null;
            const active = grants.some((g) => access.projects.has(g.projectId));
            const disabled = busy || editing !== undefined;
            const allowed = grants.map(
              ({ projectId }) => access.projects.get(projectId) ?? `Unavailable · ${projectId}`,
            );
            return (
              <Panel
                key={id}
                ref={id === enrolled ? reveal : undefined}
                className="flex gap-3 text-sm max-md:flex-col md:items-center"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center justify-between gap-3">
                    <strong>
                      <bdi>{label}</bdi>
                    </strong>
                    <Chip tone={active ? "ok" : "neutral"}>
                      {revoked ? "Revoked" : active ? "Active" : "Enrolled"}
                    </Chip>
                  </div>
                  <div className="text-xs text-muted">{id}</div>
                  {!revoked && <div>{allowed.join(", ") || "No allowed projects"}</div>}
                  {!revoked && (
                    <details open={id === enrolled} className="text-muted">
                      <summary className="cursor-pointer">Private credential file</summary>
                      Transfer <code>{assistant.credentialFile}</code> only to <bdi>{label}</bdi>{" "}
                      over an authenticated, encrypted channel. Keep the folder private (0700) and
                      the file owner-only (0600). Never paste its contents into chat.
                    </details>
                  )}
                </div>
                {!revoked && (
                  <div className="flex flex-wrap justify-between gap-2 md:flex-col">
                    <Button disabled={disabled} onClick={() => setEditing(assistant)}>
                      Edit access
                    </Button>
                    <Button variant="danger" disabled={disabled} onClick={() => revoke(assistant)}>
                      Revoke
                    </Button>
                  </div>
                )}
              </Panel>
            );
          })}
          {editing !== undefined && (
            <AccessEditor
              assistant={editing}
              projects={access.projects}
              Servers={Servers}
              busy={busy}
              cancel={() => setEditing(undefined)}
              save={(label, projectIds) =>
                editing
                  ? change("PUT", `${path}/${encodeURIComponent(editing.id)}/grants`, {
                      projectIds,
                    })
                  : change("POST", path, { label, projectIds })
              }
            />
          )}
        </>
      )}
      {children}
    </Page>
  );
}
