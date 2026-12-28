import Type, { type Static } from "typebox";
import { Check } from "typebox/value";

export const ULTRA = "google-ai-ultra";
const MAX_DATE = 8_640_000_000_000_000;
const epoch = Type.Integer({ minimum: 0, maximum: MAX_DATE });
const strict = { additionalProperties: false };
const Exhaustion = Type.Object({ seenAt: epoch, estimatedResetAt: Type.Optional(epoch) }, strict);
const Observation = Type.Object(
  {
    result: Type.Union([
      Type.Literal("success"),
      Type.Literal("exhausted"),
      Type.Literal("sign-in"),
      Type.Literal("transient"),
      Type.Literal("unknown"),
    ]),
    exhaustion: Type.Optional(Exhaustion),
    successAt: Type.Optional(epoch),
  },
  strict,
);
export const UltraSnapshot = Type.Object(
  {
    plan: Type.Literal(ULTRA),
    source: Type.Literal("Pi message_end"),
    seenAt: epoch,
    windows: Type.Record(Type.String(), Type.Never()),
    ultra: Observation,
  },
  strict,
);
export type UltraSnapshot = Static<typeof UltraSnapshot>;

const UltraMessage = Type.Object({
  role: Type.Literal("assistant"),
  provider: Type.Literal(ULTRA),
  stopReason: Type.String(),
  errorMessage: Type.Optional(Type.String()),
});

// Pi also appends a monthly hint for long retry delays and daily or weekly quotas.
const monthly =
  /^429 You['’]ve reached your monthly Google AI Ultra allowance in third-party apps(?:\.|$| Resets in | Learn more:)/i;
const reset =
  / Resets in ([1-9]\d*)([dhm])(?: ([1-9]?\d)([hm]))?\. Learn more: https:\/\/ai\.dev\/connect$/;

function resetMinutes(error: string): number | undefined {
  const match = reset.exec(error);
  if (!match) return;
  const [, first, unit, second, tail] = match;
  const n = Number(first);
  const rest = Number(second);
  if (unit === "d" && tail === "h" && rest < 24) return n * 1440 + rest * 60;
  if (unit === "h" && n < 24 && tail === "m" && rest < 60) return n * 60 + rest;
  if (unit === "m" && n >= 5 && n < 60 && !tail) return n;
  return;
}

export function ultraReading(message: unknown, now: number): UltraSnapshot["ultra"] | undefined {
  if (!Check(UltraMessage, message)) return;
  const { stopReason, errorMessage: error = "" } = message;
  if (stopReason !== "error") {
    if (!error && ["stop", "toolUse", "length"].includes(stopReason)) return { result: "success" };
    return;
  }
  if (/\blimit: 0\b|is not available on the Google AI Ultra plan/i.test(error)) {
    return { result: "unknown" };
  }
  if (monthly.test(error)) {
    const minutes = resetMinutes(error);
    const estimatedResetAt = minutes === undefined ? undefined : now + minutes * 60_000;
    return {
      result: "exhausted",
      exhaustion: {
        seenAt: now,
        ...(estimatedResetAt !== undefined && estimatedResetAt <= MAX_DATE
          ? { estimatedResetAt }
          : {}),
      },
    };
  }
  if (
    (/^(401|403) /.test(error) && error.endsWith("Please sign in again.")) ||
    error.endsWith("Your Google AI Ultra plan sign-in is no longer valid. Please sign in again.") ||
    error === `No credentials for provider: ${ULTRA}` ||
    error === `Provider is not configured: ${ULTRA}`
  )
    return { result: "sign-in" };
  if (
    /^429 /.test(error) &&
    /\b(?:burst (?:rate )?limit|(?:requests|tokens) per minute)\b/i.test(error)
  ) {
    return { result: "transient" };
  }
  return { result: "unknown" };
}

// A later sign-in or burst error changes the display but not the last allowance decision.
export function mergeUltra(previous: UltraSnapshot, incoming: UltraSnapshot): UltraSnapshot {
  const latest = previous.seenAt > incoming.seenAt ? previous : incoming;
  if (latest.ultra.result === "success" || latest.ultra.result === "exhausted") return latest;

  const decidedAt = ({ seenAt, ultra }: UltraSnapshot) =>
    ultra.result === "success" ? seenAt : (ultra.exhaustion?.seenAt ?? ultra.successAt ?? -1);
  const decision = decidedAt(previous) > decidedAt(incoming) ? previous : incoming;
  const ultra: UltraSnapshot["ultra"] = { result: latest.ultra.result };
  if (decision.ultra.exhaustion) ultra.exhaustion = decision.ultra.exhaustion;
  else if (decidedAt(decision) >= 0) ultra.successAt = decidedAt(decision);
  return { ...latest, ultra };
}

export function ultraView(
  snapshot: { seenAt: number; ultra?: UltraSnapshot["ultra"] },
  now: number,
  maxAgeMs: number,
) {
  if (!snapshot.ultra) return;
  const stale = (at: number) => at > now || now - at > maxAgeMs;
  const { result, exhaustion } = snapshot.ultra;
  const expired = exhaustion?.estimatedResetAt !== undefined && exhaustion.estimatedResetAt <= now;
  return {
    result,
    stale: stale(snapshot.seenAt) || (result === "exhausted" && expired),
    ...(exhaustion
      ? { exhaustion: { ...exhaustion, stale: stale(exhaustion.seenAt) || expired } }
      : {}),
  };
}
