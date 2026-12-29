import type { PrReviewEvidence } from "@pi-spore/shared";
import { Chip, SectionLabel } from "@pi-spore/ui";

const SEVERITY_TONES = {
  blocking: "fail",
  important: "warn",
  minor: "neutral",
} as const;

/** Server-verified review, gate, and attribution evidence shown separately from editable PR text. */
export function ReviewEvidence({ evidence }: { evidence: PrReviewEvidence }) {
  const status = {
    passed: { tone: "ok", text: "Passed" },
    failed: { tone: "fail", text: "Failed" },
    changes_requested: {
      tone: "warn",
      text: evidence.decision ? "Disagreement recorded" : "Changes requested",
    },
  } as const;
  const { tone, text } = status[evidence.state];
  const authorLabel =
    evidence.decision?.authorRole === "coordinator"
      ? "Coordinator explanation"
      : "Orchestrator explanation";
  return (
    <section
      aria-label="Review evidence"
      className="flex flex-col gap-2 rounded-lg border border-line bg-raised/40 p-3 text-sm [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <SectionLabel>Review evidence</SectionLabel>
        <Chip tone={tone}>{text}</Chip>
        <Chip mono>{evidence.pipelineId}</Chip>
        <code className="text-xs text-muted" title={evidence.headId}>
          {evidence.headId.slice(0, 10)}
        </code>
      </div>

      {evidence.reviews.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {evidence.reviews.map((review) => (
            <div
              key={`${review.stage}-${review.verdict}`}
              className="flex flex-col gap-1 border-t border-line pt-1.5 first:border-t-0 first:pt-0"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium">{review.stage}</span>
                <Chip tone={review.verdict === "approve" ? "ok" : "warn"}>
                  {review.verdict === "approve" ? "Approve" : "Revise"}
                </Chip>
              </div>
              <p className="m-0 whitespace-pre-wrap text-xs text-muted">{review.summary}</p>
              {review.findings.length > 0 && (
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {review.findings.map((finding, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: findings are fixed once recorded
                    <li key={`${finding.title}-${index}`} className="text-xs">
                      <Chip tone={SEVERITY_TONES[finding.severity]} className="mr-1.5">
                        {finding.severity}
                      </Chip>
                      <span className="font-medium">{finding.title}</span>
                      {finding.file && (
                        <code className="ml-1.5 text-muted">
                          {finding.file}
                          {finding.line ? `:${finding.line}` : ""}
                        </code>
                      )}
                      {finding.detail && (
                        <p className="m-0 mt-0.5 whitespace-pre-wrap text-muted">
                          {finding.detail}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}

      {evidence.implementerResponses && evidence.implementerResponses.length > 0 && (
        <div className="flex flex-col gap-1 border-t border-line pt-2">
          <SectionLabel>Worker response</SectionLabel>
          {evidence.implementerResponses.map((response, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: recorded responses are immutable once captured
            <div key={`${response.agentId}-${index}`} className="text-xs">
              <code className="text-muted">{response.agentId}</code>
              <p className="m-0 mt-0.5 whitespace-pre-wrap">{response.summary}</p>
            </div>
          ))}
        </div>
      )}

      {evidence.decision && (
        <div className="flex flex-col gap-1 border-t border-line pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <SectionLabel>{authorLabel}</SectionLabel>
            <code className="text-xs text-muted">{evidence.decision.authorAgentId}</code>
          </div>
          {evidence.decision.explanation && (
            <p className="m-0 whitespace-pre-wrap text-xs">{evidence.decision.explanation}</p>
          )}
          {evidence.decision.diagnosticNotes && evidence.decision.diagnosticNotes.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
              {evidence.decision.diagnosticNotes.map((note) => (
                <li key={note.action}>
                  <code className="font-medium">{note.action}</code>{" "}
                  <Chip tone="warn">{note.category}</Chip>
                  <p className="m-0 mt-0.5 whitespace-pre-wrap text-muted">{note.evidence}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {evidence.gates.length > 0 && (
        <div className="flex flex-col gap-1 border-t border-line pt-2">
          <SectionLabel>Checks</SectionLabel>
          <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0 text-xs">
            {evidence.gates.map((gate) => (
              <li key={gate.action} className="flex items-center gap-1">
                <Chip tone={gate.status === "succeeded" ? "ok" : "fail"}>
                  {gate.action}: {gate.status}
                  {gate.exitCode !== undefined && gate.exitCode !== 0
                    ? ` (exit ${gate.exitCode})`
                    : ""}
                </Chip>
                {gate.localOnly && <Chip>local diagnostic</Chip>}
                {gate.reused && (
                  <a
                    href={`/api/actions/runs/${gate.reused.runId}/log`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Reused {gate.reused.runId} · {gate.reused.endedAt - gate.reused.startedAt} ms ·
                    log
                  </a>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
