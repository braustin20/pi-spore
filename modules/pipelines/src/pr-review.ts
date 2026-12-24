import { createHash } from "node:crypto";
import type { PipelineRun, PipelineStage } from "@pi-spore/shared";
import type { PrDecline, PrRevision } from "./contract.js";
import type { DiffRender } from "./diff.js";

export interface PrReview extends Pick<PrDecline, "agentId" | "line" | "base"> {
  approvalId?: string;
  supervised?: true | "configured";
  only: boolean;
  headId?: string;
  digest?: string;
  omissions?: string;
  stages: string[];
}

export function supportsReview(stages: PipelineStage[], bugFix: boolean) {
  const gates = stages.flatMap((stage) => stage.gates ?? []);
  return (
    !stages[0]?.worker &&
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

// The same base name can resolve to a different fork after a fetch.
export function reviewEvidence(diff: DiffRender, review: PrReview) {
  if (!diff.inventory)
    throw new Error("PR review needs a complete, non-empty committed comparison");
  if (diff.inventory.to !== review.headId) throw new Error("The PR head changed during review");
  const digest = createHash("sha256")
    .update(JSON.stringify(diff.inventory))
    .update(diff.text)
    .digest("hex");
  if (review.digest && review.digest !== digest)
    throw new Error("The PR diff changed during review");
  const inventory = diff.inventory.omitted.length
    ? JSON.stringify({ ...diff.inventory, digest }, null, 2)
    : undefined;
  return { digest, inventory, from: diff.inventory.from };
}

export function requireApprovals(run: PipelineRun, review: PrReview) {
  if (
    review.supervised &&
    !run.turns.findLast((turn) => turn.role === "worker" && !turn.error)?.report
  )
    throw new Error("Missing final worker report");
  for (const stage of run.stages.slice(1)) {
    if (!review.stages.includes(stage.name))
      throw new Error(`Stage ${stage.name} did not check the final PR`);
    if (stage.gates) {
      if (run.gateRuns.findLast((gate) => gate.stage === stage.name)?.state !== "passed")
        throw new Error(`Stage ${stage.name} did not pass`);
      continue;
    }
    const report = run.turns.findLast(
      (turn) => turn.stage === stage.name && turn.kind === "review" && !turn.error,
    )?.report;
    if (review.omissions && report?.inspectedOmissions !== review.digest)
      throw new Error(
        `Stage ${stage.name} did not confirm inspection of every omitted PR change and applicable visual checks`,
      );
    if (report?.verdict !== "approve") throw new Error(`Stage ${stage.name} did not approve`);
  }
}
