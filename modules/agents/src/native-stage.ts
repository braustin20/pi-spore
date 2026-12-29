import { createHash, randomUUID } from "node:crypto";
import { NativeEffort, type NativeRuntime, nativePin } from "@pi-spore/shared";
import { Check } from "typebox/value";
import type { Emit } from "./runtime.js";

export const inlineBudget = 3 * 60_000;
export const isolatedBudget = 60 * 60_000;

const fingerprint = (...fields: string[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");

// CLI-local identifiers can repeat across processes and must not appear in evidence.
export function nativeState(
  runtime: NativeRuntime,
  model: string,
  effort: NativeEffort,
  turn: string,
  ...ids: string[]
) {
  const session = fingerprint(runtime, randomUUID(), ...ids);
  return {
    ref: `${runtime}:${model}:${effort}:${session}:${fingerprint(session, turn, model, effort)}`,
    model: { provider: runtime, id: model },
    thinkingLevel: effort,
  };
}

export function nativeSession(runtime: NativeRuntime, ref: string, turn: string) {
  const [provider, id, effort, session, binding, extra] = ref.split(":");
  const model = `${runtime}/${id}`;
  if (
    provider !== runtime ||
    extra !== undefined ||
    !id ||
    !session ||
    !/^[a-f0-9]{64}$/.test(session) ||
    !Check(NativeEffort, effort) ||
    !nativePin(runtime, model, effort) ||
    binding !== fingerprint(session, turn, id, effort)
  )
    return;
  return { session, model, effort };
}

export function finishNative(emit: Emit, provider: NativeRuntime, model: string, worker: boolean) {
  emit({
    kind: "message",
    message: {
      role: "assistant",
      provider,
      model,
      content: [
        {
          type: "text",
          text: worker ? "Implementation committed for review." : "Review submitted.",
        },
      ],
    },
  });
  emit({ kind: "finished", outcome: "completed" });
}
