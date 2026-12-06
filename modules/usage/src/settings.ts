import type { Settings } from "@pi-spore/module-api";
import Type from "typebox";

/**
 * How long the usage module keeps model calls (ADR 0207). Raw rows older than `modelCalls.keepDays` are summed into
 * daily rollups; rollups older than `modelDays.keepDays` are deleted. 0 keeps everything. Separate from
 * `retention.days`.
 */
export function declareUsageSettings(settings: Settings) {
  // 36500 days is 100 years; a longer window would put the cutoff outside the range of a Date. Use 0 to keep forever.
  const days = (key: string, fallback: number) =>
    settings.declare({
      key,
      schema: Type.Integer({ minimum: 0, maximum: 36_500 }),
      default: fallback,
      scope: "global",
    });
  return {
    modelCallsKeepDays: days("usage.modelCalls.keepDays", 180),
    modelDaysKeepDays: days("usage.modelDays.keepDays", 0),
  };
}
