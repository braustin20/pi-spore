import { useApi } from "@pi-spore/module-api";
import type { SupervisionPlans } from "@pi-spore/shared";
import { Button, ContentDialog, cn, Notice, useConfirm } from "@pi-spore/ui";
import { type ComponentType, useState } from "react";

type Plan = SupervisionPlans[number];
type Member = Plan["members"][number];
const labels = {
  active: "Active",
  queued: "Queued return",
  returning: "Returning",
  ready: "Ready",
  waiting: "Waiting",
  blocked: "Blocked",
  complete: "Complete",
};
const states = { active: "Running", paused: "Paused", ended: "Ended" };
const completed = (plan: Plan) => plan.members.filter((m) => m.state === "complete").length;

export function counts(plans: SupervisionPlans) {
  const live = plans.filter(
    (plan) => plan.state !== "ended" && completed(plan) < plan.members.length,
  );
  const rows = (live.length ? live : plans).flatMap((plan) => plan.members);
  const held = rows.filter((m) => m.state === "blocked").length;
  const waiting = rows.filter((m) => m.state === "waiting" || m.state === "queued").length;
  const done = rows.filter((m) => m.state === "complete").length;
  return [
    live.length &&
      `${live.reduce((n, p) => n + p.working, 0)} / ${live.reduce((n, p) => n + p.activeLimit, 0)} active`,
    live.some((p) => p.state === "paused") && "Paused",
    !live.length && plans.every((p) => p.state === "ended") && "Ended",
    !live.length && !held && !waiting && !done && `${rows.length} unresolved`,
    held && `${held} blocked`,
    waiting && `${waiting} waiting`,
    done && `${done} complete`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function Controls({ plan, refresh }: { plan: Plan; refresh: () => Promise<void> }) {
  const { versionId, generation, state } = plan;
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { confirm, dialog } = useConfirm();
  const paused = state === "paused";
  async function change(action: "pause" | "resume" | "end") {
    if (
      action === "end" &&
      !(await confirm({
        title: "End supervision?",
        message: `Permanently revoke remaining permission for revision ${versionId}. Local work continues. Already submitted operations cannot be recalled.`,
        confirmLabel: "End supervision",
        tone: "danger",
      }))
    )
      return;
    setBusy(true);
    setError(undefined);
    try {
      await api.send("POST", "supervision-dispatch/plans/control", {
        versionId,
        generation,
        action,
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  const done = completed(plan);
  const targets = new Set(
    plan.members.flatMap(({ publication: p }) => (p ? [`${p.repository} → ${p.base}`] : [])),
  );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>
          Revision {versionId} ·{" "}
          {state === "active" && done === plan.members.length ? "Verified" : states[state]} ·{" "}
          {state === "ended" || done === plan.members.length
            ? `${done} of ${plan.members.length} complete`
            : `${plan.working} / ${plan.activeLimit} active`}
        </strong>
        {state !== "ended" && (
          <div className="flex gap-2">
            {done < plan.members.length && (
              <Button size="sm" disabled={busy} onClick={() => change(paused ? "resume" : "pause")}>
                {paused ? "Resume" : "Pause"}
              </Button>
            )}
            <Button size="sm" disabled={busy} onClick={() => change("end")}>
              End…
            </Button>
          </div>
        )}
      </div>
      {error && <Notice tone="fail">{error}</Notice>}
      <div className="my-1 text-[13px]">
        {targets.size ? (
          <>
            <strong>
              {state === "ended"
                ? "PR delegation revoked"
                : paused
                  ? "PR actions paused"
                  : done === plan.members.length
                    ? "Delegated PRs complete"
                    : "PR delegation active"}
            </strong>
            {" · "}
            {[...targets].join(" · ")}
          </>
        ) : (
          "PRs require separate approval"
        )}
      </div>
      {state !== "ended" && done !== plan.members.length && (
        <p className="my-1.5 text-[13px] text-muted">
          Pause holds starts, returns and delegated PR actions. Resume rechecks eligibility. End
          revokes permission. Local work continues. Sent actions can’t be undone.
        </p>
      )}
      {dialog}
    </>
  );
}

export function Progress({
  plan,
  refresh,
  ArtifactView,
}: {
  plan: Plan;
  refresh: () => Promise<void>;
  ArtifactView: ComponentType<{ source: string; name: string }>;
}) {
  const [result, setResult] = useState<string>();
  function row(
    {
      cardId,
      title,
      workspaceId,
      decisionId,
      approvalId,
      prNumber,
      publication,
      slot,
      state,
      reason,
    }: Member,
    index: number,
  ) {
    const workspace = workspaceId && `#/workspaces/${workspaceId}`;
    return (
      <div
        key={cardId}
        className="grid items-baseline gap-x-3 border-t border-line py-2 @min-[35rem]:grid-cols-[7rem_minmax(0,1fr)_auto]"
      >
        <span
          className={cn(
            "font-medium text-accent-strong",
            state === "complete" && "text-ok",
            (state === "waiting" || state === "blocked") && "text-warn",
          )}
        >
          {state === "blocked" && publication ? "Held" : labels[state]}
        </span>
        <div>
          <span title={cardId} className="font-medium">
            {String(index + 1).padStart(2, "0")}　{title}
          </span>
          {publication && (
            <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
              {publication.number && (
                <a
                  href={`https://${publication.repository}/pull/${publication.number}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  #{publication.number} ↗
                </a>
              )}
              {publication.head && (
                <details>
                  <summary className="cursor-pointer font-mono" title={publication.head}>
                    {publication.head.slice(0, 7)}
                  </summary>
                  <code>{publication.head}</code>
                </details>
              )}
              <span className="text-muted">
                → {publication.base}
                {publication.number && ` · Last checks: ${publication.checks ?? "Unknown"}`}
              </span>
            </div>
          )}
          {publication?.notice && <div className="text-warn">{publication.notice}</div>}
          <div className="text-[13px] text-muted">
            {reason}
            {slot &&
              slot.state !== "active" &&
              plan.state !== "ended" &&
              ` · Return ticket ${slot.ticket}`}
          </div>
        </div>
        <div className="flex flex-wrap gap-x-3">
          {workspace && <a href={workspace}>Workspace</a>}
          {workspace && !publication && prNumber && (
            <a href={`${workspace}?pane=pr`}>PR #{prNumber}</a>
          )}
          {decisionId && <a href="#/">Home decision</a>}
          {approvalId && state === "complete" && (
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent p-0 text-accent-strong underline"
              onClick={() => setResult(approvalId)}
            >
              Read result
            </button>
          )}
        </div>
      </div>
    );
  }
  const done = plan.members.filter((m) => m.state === "complete");
  const merged = done.filter((m) => m.prNumber).length;
  const reports = done.length - merged;
  return (
    <section className="min-w-0 rounded-lg border border-line bg-raised px-3 py-2 [overflow-wrap:anywhere]">
      <Controls plan={plan} refresh={refresh} />
      {plan.members.map((m, i) => m.state !== "complete" && row(m, i))}
      {done.length > 0 && (
        <details className="mt-1" open={done.length === plan.members.length}>
          <summary className="cursor-pointer text-ok">
            {done.length} verified · {merged} merged · {reports}{" "}
            {reports === 1 ? "report" : "reports"}
          </summary>
          {plan.members.map((m, i) => m.state === "complete" && row(m, i))}
        </details>
      )}
      {plan.next.length > 0 && (
        <div className="border-t border-line pt-2">
          Next ·{" "}
          {plan.next
            .map((id) => plan.members.find((m) => m.cardId === id)?.title ?? id)
            .join(" → ")}
          {plan.members.some((m) => m.state === "queued") && (
            <span className="text-muted"> · Eligible returns go first</span>
          )}
        </div>
      )}
      {result && (
        <ContentDialog open onOpenChange={() => setResult(undefined)} title="Accepted result">
          <ArtifactView source={`supervision-evidence/results/${result}`} name="result.txt" />
        </ContentDialog>
      )}
    </section>
  );
}
