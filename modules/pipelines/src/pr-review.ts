import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  DiagnosticNote,
  PipelineRun,
  PipelineStage,
  PrReviewEvidence,
  ReviewAcceptance,
  ReviewDecision,
} from "@pi-spore/shared";
import type { PrConflictTarget, PrDecline, PrRevision } from "./contract.js";
import type { DiffRender } from "./diff.js";
import type { TaskReview } from "./task-review.js";

export interface GateActionSnapshot {
  hash: string;
  repeatable: boolean;
  localOnly?: true;
}

export interface GateSnapshot {
  head: string;
  npmPin?: string;
  actions: Record<string, GateActionSnapshot>;
}

export interface PrReview extends Pick<PrDecline, "agentId" | "line" | "base"> {
  approvalId?: string;
  task?: TaskReview;
  conflict?: PrConflictTarget;
  legacyRecovery?: true;
  ancestor?: string;
  only: boolean;
  headId?: string;
  mergeBase?: string;
  digest?: string;
  isolatedPins?: Record<number, string>;
  coverage?: string;
  omissions?: string;
  stages: string[];
}

export function supportsReview(stages: PipelineStage[], bugFix: boolean) {
  const gates = stages.flatMap((stage) => stage.gates ?? []);
  return (
    stages[0]?.role === "worker" &&
    stages.some((stage) => stage.role === "reviewer") &&
    gates.includes("check") &&
    gates.includes("test") &&
    (!bugFix || stages.some((stage) => stage.fail_first === "artifact"))
  );
}

export function sameTarget(a: Pick<PrDecline, "line" | "base">, b: PrRevision) {
  return a.line === b.line && a.base === b.base;
}

export function sameRevision(a: PrReview | PrRevision, b: PrRevision) {
  return sameTarget(a, b) && a.headId === b.headId;
}

// Only Task PRs independently pinned the head, base and review inputs before linked passes.
export function legacyTaskRevise(run: PipelineRun, review: PrReview) {
  return (
    !!review.task &&
    !review.conflict &&
    run.rootId === undefined &&
    run.headId === undefined &&
    run.endedAt !== undefined &&
    review.task.initialHead === review.headId &&
    run.state === "failed" &&
    run.message ===
      (review.only
        ? "Review requested changes on the accumulated diff."
        : "Review requested changes.") &&
    run.turns.every((turn) => turn.round === 1) &&
    run.turns.some(
      (turn) => turn.kind === "review" && !turn.error && turn.report?.verdict === "revise",
    ) &&
    run.gateRuns.every((gate) => gate.round === 1 && gate.state === "passed")
  );
}

// The same base name can resolve to a different fork after a fetch.
export function reviewEvidence(diff: DiffRender, review: PrReview, legacy = false) {
  if (!diff.inventory)
    throw new Error("PR review needs a complete, non-empty committed comparison");
  if (diff.inventory.to !== review.headId) throw new Error("The PR head changed during review");
  const inventoryText = JSON.stringify(
    diff.inventory,
    legacy ? (key, value) => (key === "baseTips" ? undefined : value) : undefined,
  );
  if (legacy) {
    const remote = review.task?.remote;
    const posted = remote?.kind === "update" ? remote.postedHead : undefined;
    if (
      !remote ||
      !isDeepStrictEqual(diff.inventory.baseTips, [remote.baseOid]) ||
      !isDeepStrictEqual(diff.inventory.original?.baseTips, posted ? [posted] : undefined)
    )
      throw new Error("The pinned Task PR comparison changed");
  }
  const digest = createHash("sha256").update(inventoryText).update(diff.text).digest("hex");
  if (review.digest && review.digest !== digest)
    throw new Error("The PR diff changed during review");
  const inventory =
    diff.inventory.omitted.length || diff.inventory.original?.omitted.length
      ? JSON.stringify({ ...diff.inventory, digest }, null, 2)
      : undefined;
  return { digest, inventory, mergeBase: diff.inventory.from };
}

/** Actual responses written by a separate worker agent, never populated from the responsible agent's explanation. */
export function workerResponses(run: PipelineRun): PrReviewEvidence["implementerResponses"] {
  const items = run.turns
    .filter((turn) => turn.role === "worker" && !turn.error && turn.report !== undefined)
    .map((turn) => ({
      agentId: turn.agentId,
      summary: turn.report?.summary as string,
      ...(turn.report?.responses?.length ? { responses: turn.report.responses } : {}),
    }));
  return items.length > 0 ? items : undefined;
}

export interface EvaluatedReview {
  evidence: PrReviewEvidence;
  decision?: ReviewDecision;
  /** True when `acceptance` supplied a new decision that should be persisted on the run. */
  changedDecision: boolean;
}

/**
 * Evaluates a completed single-pass review and gate run without transforming `revise` into `approve` or hiding
 * failed local diagnostics. Rejects missing reviews, uninspected omissions, self-review, failed mandatory checks,
 * incomplete/interrupted/signaled/errored diagnostics, and unexplained disagreements.
 */
export function evaluateReview(
  run: PipelineRun,
  snapshot: GateSnapshot | null,
  options: {
    headId: string;
    base: string;
    mergeBase?: string;
    review?: PrReview;
    actor?: { agentId: string; role: "orchestrator" | "coordinator"; at: number };
    acceptance?: ReviewAcceptance;
    /** Strict conflict repair requires unambiguous approval and green gates. */
    strict?: boolean;
  },
): EvaluatedReview {
  const { headId, base, mergeBase, review, actor, acceptance, strict } = options;
  if (run.state !== "passed" && run.state !== "failed" && run.state !== "changes_requested")
    throw new Error(`Pipeline run ${run.id} has not finished`);
  const reviews: PrReviewEvidence["reviews"] = [];
  const gates: PrReviewEvidence["gates"] = [];
  const failedLocal = new Set<string>();
  let needsExplanation = false;

  const incomingExplanation = acceptance?.explanation?.trim();
  const incomingNotes = acceptance?.diagnosticNotes?.map((note) => ({
    ...note,
    evidence: note.evidence.trim(),
  }));
  const existing = run.decision;
  const effectiveExplanation = incomingExplanation || existing?.explanation;
  const effectiveNotes: DiagnosticNote[] = incomingNotes ?? existing?.diagnosticNotes ?? [];

  for (const stage of run.stages.slice(1)) {
    if (review && !review.stages.includes(stage.name))
      throw new Error(`Stage ${stage.name} did not check the final PR`);
    if (stage.gates) {
      const gateRun = run.gateRuns.findLast((gate) => gate.stage === stage.name);
      if (!gateRun || gateRun.state === "running")
        throw new Error(`Stage ${stage.name} did not finish`);
      let failedDiagnostic = false;
      for (const [index, action] of stage.gates.entries()) {
        const attempt = gateRun.attempts?.findLast(
          (item) => item.gate === index && item.action === action,
        );
        const localOnly = snapshot?.actions[action]?.localOnly === true;
        if (!attempt) {
          throw new Error(`Gate "${action}" in stage "${stage.name}" has no recorded result`);
        }
        gates.push({
          stage: stage.name,
          action,
          status: attempt.status,
          ...(attempt.reused && { reused: attempt.reused }),
          ...(attempt.exitCode !== undefined && { exitCode: attempt.exitCode }),
          ...(localOnly && { localOnly: true }),
        });
        if (
          attempt.status === "succeeded" &&
          (attempt.exitCode === undefined || attempt.exitCode === 0)
        )
          continue;
        if (strict || !localOnly)
          throw new Error(`Mandatory gate "${action}" failed and cannot be waived`);
        if (attempt.status !== "failed" || attempt.exitCode === undefined || attempt.exitCode < 1)
          throw new Error(
            `Local diagnostic "${action}" did not complete with a nonzero exit code and cannot be waived`,
          );
        failedLocal.add(action);
        failedDiagnostic = true;
      }
      if ((gateRun.state === "failed") !== failedDiagnostic)
        throw new Error(`Inconsistent gate results for ${stage.name}`);
      continue;
    }
    const turn = run.turns.findLast(
      (candidate) =>
        candidate.stage === stage.name && candidate.kind === "review" && !candidate.error,
    );
    const report = turn?.report;
    if (!turn || !report?.verdict)
      throw new Error(`Stage ${stage.name} did not complete independent review`);
    if (
      turn.role !== stage.role ||
      turn.agentId === actor?.agentId ||
      turn.agentId === run.askingAgentId ||
      turn.agentId === run.workerAgentId ||
      reviews.some((item) => item.agentId === turn.agentId)
    )
      throw new Error(`Stage ${stage.name} needs a separate independent reviewer`);
    if (review?.omissions && report.inspectedOmissions !== review.digest)
      throw new Error(
        `Stage ${stage.name} did not confirm inspection of every omitted PR change and applicable visual checks`,
      );
    reviews.push({
      stage: stage.name,
      role: turn.role,
      agentId: turn.agentId,
      ...(turn.model && { model: turn.model }),
      verdict: report.verdict,
      summary: report.summary,
      findings: report.findings ?? [],
    });
    if (
      report.verdict === "revise" ||
      report.findings?.some((finding) => finding.severity === "blocking")
    ) {
      if (strict) throw new Error(`Stage ${stage.name} did not approve`);
      needsExplanation = true;
    }
  }

  if (reviews.length === 0) throw new Error("Independent review is required");
  if (
    run.state === "failed" &&
    !failedLocal.size &&
    !(review && legacyTaskRevise(run, review) && reviews.some((r) => r.verdict === "revise"))
  )
    throw new Error("A failed pipeline cannot authorize publication");
  if (run.state === "changes_requested" && !needsExplanation)
    throw new Error("Missing requested changes");

  for (const action of failedLocal) {
    const note = effectiveNotes.find((item) => item.action === action);
    if (!note?.evidence)
      throw new Error(
        `Failed local diagnostic "${action}" needs pre-existing or environmental evidence`,
      );
  }
  for (const note of effectiveNotes) {
    if (!failedLocal.has(note.action))
      throw new Error(
        `Diagnostic note for "${note.action}" does not match a failed nonmandatory local diagnostic`,
      );
  }
  if (needsExplanation && !effectiveExplanation)
    throw new Error(
      "Reviewer requested changes; provide an attributable explanation or revise the change",
    );

  const hasNewInput = Boolean(incomingExplanation || incomingNotes?.length);
  let decision: ReviewDecision | undefined;
  let changedDecision = false;
  if (hasNewInput) {
    if (!actor) throw new Error("Responsible agent identity is required to record a decision");
    const sameExisting =
      existing !== undefined &&
      existing.authorAgentId === actor.agentId &&
      existing.authorRole === actor.role &&
      existing.explanation === effectiveExplanation &&
      isDeepStrictEqual(existing.diagnosticNotes ?? [], effectiveNotes);
    if (sameExisting) {
      decision = existing;
    } else {
      decision = {
        authorAgentId: actor.agentId,
        authorRole: actor.role,
        ...(effectiveExplanation && { explanation: effectiveExplanation }),
        ...(effectiveNotes.length > 0 && { diagnosticNotes: effectiveNotes }),
        at: actor.at,
      };
      changedDecision = true;
    }
  } else if (existing) {
    decision = existing;
  }

  const implementerResponses = workerResponses(run);
  return {
    evidence: {
      runId: run.id,
      ...(run.contributingRunIds && { contributingRunIds: run.contributingRunIds }),
      pipelineId: run.pipelineId,
      state: run.state,
      headId,
      base,
      ...(mergeBase && { mergeBase }),
      reviews,
      ...(implementerResponses && { implementerResponses }),
      gates,
      ...(decision && { decision }),
    },
    ...(decision && { decision }),
    changedDecision,
  };
}
