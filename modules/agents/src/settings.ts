import type { Settings } from "@pi-spore/module-api";
import Type from "typebox";

const MIB = 1024 * 1024;

/**
 * The agents module's settings (R3.6, ADR 0026, ADR 0060). They apply when the server starts.
 * `maxSubagentDepth` goes to every agent process as PI_SUBAGENT_MAX_DEPTH; 0 allows no helpers (ADR 0168).
 */
export function declareAgentSettings(settings: Settings) {
  const count = (
    key: string,
    fallback: number,
    help: { title: string; description: string },
    minimum = 1,
  ) =>
    settings.declare({
      key,
      schema: Type.Integer({ minimum, ...help }),
      default: fallback,
      scope: "global",
    });
  return {
    maxLive: count("agents.maxLive", 8, {
      title: "Live agents",
      description:
        "Most agent processes that run at once, helpers included. More wait in order for a free slot. Lower it to save memory; raise it if you have plenty. Applies after a restart.",
    }),
    idleStopMinutes: count("agents.idleStopMinutes", 10, {
      title: "Idle stop time",
      description:
        "Minutes an idle agent runs before pi-spore stops its process to free memory. Its chat is kept, and the agent starts again when it gets work. Applies after a restart.",
    }),
    maxImageBytes: count("agents.maxImageBytes", 10 * MIB, {
      title: "Image size limit",
      description:
        "Largest image, in bytes, that a message may carry. 10485760 is 10 MiB. Applies after a restart.",
    }),
    maxImagesPerMessage: count("agents.maxImagesPerMessage", 8, {
      title: "Images per message",
      description: "Most images one message may carry. Applies after a restart.",
    }),
    maxSubagentDepth: count(
      "agents.maxSubagentDepth",
      2,
      {
        title: "Helper depth",
        description:
          "How deep helper agents may nest, a helper starting helpers of its own. 0 allows no helpers at all. Applies after a restart.",
      },
      0,
    ),
  };
}
