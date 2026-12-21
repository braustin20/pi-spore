import { WorkspaceViewKey } from "@pi-spore/mod-workspaces/web";
import { ApiRequestError, useApi, type WebModule } from "@pi-spore/module-api";
import {
  MemoryList,
  MemoryNote,
  MemoryReceipt,
  type MemorySummary,
  type Project,
  parse,
} from "@pi-spore/shared";
import { Button, cn, Notice, useConfirm } from "@pi-spore/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Editor, NoteDetails, statusLabel } from "./note.js";

type Target = Pick<MemorySummary, "id" | "owner">;
type View = { read: Target } | { edit: MemoryNote | undefined };

const item = ({ owner, id }: Target) => `${owner.scope}/${id}`;
const list = (body: unknown) => parse(MemoryList, body, "memory list");
const note = (body: unknown) => parse(MemoryNote, body, "memory note");

function useRead<T>(path: string, decode: (body: unknown) => T) {
  const api = useApi();
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const request = useRef(0);
  const reload = useCallback(() => {
    const id = ++request.current;
    setData(undefined);
    setError(undefined);
    api
      .get(path)
      .then((body) => {
        if (id === request.current) setData(decode(body));
      })
      .catch((caught: unknown) => {
        if (id === request.current)
          setError(caught instanceof Error ? caught.message : String(caught));
      });
  }, [api, path, decode]);
  useEffect(reload, [reload]);
  const pending = error ? (
    <Notice tone="fail">
      {error}{" "}
      <Button size="sm" onClick={reload}>
        Retry
      </Button>
    </Notice>
  ) : (
    <p role="status" className="text-muted">
      Loading…
    </p>
  );
  return { data, pending, reload };
}

function Reader({
  project,
  path,
  onEdit,
  onBack,
  onForget,
}: {
  project: Project;
  path: string;
  onEdit: (note: MemoryNote) => void;
  onBack: () => void;
  onForget: () => void;
}) {
  const api = useApi();
  const { data, pending, reload } = useRead(path, note);
  const { confirm, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function forget(target: MemoryNote) {
    const global = target.owner.scope === "global";
    const scope = global ? "for all projects" : `from ${project.name}`;
    if (
      !(await confirm({
        title: global ? "Forget global preference?" : "Forget project note?",
        message: `Forget “${target.title}” ${scope}?\n\nRemoves the active note. Messages already delivered won’t change.`,
        confirmLabel: global ? "Forget for all projects" : "Forget note",
        tone: "danger",
      }))
    )
      return;
    setBusy(true);
    try {
      parse(
        MemoryReceipt,
        await api.send("DELETE", path, { version: target.version }),
        "forgotten note",
      );
      onForget();
    } catch (caught) {
      setBusy(false);
      setError(
        caught instanceof ApiRequestError && caught.code === "memory_changed"
          ? "This note changed. Review the latest version before forgetting it."
          : caught instanceof Error
            ? caught.message
            : String(caught),
      );
    }
  }
  return (
    <>
      {dialog}
      <div className="flex items-center justify-between @min-[42rem]:justify-end">
        <Button variant="ghost" className="@min-[42rem]:hidden" onClick={onBack} disabled={busy}>
          ‹ Notes
        </Button>
        {data && !error && (
          <Button disabled={busy} onClick={() => onEdit(data)}>
            Edit
          </Button>
        )}
      </div>
      {data ? (
        <>
          <NoteDetails note={data} project={project} />
          {error ? (
            <Notice tone="fail">
              {error}{" "}
              <Button
                onClick={() => {
                  setError(undefined);
                  reload();
                }}
              >
                Retry
              </Button>
            </Notice>
          ) : (
            <div className="flex justify-end">
              <Button variant="danger" disabled={busy} onClick={() => void forget(data)}>
                Forget…
              </Button>
            </div>
          )}
        </>
      ) : (
        pending
      )}
    </>
  );
}

function MemoryPane({ project }: { project: Project }) {
  const collection = `memory/projects/${encodeURIComponent(project.id)}`;
  const { data, pending, reload } = useRead(collection, list);
  const [view, setView] = useState<View>();
  const selected = view && ("read" in view ? view.read : view.edit);
  const editing = !!view && "edit" in view;
  const opener = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (view) detail.current?.focus();
    else if (opener.current)
      (opener.current.isConnected ? opener.current : sidebar.current)?.focus();
  }, [view]);
  const back = () => setView(undefined);
  const privacy = (
    <p className="m-0 text-sm leading-relaxed text-muted">
      Private means outside Git. Future authorized assistants may get answers informed by any
      project note. Keep secrets and personal details out.
    </p>
  );
  return (
    <section
      aria-label="Memory"
      className="@container flex min-h-0 flex-1 flex-col text-sm [overflow-wrap:anywhere]"
    >
      <div className="hidden border-b border-line px-5 py-3 @min-[42rem]:block">{privacy}</div>
      <div className="flex min-h-0 flex-1">
        <div
          ref={sidebar}
          tabIndex={-1}
          className={cn(
            "w-full overflow-y-auto px-3 py-4 @min-[42rem]:block @min-[42rem]:w-[35%] @min-[42rem]:border-r @min-[42rem]:border-line",
            view && "hidden",
          )}
        >
          <div className="mb-3 @min-[42rem]:hidden">{privacy}</div>
          {data
            ? (["project", "global"] as const).map((scope) => {
                const notes = data.notes.filter((entry) => entry.owner.scope === scope);
                const global = scope === "global";
                return (
                  <section key={scope} className="mb-6">
                    <div className="flex items-center justify-between gap-1 px-2">
                      <h2 className="m-0 text-sm font-semibold">
                        {global ? "Global preferences" : "This project"} ({notes.length})
                      </h2>
                      {!global && (
                        <Button
                          size="sm"
                          disabled={editing}
                          onClick={(event) => {
                            opener.current = event.currentTarget;
                            setView({ edit: undefined });
                          }}
                        >
                          + New
                        </Button>
                      )}
                    </div>
                    {global && (
                      <p className="mx-2 mt-1 mb-2 text-xs text-muted">Apply to every project</p>
                    )}
                    {notes.map((entry) => {
                      const active = selected && item(selected) === item(entry);
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          disabled={editing}
                          aria-current={active}
                          className={cn(
                            "mt-1 block w-full rounded-lg border-l-2 border-transparent px-3 py-2 text-left hover:enabled:bg-raised",
                            active && "border-accent bg-raised text-accent-strong",
                          )}
                          onClick={(event) => {
                            opener.current = event.currentTarget;
                            setView({ read: entry });
                          }}
                        >
                          <span className="line-clamp-2 font-medium">{entry.title}</span>
                          <span className="text-xs text-muted">
                            {statusLabel[entry.status]} ·{" "}
                            {new Date(entry.updatedAt).toLocaleDateString()}
                          </span>
                        </button>
                      );
                    })}
                    {data.errors
                      .filter((issue) => issue.owner.scope === scope)
                      .map((issue) => (
                        <Notice key={issue.path} tone="warn" className="mt-2">
                          <strong>
                            {global ? "Global" : "Project"}
                            {issue.id && ` · ${issue.id}`}
                          </strong>
                          <div className="my-1 font-mono text-xs">{issue.path}</div>
                          {issue.problem}. Repair manually, then retry.
                          <div className="mt-2">
                            <Button size="sm" onClick={reload}>
                              Retry
                            </Button>
                          </div>
                        </Notice>
                      ))}
                  </section>
                );
              })
            : pending}
        </div>
        {view ? (
          <div
            key={"read" in view ? item(view.read) : "edit"}
            ref={detail}
            tabIndex={-1}
            className="min-w-0 flex-1 overflow-y-auto p-4 md:p-6"
          >
            <div className="mx-auto flex max-w-3xl flex-col gap-5">
              {"read" in view ? (
                <Reader
                  project={project}
                  path={`${collection}/${item(view.read)}`}
                  onEdit={(edit) => setView({ edit })}
                  onBack={back}
                  onForget={() => {
                    reload();
                    setView((current) => (current === view ? undefined : current));
                  }}
                />
              ) : (
                <Editor
                  project={project}
                  path={view.edit ? `${collection}/${item(view.edit)}` : collection}
                  initial={view.edit}
                  onCancel={() => setView(view.edit ? { read: view.edit } : undefined)}
                  onSave={(read) => {
                    reload();
                    setView({ read });
                  }}
                />
              )}
            </div>
          </div>
        ) : (
          <p className="m-auto hidden p-4 text-muted @min-[42rem]:block">
            Select a note or create one.
          </p>
        )}
      </div>
    </section>
  );
}

export const memoryWeb: WebModule = {
  id: "memory",
  requires: ["workspaces"],
  core: true,
  setup(host) {
    host.use(WorkspaceViewKey).setMemory(MemoryPane);
  },
};
