import { agentUnavailable, type ExternalAgents, useAgentRead } from "@pi-spore/mod-workspaces/web";
import { type ApiClient, useApi } from "@pi-spore/module-api";
import {
  LOCAL_ASSISTANT_ID,
  LocalMessagingThreads,
  MessagingAssistantList,
  MessagingReply,
  MessagingThread,
  MessagingUserReply,
  parse,
} from "@pi-spore/shared";
import { Button, Notice, Textarea } from "@pi-spore/ui";
import { useCallback, useEffect, useRef, useState } from "react";

async function list(api: ApiClient) {
  const [setup, local] = await Promise.all([
    api.get("messaging/assistants"),
    api.get("messaging/local-threads"),
  ]);
  const { assistants } = parse(MessagingAssistantList, setup, "messaging assistants");
  const threads = parse(LocalMessagingThreads, local, "local threads");
  const active = assistants.filter((a) => a.revokedAt === null && a.grants.length);
  const remote = active.flatMap(({ id, label, grants }) => {
    const duplicate =
      label === "Local" || active.some((other) => other.id !== id && other.label === label);
    return grants.map(({ id: grantId, projectId }) => ({
      assistantId: id,
      projectId,
      grantId,
      label: duplicate ? `${label} · ${id}` : label,
    }));
  });
  return [
    ...threads.map((thread) => ({ ...thread, assistantId: LOCAL_ASSISTANT_ID, label: "Local" })),
    ...remote,
  ];
}

type Request = Extract<MessagingThread["entries"][number], { author: "assistant" }>;

function description(entry: Request) {
  if (entry.kind === "notice") return "Notice";
  if (entry.kind === "model_change") return `Model refresh · ${entry.text}`;
  switch (entry.status) {
    case "accepted":
      return "Question · Pending";
    case "delivered":
      return "Waiting for an answer";
    case "failed":
      return entry.reason === "declined" ? "Question · Declined" : "Question · Failed";
    default:
      return "Question";
  }
}

const Thread: ExternalAgents["Thread"] = ({ agent, project, onReady, onUnavailable }) => {
  const api = useApi();
  const { assistantId, projectId, grantId, label } = agent;
  const base = `messaging/assistants/${encodeURIComponent(assistantId)}/projects/${encodeURIComponent(projectId)}`;
  const load = useCallback(
    async (api: ApiClient) => {
      const { entries } = parse(
        MessagingThread,
        await api.get(`${base}/thread`),
        "messaging thread",
      );
      return entries.filter((entry) => entry.grantId === grantId);
    },
    [base, grantId],
  );
  const [sent, setSent] = useState<string>();
  const { data: entries, error, unavailable } = useAgentRead(load, true, sent);
  const ready = entries !== undefined;
  useEffect(() => {
    if (unavailable) onUnavailable();
    else if (ready) onReady();
  }, [ready, unavailable, onReady, onUnavailable]);

  const [request, setRequest] = useState<Request>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const choose = (next?: Request) => {
    setRequest(next);
    setText("");
    setFailed(false);
  };
  const send = async () => {
    if (!request || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const body = parse(MessagingUserReply, { grantId, requestId: request.id, text }, "reply");
      const result = await api.send("POST", `${base}/replies`, body);
      setSent(parse(MessagingReply, result, "sent reply").id);
      choose();
    } catch (caught) {
      if (agentUnavailable(caught)) onUnavailable();
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const last = entries?.at(-1)?.id;
  useEffect(() => {
    if (last && follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [last]);

  return (
    <>
      {error && <Notice tone="fail">{error}</Notice>}
      <div
        ref={log}
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          follow.current = scrollHeight - scrollTop - clientHeight < 48;
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto max-w-3xl space-y-5 px-6 py-5 text-sm [overflow-wrap:anywhere] max-md:px-4">
          {!entries && !error && <p>Loading...</p>}
          {entries?.length === 0 && <p className="text-muted">No messages yet.</p>}
          {entries?.map((entry) => {
            const refresh = entry.author === "assistant" && entry.kind === "model_change";
            const date = new Date(entry.createdAt);
            return (
              <article key={entry.id}>
                <div className="flex items-start justify-between gap-3 text-xs text-muted">
                  <span>
                    {entry.author === "assistant" ? (
                      <>
                        <strong className="text-fg">
                          <bdi>{label}</bdi>
                        </strong>{" "}
                        · {description(entry)}
                        {entry.from && (
                          <>
                            {" "}
                            · Self-reported: <bdi>{entry.from}</bdi>
                          </>
                        )}
                      </>
                    ) : (
                      <strong className="text-fg">
                        {entry.author === "user" ? "You" : `${project} · Project Agent`}
                      </strong>
                    )}
                  </span>
                  {refresh ? (
                    <span className="capitalize">
                      {entry.status === "accepted" ? "Pending" : entry.status}
                    </span>
                  ) : (
                    <time title={date.toLocaleString()}>
                      {date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                    </time>
                  )}
                </div>
                {!refresh && (
                  <div className="flex items-start justify-between gap-2">
                    <p className="m-0 pt-1 whitespace-pre-wrap" dir="auto">
                      {entry.text}
                    </p>
                    {entry.author === "assistant" && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy || request?.id === entry.id}
                        onClick={() => choose(entry)}
                      >
                        Reply
                      </Button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </div>
      {request && (
        <div className="max-h-[60%] shrink-0 overflow-y-auto border-t border-line bg-panel">
          <div className="mx-auto flex max-w-3xl flex-col gap-2 px-6 py-3 text-sm [overflow-wrap:anywhere] max-md:px-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <strong>
                  Reply to <bdi>{label}</bdi> on {project}
                </strong>
                <p className="m-0 max-h-16 overflow-auto whitespace-pre-wrap text-muted" dir="auto">
                  {request.text}
                </p>
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Cancel reply"
                disabled={busy}
                onClick={() => choose()}
              >
                ×
              </Button>
            </div>
            <Textarea
              aria-label={`Reply to ${label}`}
              rows={2}
              maxLength={8000}
              disabled={busy}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
            {failed && (
              <Notice tone="fail">
                Could not confirm delivery. Check the thread before sending again.
              </Notice>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 max-md:flex-col max-md:items-stretch">
              <span className="text-xs text-muted">
                {assistantId === LOCAL_ASSISTANT_ID ? (
                  "Any local client can read this reply."
                ) : (
                  <>
                    Only this reply goes to <bdi>{label}</bdi>.
                  </>
                )}
              </span>
              <Button
                variant="primary"
                className="h-auto min-h-8 max-w-full whitespace-normal max-md:self-end"
                disabled={busy || !text.trim()}
                onClick={send}
              >
                Send to <bdi>{label}</bdi>
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export const externalAgents: ExternalAgents = { list, Thread };
