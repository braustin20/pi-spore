import { createHash } from "node:crypto";
import type { PipelineRun, PipelineStage } from "@pi-spore/shared";
import type { PrRevision } from "./contract.js";
import type { DiffRender } from "./diff.js";

export interface PrReview {
  approvalId: string;
  agentId: string;
  only: boolean;
  revision?: PrRevision;
  digest?: string;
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

export function sameRevision(a: PrRevision, b: PrRevision) {
  return a.line === b.line && a.base === b.base && a.headId === b.headId;
}

// The same base name can resolve to a different fork after a fetch.
export function diffDigest(diff: DiffRender) {
  if (!diff.completePr) throw new Error("PR review needs a complete, non-empty committed diff");
  return createHash("sha256").update(diff.text).digest("hex");
}

export function approved(run: PipelineRun, review: PrReview) {
  return run.stages.slice(1).every((stage) => {
    if (!review.stages.includes(stage.name)) return false;
    if (stage.gates)
      return run.gateRuns.findLast((gate) => gate.stage === stage.name)?.state === "passed";
    return (
      run.turns.findLast(
        (turn) => turn.stage === stage.name && turn.kind === "review" && !turn.error,
      )?.report?.verdict === "approve"
    );
  });
}
