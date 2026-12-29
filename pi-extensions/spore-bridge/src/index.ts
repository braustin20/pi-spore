import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { BridgeClient, type BridgeEnv, bridgeEnv } from "./client.js";
import { registerProjectCompaction } from "./compaction.js";
import { registerServerGuard } from "./guard.js";
import { registerHelperTool } from "./helpers.js";
import { registerKnowledge } from "./knowledge.js";
import { registerMemoryTools } from "./memory.js";
import { registerProjectPeers } from "./project-peers.js";
import { applyRules } from "./rules.js";
import { registerWorkbench } from "./workbench.js";

export default function sporeBridge(pi: ExtensionAPI) {
  // A spawned helper may inherit the bridge token, never the parent chat's evidence key.
  const evidenceKey = process.env.PI_SPORE_EVIDENCE_KEY;
  delete process.env.PI_SPORE_EVIDENCE_KEY;
  let env: BridgeEnv;
  try {
    env = bridgeEnv(process.env);
  } catch (error) {
    const message = (error as Error).message;
    pi.on("session_start", (_event, ctx) => {
      if (ctx.hasUI) ctx.ui.notify(`${message}. Its tools are off.`, "warning");
    });
    return;
  }
  const client = new BridgeClient(env);
  registerServerGuard(pi, env);
  pi.on("before_agent_start", (event) => {
    applyRules(event.systemPromptOptions, getAgentDir(), env);
  });
  const requireActivePlanner = registerWorkbench(pi, client, env, evidenceKey);
  if (requireActivePlanner) {
    registerProjectCompaction(pi, requireActivePlanner);
    registerProjectPeers(pi, client, evidenceKey);
  }
  registerKnowledge(pi, client, env);
  registerMemoryTools(pi, client, env);
  registerHelperTool(pi, env);
}
