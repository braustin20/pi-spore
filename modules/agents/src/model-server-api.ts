import { type ApiClient, modelServersPath } from "@pi-spore/module-api";
import { ModelServerList, ModelServerView, parse, type TrustedModelServer } from "@pi-spore/shared";

export const errorText = (caught: unknown) =>
  caught instanceof Error ? caught.message : String(caught);

export async function trustModelServer(api: ApiClient, config: TrustedModelServer) {
  parse(ModelServerView, await api.send("POST", modelServersPath, config), "model server");
}

export async function removeModelServer(api: ApiClient, name: string) {
  const path = `${modelServersPath}/${encodeURIComponent(name)}`;
  parse(ModelServerList, await api.send("DELETE", path), "model servers");
}
