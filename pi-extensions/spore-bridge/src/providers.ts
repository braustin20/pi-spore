/**
 * `propose_provider` (ADR 0205, decisions 3 and 6): ask the user to add the provider a manifest names to Pi. pi-spore
 * probes it and builds the `models.json` change itself; nothing changes until the user approves on Home.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import type { BridgeClient, BridgeEnv } from "./client.js";

const ProposalAnswer = Type.Object({
  approval: Type.Object({ id: Type.String(), title: Type.String() }),
  probe: Type.Object({ id: Type.String() }),
});

const text = (value: string) => [{ type: "text" as const, text: value }];

/** pi-spore runs every chat with `--mode rpc`, so a call from any other mode comes from a helper it started. */
function refuseHelper(ctx: ExtensionContext | undefined) {
  if (ctx?.mode !== "rpc")
    throw new Error(
      "Only a pi-spore chat can propose a provider, not a helper it started (ADR 0205). Ask the chat to do it.",
    );
}

/**
 * Registers the tool in workspace chats and the planner chat only, like the Hermes tools. Stage, side, and lane chats
 * and helpers never get it; the bridge refuses side and lane chats too.
 */
export function registerProviderTools(
  pi: ExtensionAPI,
  client: BridgeClient,
  env: BridgeEnv,
): void {
  if (env.chatKind === "stage" || env.chatKind === "side" || env.runRole === "lane" || env.helper)
    return;

  pi.registerTool({
    name: "propose_provider",
    label: "Propose a provider",
    description:
      "Ask the user to add the model provider a manifest names to Pi, then end your turn. pi-spore probes the " +
      "provider, builds the exact models.json change from the manifest, and files it on pi-spore's Home page with a " +
      "diff that hides every key. Nothing changes until the user approves on Home. On approve, pi-spore writes the " +
      "file, checks the model through Pi, and restores the file if a check fails. The decision arrives as a new " +
      "user message. When Pi already has a provider with the manifest id, the same endpoint, and the same api, the " +
      "change adds the manifest's model to it; it never changes or removes anything else. You never write " +
      "models.json yourself.",
    promptSnippet: "Ask the user to approve adding a provider manifest's model to Pi",
    promptGuidelines: [
      "Use propose_provider only when the user asks you to add a provider manifest to Pi. Call it alone, as the last tool call of your turn, then stop.",
    ],
    parameters: Type.Object({
      manifest: Type.String({
        minLength: 1,
        description: "The manifest's path in the project artifacts, such as providers/strata.json",
      }),
      reason: Type.String({
        minLength: 1,
        maxLength: 4_000,
        description: "Why add this provider; the user reads it on Home",
      }),
    }),
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      refuseHelper(ctx);
      const { approval, probe } = await client.call(ProposalAnswer, "providers/proposals", {
        body: { manifest: params.manifest, reason: params.reason },
        receipt: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: text(
          `The probe passed (probe ${probe.id}). The request is on the user's Home page (approval ${approval.id}: ` +
            `${approval.title}). Stop now. The decision arrives as a new user message.`,
        ),
        details: { approvalId: approval.id, probeId: probe.id },
        terminate: true,
      };
    },
  });
}
