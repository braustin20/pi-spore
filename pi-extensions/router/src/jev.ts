/**
 * The classifier questions. Each is a choice between a "good" answer (fit for a local model) and a
 * "bad" one. The router reads the probability of the good answer.
 */
export const QUESTIONS = {
  bounded: {
    type: "choice",
    instructions:
      "Does `prompt` define finite work with an objective stopping point? Judge scope, not size: even a large migration can have a fixed mapping and verifiable end.",
    criteria: {
      bounded: "Defined scope and checkable completion criteria",
      open: "Open-ended, exploratory, or unclear when to stop",
    },
  },
  explicit: {
    type: "choice",
    instructions:
      "Does `prompt` give the material requirements? For visual adaptation require a named existing component or a specific approved mockup described as available to the worker, and what to match. Do not infer availability from a keyword, path or approval alone.",
    criteria: {
      explicit: "Concrete requirements with the necessary references identified and available",
      vague: "Ambiguous, conflicting, missing or uncertain requirements or references",
    },
  },
  visual: {
    type: "choice",
    instructions:
      "Does `prompt` involve visual implementation, including adapting a UI layout, scene, prefab, shader or art to an existing reference?",
    criteria: {
      nonvisual: "Not visual",
      visual: "Visual",
    },
  },
  straightforward: {
    type: "choice",
    instructions: "Are the implementation steps in `prompt` straightforward?",
    criteria: {
      straightforward: "Direct, mechanical edits",
      hard: "Subtle steps, coordination or debugging",
    },
  },
  foundational: {
    type: "choice",
    instructions:
      "Is `prompt` a small, familiar change rather than substantial or foundational implementation? Even fully specified infrastructure or a large mechanical migration is not small routine work.",
    criteria: {
      routine: "Small change following a familiar pattern",
      foundational: "Substantial, cross-cutting, infrastructure or unfamiliar work",
    },
  },
  design: {
    type: "choice",
    instructions:
      "What judgment remains in `prompt`? Implementing a settled architecture or adapting a supplied design to objective criteria need not require new design. Consider difficult novel reasoning even when the goal is explicit.",
    criteria: {
      given: "Decisions settled; known approach and no independent design or fidelity judgment",
      design:
        "Unresolved or uncertain choices, architecture or API design, hard novel reasoning, planning, original design or mockup, feel or independent visual fidelity judgment",
    },
  },
} as const;

export const REVIEWED_QUESTIONS = {
  ...QUESTIONS,
  inputs: {
    type: "choice",
    instructions:
      "What inputs does `prompt` require? Every necessary reference file must be listed on its own Component:, Approved mockup: or Reference: line, with a workspace-relative path. For visual adaptation require a relevant Component: or Approved mockup: line and objective criteria. An unrelated file or target to edit is not evidence. Include any required screenshot inspection.",
    criteria: {
      text: "Self-contained or all references listed; only text or source needed",
      image: "All references listed; also requires seeing images",
      missing: "Missing, uncertain or unlisted reference, or needs another modality",
    },
  },
} as const;

export type Question = keyof typeof QUESTIONS;

/** The choice of each question that makes a task fit for a local model. */
export const GOOD: Readonly<Record<Question, string>> = {
  bounded: "bounded",
  explicit: "explicit",
  visual: "nonvisual",
  straightforward: "straightforward",
  foundational: "routine",
  design: "given",
};

/** The fixed-confidence answers, also used by calibration. */
export const HEAVY_QUESTIONS: Question[] = ["visual", "design", "foundational"];

/** Calibration varies this bar. On a live request only straightforward can relax. */
export const CHEAP_QUESTIONS: Question[] = ["bounded", "explicit", "straightforward"];

/** Probability of the good answer per question. */
export type JevAnswers = Record<Question, number> & { textInputs?: number; imageInputs?: number };

export const WORKER_BRIEF = "## Brief\n\n";

/** Maximum complete task the router will send to the classifier. */
export const MAX_PROMPT_CHARS = 16_000;

/**
 * The six classification answers are required. Only reviewed rung 2 needs the extra input evidence.
 */
export function readAnswers(result: unknown, reviewed: boolean): JevAnswers {
  const { stopReason, errorMessage, answers } = (result ?? {}) as {
    stopReason?: unknown;
    errorMessage?: unknown;
    answers?: Record<string, unknown>;
  };
  if (stopReason !== "stop") {
    throw new Error(
      `Classifier failed (${String(stopReason)})${typeof errorMessage === "string" ? `: ${errorMessage}` : ""}`,
    );
  }
  const score = (question: Question | "inputs", choice: string) => {
    const answer = answers?.[question] as
      | { type?: unknown; probabilities?: Record<string, unknown> }
      | undefined;
    const probability = answer?.probabilities?.[choice];
    if (
      answer?.type === "choice" &&
      typeof probability === "number" &&
      probability >= 0 &&
      probability <= 1
    )
      return probability;
  };
  const read = (question: Question) => {
    const probability = score(question, GOOD[question]);
    if (probability === undefined)
      throw new Error(`Classifier gave no usable answer to "${question}"`);
    return probability;
  };
  const textInputs = reviewed ? score("inputs", "text") : undefined;
  const imageInputs = reviewed ? score("inputs", "image") : undefined;
  return {
    bounded: read("bounded"),
    explicit: read("explicit"),
    visual: read("visual"),
    straightforward: read("straightforward"),
    foundational: read("foundational"),
    design: read("design"),
    ...(textInputs !== undefined && imageInputs !== undefined ? { textInputs, imageInputs } : {}),
  };
}
