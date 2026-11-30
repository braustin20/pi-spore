import type { ApprovalViewProps, AttentionWeb } from "@pi-spore/mod-attention/web";
import { useApi } from "@pi-spore/module-api";
import {
  ProviderApplySubject,
  type ProviderProbe,
  ProviderProbeResponse,
  ProviderRouteSubject,
  parse,
} from "@pi-spore/shared";
import { Button, Chip, cn, Notice } from "@pi-spore/ui";
import { type ComponentType, type ReactNode, useEffect, useState } from "react";

export const time = (ms: number) => new Date(ms).toLocaleString();

/** How a unified diff line reads: the theme's diff colours, as on the Changes tab. */
function lineClass(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---")) return "text-muted";
  if (line.startsWith("+")) return "bg-diff-add/10 text-diff-add";
  if (line.startsWith("-")) return "bg-diff-del/10 text-diff-del";
  if (line.startsWith("@@")) return "text-muted";
  return "";
}

/** The server's redacted diff, one line per row. Long lines wrap, so a phone never scrolls sideways. */
function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.replace(/\n$/, "").split("\n");
  return (
    <pre className="m-0 max-h-96 overflow-y-auto rounded-md border border-line bg-raised/40 p-2 font-mono text-xs">
      {lines.map((line, index) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: a diff line has no id, and the lines never move.
          key={index}
          className={cn("whitespace-pre-wrap [overflow-wrap:anywhere]", lineClass(line))}
        >
          {line || " "}
        </div>
      ))}
    </pre>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="m-0 [overflow-wrap:anywhere]">
      <span className="text-muted">{label}: </span>
      {children}
    </p>
  );
}

/** The probe the apply was built from, as the server stored it. */
function ProbeResult({ probeId }: { probeId: string }) {
  const api = useApi();
  const [probe, setProbe] = useState<ProviderProbe | undefined>();
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    let live = true;
    api
      .get(`providers/probes/${encodeURIComponent(probeId)}`)
      .then((body) => live && setProbe(parse(ProviderProbeResponse, body, "provider probe").probe))
      .catch((caught: unknown) => {
        if (live) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      live = false;
    };
  }, [api, probeId]);
  if (error) return <Notice tone="fail">{error}</Notice>;
  if (!probe) return <p className="m-0 text-muted">Loading the probe...</p>;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted">Probe:</span>
        <Chip tone={probe.ok ? "ok" : "fail"}>{probe.ok ? "passed" : "failed"}</Chip>
        <span className="text-xs text-muted">{time(probe.finishedAt)}</span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {probe.checks.map((check) => (
          <li key={check.name} data-check={check.name} className="flex flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <Chip tone={check.ok ? "ok" : "fail"}>{check.ok ? "pass" : "fail"}</Chip>
              <span className="font-mono text-xs">{check.name}</span>
              <span className="text-xs text-muted">{time(check.startedAt)}</span>
            </div>
            <span className="[overflow-wrap:anywhere]">{check.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

type Note = AttentionWeb["DeclineNote"];

function Choices({
  busy,
  approve,
  decline,
  DeclineNote,
}: Omit<ApprovalViewProps, "approval"> & { DeclineNote: Note }) {
  const [note, setNote] = useState("");
  return (
    <>
      <DeclineNote note={note} onChange={setNote} />
      <div className="flex gap-2 max-md:flex-wrap">
        {/* No subject: the server refuses a changed one (ADR 0205, decision 6). */}
        <Button variant="primary" disabled={busy} onClick={() => approve()}>
          Approve
        </Button>
        <Button disabled={busy} onClick={() => decline(note.trim() || undefined)}>
          Decline
        </Button>
      </div>
    </>
  );
}

/**
 * The two provider approvals on Home (ADR 0205, decisions 6 and 7). They show only what the server sent: the diffs
 * are already redacted, so no key reaches the browser.
 */
export function approvalViews(DeclineNote: Note): {
  apply: ComponentType<ApprovalViewProps>;
  route: ComponentType<ApprovalViewProps>;
} {
  function ApplyView({ approval, ...choices }: ApprovalViewProps) {
    const subject = parse(ProviderApplySubject, approval.subject, "provider-apply approval");
    return (
      <div className="flex flex-col gap-2.5 text-sm">
        <p className="m-0 font-medium [overflow-wrap:anywhere]">{approval.title}</p>
        <Row label="Provider">
          <span className="font-mono">{subject.provider}</span>
        </Row>
        <Row label="Model">
          <span className="font-mono">{subject.model}</span>
        </Row>
        <Row label="Reason">
          <span className="whitespace-pre-wrap">{approval.reason}</span>
        </Row>
        <ProbeResult probeId={subject.probeId} />
        <Row label="File">
          <span className="font-mono">{subject.path}</span>
        </Row>
        <DiffBlock diff={subject.diff} />
        <Choices {...choices} DeclineNote={DeclineNote} />
      </div>
    );
  }

  function RouteView({ approval, ...choices }: ApprovalViewProps) {
    const subject = parse(ProviderRouteSubject, approval.subject, "provider-route approval");
    const { target } = subject;
    return (
      <div className="flex flex-col gap-2.5 text-sm">
        <p className="m-0 font-medium [overflow-wrap:anywhere]">{approval.title}</p>
        <Row label="Model">
          <span className="font-mono">{target.model}</span>
        </Row>
        <Row label="Thinking">{target.thinking}</Row>
        <Row label="Context window">{target.contextWindow.toLocaleString("en-US")} tokens</Row>
        <Row label="Budget">{Math.round(target.budget * 100)}%</Row>
        <Row label="Concurrency">{target.concurrency}</Row>
        {target.healthUrl && (
          <Row label="Health URL">
            <span className="font-mono">{target.healthUrl}</span>
          </Row>
        )}
        <Row label="Tier">{subject.tier ? `adds the model to ${subject.tier}` : "no change"}</Row>
        <Row label="Reason">
          <span className="whitespace-pre-wrap">{approval.reason}</span>
        </Row>
        <Row label="File">
          <span className="font-mono">{subject.path}</span>
        </Row>
        <DiffBlock diff={subject.diff} />
        <Choices {...choices} DeclineNote={DeclineNote} />
      </div>
    );
  }

  return { apply: ApplyView, route: RouteView };
}
