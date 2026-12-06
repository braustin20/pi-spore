import type { Settings } from "@pi-spore/module-api";
import Type from "typebox";

/**
 * How long the usage module keeps model calls. Raw rows older than `modelCalls.keepDays` are summed into
 * daily rollups; rollups older than `modelDays.keepDays` are deleted. 0 keeps everything. Separate from
 * `retention.days`.
 */
export function declareUsageSettings(settings: Settings) {
  const days = (key: string, fallback: number, help: { title: string; description: string }) =>
    settings.declare({
      key,
      schema: Type.Integer({ minimum: 0, ...help }),
      default: fallback,
      scope: "global",
    });
  return {
    replyStats: settings.declare({
      key: "usage.replyStats",
      schema: Type.Boolean({
        title: "Reply stats",
        description:
          "Show a small line under each chat reply with the model, its speed, time to first token, tokens, and time. Turn off to hide it.",
      }),
      default: true,
      scope: "global",
    }),
    modelCallsKeepDays: days("usage.modelCalls.keepDays", 180, {
      title: "Call record days",
      description:
        "Days pi-spore keeps the record of each model call (tokens, speed, time). Older calls are summed into one row per day and model, then deleted. 0 keeps them forever.",
    }),
    modelDaysKeepDays: days("usage.modelDays.keepDays", 0, {
      title: "Daily summary days",
      description:
        "Days pi-spore keeps the daily model summaries. Older ones are deleted. 0 keeps them forever.",
    }),
  };
}
