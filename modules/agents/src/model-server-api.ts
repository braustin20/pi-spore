import type { ApiClient } from "@pi-spore/module-api";
import { type ModelServerFailure, ModelServerList, ModelServerView, parse } from "@pi-spore/shared";

export const modelServersPath = "agents/model-servers";
export const errorText = (caught: unknown) =>
  caught instanceof Error ? caught.message : String(caught);

export async function listModelServers(api: ApiClient) {
  return parse(ModelServerList, await api.get(modelServersPath), "model servers");
}

export async function refreshModelServer(api: ApiClient, name: string, force: boolean) {
  const path = `${modelServersPath}/${encodeURIComponent(name)}/refresh`;
  return parse(ModelServerView, await api.send("POST", path, { force }), "model server");
}

export const discoveryFailure: Record<ModelServerFailure, string> = {
  key: "Could not read a valid desktop key file.",
  network: "Could not reach the model server.",
  timeout: "List request timed out.",
  http: "List request failed. Check the API base URL and access.",
  oversized: "The model list was too large.",
  invalid: "The server returned an invalid model list.",
};
