import { SettingsPageKey } from "@pi-spore/mod-projects/web";
import { useApi, type WebModule } from "@pi-spore/module-api";
import { HermesHistory, HermesHistoryDetail, parse } from "@pi-spore/shared";
import { Chip, cn, Notice, Page, PageHeader, Panel, SectionLabel, usePhone } from "@pi-spore/ui";
import { useEffect, useState } from "react";

const path = "/settings/external-agents/history";
const title = "Hermes history";
const groups = ["handoffs", "sessions"] as const;
const date = (time: number) =>
  new Date(time).toLocaleDateString(undefined, { dateStyle: "medium" });

function useHistory() {
  const api = useApi();
  const [history, setHistory] = useState<HermesHistory | null>();
  useEffect(() => {
    api
      .get("hermes/history")
      .then((body) => setHistory(parse(HermesHistory, body, title)))
      .catch(() => setHistory(null));
  }, [api]);
  return history;
}

function HistoryLink() {
  const history = useHistory();
  if (history === null) return <Notice tone="fail">Could not load Hermes history.</Notice>;
  if (!history || !groups.some((group) => history[group].length)) return null;
  return (
    <Panel>
      <a href={`#${path}`} className="flex items-center gap-3">
        <strong className="flex-1">{title}</strong>
        <Chip>Read only</Chip>
        <span aria-hidden>›</span>
      </a>
    </Panel>
  );
}

function Recovery({ sessionId }: { sessionId?: string | null }) {
  return (
    <div className="space-y-1 text-sm text-muted">
      <p className="m-0">Full replies are on the original Hermes profile.</p>
      <details>
        <summary className="cursor-pointer text-accent">How to recover them</summary>
        Open the original profile in Hermes and look for the session by title and date.
        {sessionId && (
          <>
            {" "}
            Session ID: <code>{sessionId}</code>.
          </>
        )}{" "}
        If you no longer have access, ask the profile operator for the transcript.
      </details>
    </div>
  );
}

function Detail({ group, id }: { group: keyof HermesHistory; id: string }) {
  const api = useApi();
  const [detail, setDetail] = useState<HermesHistoryDetail | null>();
  useEffect(() => {
    api
      .get(`hermes/history/${group}/${encodeURIComponent(id)}`)
      .then((body) => setDetail(parse(HermesHistoryDetail, body, title)))
      .catch(() => setDetail(null));
  }, [api, group, id]);
  if (detail === undefined) return <p>Loading…</p>;
  return (
    <>
      {!detail ? (
        <Notice>Record unavailable.</Notice>
      ) : "prompts" in detail ? (
        <>
          {!detail.prompts.length && <p>No saved prompts.</p>}
          {detail.prompts.map(({ input, state, createdAt }) => (
            <div key={createdAt}>
              <strong>Saved prompt</strong>
              {detail.prompts.length > 1 && (
                <span className="text-sm text-muted">
                  {" "}
                  · {date(createdAt)} · {state}
                </span>
              )}
              <p className="mt-1 whitespace-pre-wrap">{input}</p>
            </div>
          ))}
        </>
      ) : (
        <>
          <div>
            <strong>Request {detail.direction === "in" ? "from" : "to"} Hermes</strong>
            <p className="mt-1 whitespace-pre-wrap">{detail.request}</p>
          </div>
          {detail.resolution && <p>Resolution: {detail.resolution}</p>}
          {detail.result !== null && (
            <div>
              <strong>Saved result</strong>
              <p className="mt-1 whitespace-pre-wrap">{detail.result}</p>
            </div>
          )}
        </>
      )}
      <Recovery
        sessionId={
          group === "sessions" ? id : detail && "sessionId" in detail ? detail.sessionId : null
        }
      />
    </>
  );
}

function HistoryPage({ params }: { params: Readonly<Record<string, string>> }) {
  const history = useHistory();
  const phone = usePhone();
  const selected = params.id !== undefined;
  const group = selected
    ? groups.find((key) => key === params.group)
    : groups.find((key) => history?.[key].length);
  const current = group && history?.[group].find((row) => !selected || row.id === params.id);
  return (
    <Page className="[overflow-wrap:anywhere] md:h-full">
      {phone && selected ? (
        <div className="flex justify-between">
          <a href={`#${path}`} className="text-sm">
            ‹ {title}
          </a>
          <Chip>Read only</Chip>
        </div>
      ) : (
        <PageHeader
          title={
            <span className="flex items-center gap-3">
              {title}
              {phone && <Chip className="font-normal">Read only</Chip>}
            </span>
          }
          above={<a href="#/settings/external-agents">‹ External agents</a>}
        >
          {!phone && <Chip>Read only</Chip>}
        </PageHeader>
      )}
      {history === undefined ? (
        <p>Loading…</p>
      ) : history === null ? (
        <Notice tone="fail">Could not load Hermes history.</Notice>
      ) : (
        <Panel className="flex min-h-0 p-0 md:flex-1">
          {(!phone || !selected) && (
            <nav
              aria-label={title}
              className="w-full space-y-5 p-4 md:w-72 md:shrink-0 md:overflow-y-auto md:border-r md:border-line"
            >
              {groups.map(
                (key) =>
                  history[key].length > 0 && (
                    <div key={key} className="space-y-1">
                      <SectionLabel>{key === "handoffs" ? "Handoffs" : "Sessions"}</SectionLabel>
                      {history[key].map((row) => (
                        <a
                          key={row.id}
                          href={`#${path}/${key}/${encodeURIComponent(row.id)}`}
                          aria-current={!phone && row === current ? "page" : undefined}
                          className={cn(
                            "flex items-center gap-2 rounded-md px-2 py-3 text-sm hover:bg-raised",
                            row === current &&
                              "md:border-l-2 md:border-accent md:bg-accent/10 md:text-accent-strong",
                          )}
                        >
                          <span className="flex-1 truncate">{row.title}</span>
                          {key === "handoffs" && <Chip className="capitalize">{row.state}</Chip>}
                          <span aria-hidden className="md:hidden">
                            ›
                          </span>
                        </a>
                      ))}
                    </div>
                  ),
              )}
              {!current && !selected && <p>No saved records.</p>}
            </nav>
          )}
          {(!phone || selected) && (
            <article key={current?.id} className="min-w-0 flex-1 space-y-5 p-5 md:overflow-y-auto">
              {current && group ? (
                <>
                  <header>
                    <h2 className="m-0 text-lg font-semibold">{current.title}</h2>
                    <div className="text-sm text-muted">
                      {date(current.createdAt)}
                      {current.state && (
                        <>
                          {" "}
                          · <span className="capitalize">{current.state}</span>
                        </>
                      )}
                    </div>
                  </header>
                  <Detail key={group} group={group} id={current.id} />
                </>
              ) : (
                <>
                  {selected && (
                    <Notice>
                      Record unavailable. <a href={`#${path}`}>Back to history</a>
                    </Notice>
                  )}
                  <Recovery />
                </>
              )}
            </article>
          )}
        </Panel>
      )}
    </Page>
  );
}

export const hermesWeb: WebModule = {
  id: "hermes",
  requires: ["projects"],
  core: false,
  setup(host) {
    host
      .use(SettingsPageKey)
      .addSection({ id: "hermes", order: 20, externalAgentLink: HistoryLink });
    host.addPage({ path, title, component: HistoryPage });
    host.addPage({ path: `${path}/:group/:id`, title, component: HistoryPage });
  },
};
