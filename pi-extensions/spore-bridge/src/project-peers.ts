import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  OpenPeerThread,
  type PeerMessage,
  PeerReceipt,
  ProjectPeerQuery,
  ProjectPeers,
  ReplyToPeer,
} from "@pi-spore/shared";
import type { BridgeClient } from "./client.js";

export function registerProjectPeers(pi: ExtensionAPI, client: BridgeClient, key?: string) {
  function options(signal?: AbortSignal) {
    if (!key) throw new Error("Missing PI_SPORE_EVIDENCE_KEY; restart the planner");
    return { evidenceKey: key, ...(signal && { signal }) };
  }

  pi.registerTool<typeof ProjectPeerQuery, ProjectPeers>({
    name: "list_project_peers",
    label: "List local Project Agents",
    description:
      "List other active local Project Agents by project ID and name, and your remaining thread starts. Does not wake them.",
    parameters: ProjectPeerQuery,
    async execute(_id, _params, signal) {
      const details = await client.call(ProjectPeers, "project-peers", options(signal));
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });

  async function send(receipt: string, body: PeerMessage, signal?: AbortSignal) {
    const details = await client.call(PeerReceipt, "project-peers", {
      body,
      receipt,
      ...options(signal),
    });
    return {
      content: [
        {
          type: "text" as const,
          text: `Queued for a local Project Agent. Limits at submission: ${JSON.stringify(details)}. Do not poll.`,
        },
      ],
      details,
    };
  }
  pi.registerTool<typeof OpenPeerThread, PeerReceipt>({
    name: "message_project_peer",
    label: "Message a local Project Agent",
    description:
      "Start a thread by projectId with one technical notice, bug report or question. May wake a planner and spend tokens. Share minimal facts, no private context or work instructions.",
    parameters: OpenPeerThread,
    execute: send,
  });
  pi.registerTool<typeof ReplyToPeer, PeerReceipt>({
    name: "reply_to_project_peer",
    label: "Reply to a local Project Agent",
    description:
      "Set replyTo to the latest delivered message ID. Send one useful clarification or finding, never an automatic acknowledgment. No private context or approvals.",
    parameters: ReplyToPeer,
    execute: send,
  });
}
