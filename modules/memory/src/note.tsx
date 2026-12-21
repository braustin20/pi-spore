import { ApiRequestError, useApi } from "@pi-spore/module-api";
import { MemoryNote, MemoryReceipt, type Project, parse } from "@pi-spore/shared";
import { Button, Field, Input, Notice, Select, Textarea } from "@pi-spore/ui";
import { useState } from "react";

export const statusLabel = {
  reported: "Reported",
  verified: "Verified",
  "user-confirmed": "User-confirmed",
};

function Source({ note }: { note: MemoryNote }) {
  const { source, correctedAt } = note;
  return (
    <div className="space-y-1 text-sm whitespace-pre-wrap">
      <div>
        <span className="text-muted">Original source: </span>
        {source.kind} · {source.reference}
      </div>
      {source.evidence && (
        <div>
          <span className="text-muted">Evidence: </span>
          {source.evidence}
        </div>
      )}
      {(correctedAt !== undefined || note.correctedBy) && (
        <div className="text-muted">
          Corrected{correctedAt !== undefined && ` ${new Date(correctedAt).toLocaleString()}`}
          {note.correctedBy && ` · ${note.correctedBy.reference}`}. The original source and evidence
          predate this correction.
        </div>
      )}
    </div>
  );
}

export function NoteDetails({ note, project }: { note: MemoryNote; project: Project }) {
  return (
    <article className="space-y-5">
      <div>
        <h2 className="m-0 mb-1 text-lg font-semibold">{note.title}</h2>
        <div className="text-muted">
          {note.owner.scope === "global"
            ? "Global preference · All projects"
            : `Project: ${project.name}`}{" "}
          · {statusLabel[note.status]} · Revision {note.revision}
        </div>
      </div>
      <p className="text-[15px] leading-6 whitespace-pre-wrap">{note.body}</p>
      <div className="space-y-2 border-t border-line pt-4">
        <Source note={note} />
        <div className="whitespace-pre-wrap">
          <span className="text-muted">Conditions: </span>
          {note.conditions || "None"}
        </div>
        <div className="text-xs text-muted">
          Created {new Date(note.createdAt).toLocaleString()} · Updated{" "}
          {new Date(note.updatedAt).toLocaleString()}
        </div>
      </div>
    </article>
  );
}

export function Editor({
  project,
  path,
  initial,
  onCancel,
  onSave,
}: {
  project: Project;
  path: string;
  initial: MemoryNote | undefined;
  onCancel: () => void;
  onSave: (receipt: MemoryReceipt) => void;
}) {
  const api = useApi();
  const [base, setBase] = useState(initial);
  const [global, setGlobal] = useState(initial?.owner.scope === "global");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [body, setBody] = useState(initial?.body ?? "");
  const [conditions, setConditions] = useState(initial?.conditions ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<MemoryNote>();

  async function save() {
    if (busy || conflict) return;
    setBusy(true);
    setError(undefined);
    try {
      const fields = { title, body, conditions };
      const result = base
        ? await api.send("PUT", path, { ...fields, version: base.version })
        : await api.send("POST", path, { ...fields, scope: global ? "global" : "project" });
      onSave(parse(MemoryReceipt, result, "saved note"));
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.code === "memory_changed") setConflict(true);
      else setError(caught instanceof Error ? caught.message : String(caught));
      setBusy(false);
    }
  }

  async function review() {
    setBusy(true);
    setError(undefined);
    try {
      setLatest(parse(MemoryNote, await api.get(path), "latest note"));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  const saveLabel = global ? "Save for all projects" : base ? "Save correction" : "Save note";
  const retryLabel = global ? "Retry save for all projects" : "Retry save";
  return (
    <form
      autoComplete="off"
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="m-0 text-lg font-semibold">{base ? "Edit note" : "New note"}</h2>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {!base && (
        <Field label="Scope">
          <Select
            disabled={busy}
            value={global ? "global" : "project"}
            onChange={(event) => setGlobal(event.target.value === "global")}
          >
            <option value="project">This project</option>
            <option value="global">Global development preference</option>
          </Select>
        </Field>
      )}
      <div className="text-muted">
        {global ? "Global preference · Applies to every project" : `Project: ${project.name}`} ·{" "}
        {base && base.status !== "user-confirmed" && `${statusLabel[base.status]} → `}User-confirmed
      </div>
      <Field label="Title">
        <Input
          required
          disabled={busy}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </Field>
      <Field label="Markdown">
        <Textarea
          required
          rows={8}
          disabled={busy}
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />
      </Field>
      <Field label="Conditions">
        <Textarea
          rows={2}
          disabled={busy}
          value={conditions}
          onChange={(event) => setConditions(event.target.value)}
        />
      </Field>
      {base && (
        <div className="space-y-1">
          <Source note={base} />
          <div className="text-muted">Your correction is not a new test result.</div>
        </div>
      )}
      {error && <Notice tone="fail">{error}</Notice>}
      {conflict && (
        <>
          <Notice tone="warn" role="alert">
            This note changed. Review the latest version before saving.
          </Notice>
          {latest ? (
            <div className="space-y-4 rounded-xl border border-line bg-panel p-4">
              <h3 className="m-0 text-muted">Latest version</h3>
              <NoteDetails note={latest} project={project} />
              <p>Saving your draft will replace this title, Markdown and conditions.</p>
              <Button
                onClick={() => {
                  setBase(latest);
                  setLatest(undefined);
                  setConflict(false);
                }}
              >
                Keep draft against this version
              </Button>
            </div>
          ) : (
            <Button disabled={busy} onClick={() => void review()}>
              {error ? "Retry" : "Review latest version"}
            </Button>
          )}
        </>
      )}
      <Button
        className="self-end"
        variant="primary"
        type="submit"
        disabled={busy || conflict || !title.trim() || !body.trim()}
      >
        {error && !conflict ? retryLabel : saveLabel}
      </Button>
    </form>
  );
}
