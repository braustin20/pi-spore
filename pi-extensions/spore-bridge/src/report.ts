/**
 * The `report` tool: the only way a pipeline stage agent ends its turn.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import Type, { type Static } from "typebox";
import { StringEnum } from "./cards.js";
import type { BridgeClient, BridgeEnv } from "./client.js";

// These mirror StageReport in @pi-spore/shared; using StringEnum keeps provider-safe enum schemas.
const Severity = StringEnum(["blocking", "important", "minor"], {
  description: "blocking: must be fixed before the work can pass",
});
const Finding = Type.Object({
  severity: Severity,
  title: Type.String({ minLength: 1 }),
  detail: Type.Optional(Type.String()),
  file: Type.Optional(Type.String()),
  line: Type.Optional(Type.Integer({ minimum: 1 })),
});

export const TestProof = Type.Object({
  name: Type.String({ minLength: 1, description: "The test's name" }),
  regression: Type.Optional(
    Type.Boolean({
      description:
        "true for each existing or new test that reproduces the observed bug of a bug-fix run",
    }),
  ),
  proof: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Workspace artifact path showing this test failing for the observed bug before the fix or with the fix reverted on purpose, then passing with the fix in place. Required only for a regression test",
    }),
  ),
});

const ReportParams = Type.Object({
  turn: Type.String({
    minLength: 1,
    description: "The turn id on the `Turn:` line of your prompt",
  }),
  summary: Type.String({ minLength: 1, maxLength: 20_000, description: "What you did or found" }),
  verdict: Type.Optional(
    StringEnum(["approve", "revise"], { description: "Reviewers only: approve or revise" }),
  ),
  findings: Type.Optional(Type.Array(Finding, { description: "Reviewers: what you found" })),
  inspectedOmissions: Type.Optional(
    Type.String({
      pattern: "^[0-9a-f]{64}$",
      description:
        "Reviewer only: inventory digest confirming you inspected every omitted change and completed all applicable visual checks",
    }),
  ),
  tests: Type.Optional(
    Type.Array(TestProof, {
      description: "Worker only: every new test and any existing regression tests",
    }),
  ),
});
type ReportParams = Static<typeof ReportParams>;

const ReportAnswer = Type.Object({ turn: Type.Object({ id: Type.String() }) });

const text = (value: string) => [{ type: "text" as const, text: value }];

export function registerReportTool(pi: ExtensionAPI, client: BridgeClient, env: BridgeEnv): void {
  if (env.chatKind !== "stage") return;

  pi.registerTool({
    name: "report",
    label: "Report",
    description:
      "Send your report for this turn and end it. Every turn must end with one report call. " +
      "Reviewers give a verdict and findings. The worker lists new tests and existing regression tests.",
    promptSnippet: "Report the result of this pipeline turn; it ends the turn",
    promptGuidelines: [
      "End every turn by calling report once, alone, as your last tool call. Then stop.",
      "Reviewers: give a verdict (approve or revise) and list each finding with a severity. Mark a finding blocking only if the work must not pass with it.",
      "Worker: list every new test in tests. On a bug-fix run, include existing tests that reproduce the bug. Add one if none does. Mark each regression: true and give its proof path showing failure for the bug without the fix and the same test passing with it.",
    ],
    parameters: ReportParams,
    async execute(toolCallId, params: ReportParams, signal) {
      const { turn } = await client.call(ReportAnswer, "reports", {
        body: params,
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: text(`Report for turn ${turn.id} received. Stop now.`),
        details: { turn: turn.id },
        terminate: true,
      };
    },
  });
}
