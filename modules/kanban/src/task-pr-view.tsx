import { defineInterface, useApi } from "@pi-spore/module-api";
import {
  type Card,
  type CardStartSubject,
  type Project,
  parse,
  type TaskPrActivity,
  TaskPrPreview,
  TaskPrRecord,
  type TaskPrSnapshot,
} from "@pi-spore/shared";
import { Button, Chip, Notice, SectionLabel } from "@pi-spore/ui";
import { type ReactNode, useEffect, useId, useState } from "react";

const levels = {
  ask: "Ask first",
  open: "Open only",
  "open-and-merge": "Open and merge when ready",
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function Scope({ task }: { task: TaskPrSnapshot }) {
  const { destination, card, companions } = task;
  return (
    <div className="flex flex-col gap-2 [overflow-wrap:anywhere]">
      <p>
        {task.target.kind === "run" ? "New coordinator run" : "New workspace"} · Isolated branch
        from <strong>{destination.base}</strong> in <strong>{destination.pushDestination}</strong>
      </p>
      <p className="text-xs text-muted">
        Starting commit <code>{destination.initialOid}</code>
      </p>
      <p className="whitespace-pre-wrap">{task.description}</p>
      <ScopeCards cards={[card, ...companions]} />
    </div>
  );
}

function ScopeCards({ cards }: { cards: TaskPrSnapshot["companions"] }) {
  return (
    <>
      {cards.length > 1 && (
        <Notice>
          One combined PR requires exactly these cards. Listing companions does not start them. Link
          each through the run.
        </Notice>
      )}
      {cards.map((item) => (
        <div key={item.id} className="border-l-2 border-line pl-2">
          <a href={`#/board/${item.id}`} className="font-medium">
            {item.title}
          </a>{" "}
          <span className="text-xs text-muted">{item.id}</span>
          <p className="whitespace-pre-wrap">{item.body || "No notes"}</p>
        </div>
      ))}
    </>
  );
}

type Choice = CardStartSubject["prChoice"];
export function TaskPermission({
  approvalId,
  projects,
  cards,
  subject,
  target: selected,
  choice,
  change,
}: {
  approvalId: string;
  projects: Project[];
  cards: Card[];
  subject: CardStartSubject;
  target: CardStartSubject["target"];
  choice: Choice;
  change: (choice: Choice) => void;
}) {
  const api = useApi();
  const group = useId();
  // The form is keyed by approval and target. Inbox refreshes must not restart remote checks.
  const [target] = useState(selected);
  const [preview, setPreview] = useState<TaskPrPreview>();
  const [error, setError] = useState<string>();
  const eligible =
    subject.taskPrStart &&
    (target.kind === "run" ||
      (target.kind === "new" &&
        target.isolation === "new" &&
        !target.line &&
        !subject.scope?.companionIds.length));
  useEffect(() => {
    if (!eligible || preview || error) return;
    let live = true;
    api
      .send("POST", `kanban/starts/${approvalId}/task-pr`, target)
      .then((raw) => parse(TaskPrPreview, raw, "task PR preview"))
      .then((value) => {
        if (live) setPreview(value);
      })
      .catch((e: unknown) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [api, approvalId, eligible, target, preview, error]);
  return (
    <section
      aria-label="Task PR permission"
      className="flex flex-col gap-2 rounded-lg border p-3 [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <SectionLabel>One task PR</SectionLabel>
        {subject.suggestion && (
          <span className="text-xs text-muted">
            Project Agent suggests: {levels[subject.suggestion]}
          </span>
        )}
      </div>
      {preview ? (
        <>
          <p>
            Project:{" "}
            <strong>{projects.find((p) => p.id === preview.snapshot.projectId)?.name}</strong>{" "}
            {preview.snapshot.projectId}
          </p>
          <Scope task={preview.snapshot} />
          <fieldset className="min-w-0 border-t pt-2">
            <legend className="font-medium">Your permission</legend>
            {(["ask", "open", "open-and-merge"] as const).map((level) => (
              <label key={level} className="flex cursor-pointer items-center gap-2 py-1.5">
                <input
                  type="radio"
                  name={group}
                  value={level}
                  checked={(choice?.level ?? "ask") === level}
                  onChange={() =>
                    change(level === "ask" ? undefined : { level, version: preview.version })
                  }
                />
                {levels[level]}
              </label>
            ))}
          </fieldset>
          <p>
            Ask first keeps the PR decision on Home. Otherwise the Project Agent can authorize one
            reviewed push and PR without asking again. Plan approval is separate.
          </p>
          {choice && (
            <Notice>
              Only the exact reviewed revision.{" "}
              {choice.level === "open"
                ? "No merge permission."
                : "The same decision can authorize merge after checks and reviews pass. GitHub pins the head, but the base can move after the last check."}{" "}
              Later pushes need review and your confirmation in the PR tab. Revoke permanently there
              or on the card. Calls already sent cannot be recalled.
            </Notice>
          )}
        </>
      ) : (
        <>
          <p className="whitespace-pre-wrap">{subject.scope?.description}</p>
          <ScopeCards
            cards={[subject.cardId, ...(subject.scope?.companionIds ?? [])].map(
              (id) => cards.find((c) => c.id === id) ?? { id, title: "Card unavailable", body: "" },
            )}
          />
          <Notice tone={error ? "warn" : "info"}>
            Ask first only.{" "}
            {!subject.taskPrStart
              ? "No verified task PR start."
              : !eligible
                ? "Choose a new isolated branch or a new run for the full scope."
                : (error ?? "Checking destination…")}
          </Notice>
        </>
      )}
      {eligible && (preview || error) && (
        <Button
          size="sm"
          className="self-start"
          onClick={() => {
            change(undefined);
            setPreview(undefined);
            setError(undefined);
          }}
        >
          Refresh scope and target
        </Button>
      )}
    </section>
  );
}

export function TaskAuthority({
  workspaceId,
  managed,
  children,
}: {
  workspaceId: string;
  managed?: boolean;
  children?: ReactNode;
}) {
  const api = useApi();
  const [record, setRecord] = useState<TaskPrRecord>();
  const [error, setError] = useState<string>();
  const path = `kanban/workspaces/${workspaceId}/task-pr`;
  useEffect(() => {
    let current = 0;
    const unsubscribe = api.subscribe("kanban:task-pr", () => {
      const turn = ++current;
      api
        .send("POST", `${path}/status`, {})
        .then((raw) => parse(TaskPrRecord, raw, "task PR status"))
        .then((value) => {
          if (turn === current) {
            setRecord(value);
            setError(undefined);
          }
        })
        .catch((e: unknown) => {
          if (turn === current) setError(message(e));
        });
    });
    return () => {
      current++;
      unsubscribe();
    };
  }, [api, path]);
  if (!record?.status) return error ? <Notice tone="fail">{error}</Notice> : null;
  const { grant, history, blocked } = record.status;
  const revoked = history.some((item) => item.event === "revoked");
  const events: TaskPrActivity[] = [...history, ...record.activity].sort((a, b) => a.at - b.at);
  const last = record.activity.at(-1);
  return (
    <>
      <section
        aria-label="Task PR delegation"
        className="my-2 flex flex-col gap-2 rounded-lg border p-3 text-sm [overflow-wrap:anywhere]"
      >
        {!managed && (
          <div className="flex flex-wrap items-center gap-2">
            <SectionLabel>Task PR</SectionLabel>
            <Chip tone={revoked ? "neutral" : "accent"}>
              {revoked ? "Revoked" : `Start: ${levels[grant.level]}`}
            </Chip>
          </div>
        )}
        <p>
          {grant.snapshot.destination.pushDestination} · {grant.line} →{" "}
          {grant.snapshot.destination.base}
        </p>
        {blocked && !revoked && <Notice tone="warn">{blocked}</Notice>}
        {last && !managed && (
          <p>
            <strong>{last.event}</strong> · {last.reason}
          </p>
        )}
        {record.reserved && !managed && (
          <a href="#/">Check Home before sending. Do not open a second PR.</a>
        )}
        <details>
          <summary className="cursor-pointer">Scope and history</summary>
          <div className="flex flex-col gap-2 pt-2">
            <Scope task={grant.snapshot} />
            <p>
              Start approval {grant.snapshot.approvalId} · {levels[grant.level]}
            </p>
            {events.map((entry) => (
              <div key={`${entry.at}-${entry.event}-${entry.reference}`} className="border-t pt-2">
                <p>
                  {new Date(entry.at).toLocaleString()} · {entry.actor} · {entry.event}
                </p>
                <p>{entry.reason}</p>
                {entry.reference && <code className="text-xs text-muted">{entry.reference}</code>}
              </div>
            ))}
          </div>
        </details>
        {!revoked && !managed && (
          <>
            <p className="text-xs text-muted">
              Revocation is permanent. It stops future delegated sends, not calls already sent.
            </p>
            <Button
              size="sm"
              className="self-start"
              onClick={() =>
                void api
                  .send("POST", `${path}/revoke`, {})
                  .then((raw) => setRecord(parse(TaskPrRecord, raw, "revocation")))
                  .catch((e: unknown) => setError(message(e)))
              }
            >
              Revoke delegation
            </Button>
          </>
        )}
        {error && <Notice tone="fail">{error}</Notice>}
      </section>
      {!record.reserved && children}
    </>
  );
}

export const TaskAuthorityKey = defineInterface<typeof TaskAuthority>("kanban", "task-authority");
