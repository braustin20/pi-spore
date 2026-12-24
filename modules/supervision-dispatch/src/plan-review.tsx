import type { ApprovalViewProps, AttentionWeb } from "@pi-spore/mod-attention/web";
import { parse, SupervisionSubject } from "@pi-spore/shared";
import { Button, Input, Notice } from "@pi-spore/ui";
import { useId, useState } from "react";

const number = (index: number) => String(index + 1).padStart(2, "0");

export function PlanReview({
  approval,
  busy,
  approve,
  decline,
  DeclineNote,
}: ApprovalViewProps & Pick<AttentionWeb, "DeclineNote">) {
  const id = useId();
  const plan = parse(SupervisionSubject, approval.subject, "supervision approval");
  const { members, issues, model } = plan;
  const [limit, setLimit] = useState(String(plan.activeLimit));
  const [note, setNote] = useState("");
  const [delegate, setDelegate] = useState(false);
  const eligible = members.flatMap(({ result }, index) =>
    result.kind === "pr" ? [`${number(index)} → ${result.base}`] : [],
  );
  const activeLimit = Number(limit);
  const valid = /^\d+$/.test(limit) && Number.isSafeInteger(activeLimit) && activeLimit > 0;
  const bases = new Set(members.map((m) => m.result.base));
  const checks = members[0]?.checks;
  const sharedChecks =
    checks &&
    members.every(
      (m) => m.checks.length === checks.length && m.checks.every((check, i) => check === checks[i]),
    );
  const decisions = members.some((m) => m.openDecisions.length);
  const incomplete = issues.length > 0 || decisions || members.some((m) => !m.result.base);
  const count = `${members.length} ${members.length === 1 ? "card" : "cards"}`;
  const positions = new Map(members.map((m, i) => [m.cardId, number(i)]));
  return (
    <div className="flex min-w-0 flex-col gap-2.5 text-sm [overflow-wrap:anywhere]">
      <span className="text-muted">
        {plan.projectName} ({plan.projectId}) · Revision {plan.versionId}
      </span>
      <h2 className="m-0 text-base font-semibold">Start {count} under supervision?</h2>
      <p className="m-0">
        Approve isolated starts and the listed work, including pipeline runs, fixes and cuts within
        scope. Independent cards can proceed while others wait. No model changes.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={id}>Active cards at once</label>
        <Input
          id={id}
          className="w-24"
          type="number"
          min={1}
          step={1}
          required
          disabled={busy}
          value={limit}
          aria-invalid={!valid}
          onChange={(event) => setLimit(event.target.value)}
        />
        {!valid && <span className="text-warn">Enter a positive whole number.</span>}
      </div>
      {plan.repository ? (
        <div className="rounded-lg border border-line p-3">
          <label className="flex cursor-pointer items-start gap-2 font-semibold">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-accent"
              aria-describedby={`${id}-terms`}
              checked={delegate}
              disabled={busy || incomplete}
              onChange={(event) => setDelegate(event.target.checked)}
            />
            Open and merge eligible PRs
          </label>
          <div id={`${id}-terms`} className="ml-6 mt-1 space-y-1">
            <div>
              <code>{plan.repository}</code> · {eligible.join(" · ")}
            </div>
            <div>
              One new PR per listed code card. Every configured pipeline step must pass on the final
              commit.
            </div>
            <div>
              {plan.publicationPolicy === "configured"
                ? "Independent review and gates are required only if configured."
                : "This earlier offer requires both independent review and passing gates."}
            </div>
            {delegate ? (
              <>
                <div>
                  Allow routine CI and bot fixes within the watch limit. When ready, pi-spore can
                  merge without another approval.
                </div>
                <div className="text-warn">
                  Pause holds PR actions. End revokes permission. Sent actions can’t be undone.
                </div>
              </>
            ) : (
              <div className="text-muted">Off: approve each PR separately.</div>
            )}
          </div>
        </div>
      ) : (
        eligible.length > 0 && <div>PR delegation unavailable. Approve each PR separately.</div>
      )}
      <div className="text-muted">
        New isolated {plan.vcs} checkout per card
        {bases.size === 1 && members[0]?.result.base && (
          <>
            {" "}
            from <code>{members[0].result.base}</code>
          </>
        )}{" "}
        · {model} · Pipelines: {plan.allowedPipelines.join(", ")}
        {sharedChecks && ` · Checks: ${checks.join("; ")}`}
        {!decisions && " · No open decisions"}
      </div>
      {incomplete && (
        <Notice tone="warn">
          Revision required before approval.
          {issues.map((issue) => (
            <div key={issue}>{issue}</div>
          ))}
        </Notice>
      )}
      {members.map((member, index) => {
        const { cardId, title, result, facts, after, prerequisites } = member;
        return (
          <div key={cardId} className="space-y-1 border-t border-line pt-2.5">
            <div className="flex flex-wrap items-baseline gap-x-3">
              <strong>
                {number(index)}　{title}
              </strong>
              <span className="text-muted">
                {cardId}
                {!after.length && !facts.blockers.length && " · No prerequisites"}
              </span>
            </div>
            <div>{member.outcome}</div>
            <div>
              {result.kind === "pr" ? "Pull request" : "Non-code result for Home review"}:{" "}
              {result.summary}
              {bases.size > 1 && result.base && (
                <>
                  {" "}
                  · Base: <code>{result.base}</code>
                </>
              )}
              {!result.base && <span className="text-warn"> · Missing base</span>}
            </div>
            {after.map((edge) => (
              <div key={edge.cardId} className="text-muted">
                After {positions.get(edge.cardId)} ({edge.kind}): {edge.reason}
              </div>
            ))}
            {facts.blockers.map((blocker) => (
              <div key={`${blocker.kind}:${blocker.id}`} className="text-muted">
                After {blocker.kind}{" "}
                {blocker.kind === "card" && blocker.member ? positions.get(blocker.id) : blocker.id}{" "}
                · {blocker.status} ({blocker.open ? "open" : "closed"} at proposal)
              </div>
            ))}
            {member.openDecisions.map((decision) => (
              <div className="text-warn" key={decision}>
                Open decision: {decision}
              </div>
            ))}
            <details>
              <summary className="cursor-pointer text-muted">Scope, pipelines and checks</summary>
              <div className="mt-1 space-y-1 pl-4 whitespace-pre-wrap">
                <div>Scope: {member.scope}</div>
                {facts.model && facts.model !== model && (
                  <div className="text-warn">Card model: {facts.model}</div>
                )}
                {member.slices.map((slice, i) => (
                  <div key={`${slice.pipeline}:${slice.scope}:${slice.reason}`}>
                    Slice {i + 1}: {slice.scope} · <code>{slice.pipeline}</code> — {slice.reason}
                  </div>
                ))}
                <div>Checks: {member.checks.join("; ")}</div>
                {member.independentOf.length > 0 && (
                  <div className="text-muted">
                    Independent of {member.independentOf.map((id) => positions.get(id)).join(", ")}
                  </div>
                )}
                {prerequisites.map((p) => (
                  <div className="text-muted" key={p.cardId}>
                    Requires {p.cardId}
                    {p.workspaceId && ` · Revision ${p.versionId} · Workspace ${p.workspaceId}`}
                  </div>
                ))}
              </div>
            </details>
          </div>
        );
      })}
      <details>
        <summary className="cursor-pointer text-muted">Decline note (optional)</summary>
        <DeclineNote note={note} onChange={setNote} />
      </details>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={busy || !valid || incomplete}
          onClick={() => approve({ ...plan, activeLimit, ...(delegate && { delegatePRs: true }) })}
        >
          {delegate ? "Start and delegate PRs" : `Start ${count}`}
        </Button>
        <Button disabled={busy} onClick={() => decline(note.trim() || undefined)}>
          Decline
        </Button>
      </div>
    </div>
  );
}
