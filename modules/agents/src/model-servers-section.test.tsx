// @vitest-environment happy-dom
import {
  type ApiClient,
  ApiContext,
  ApiRequestError,
  SettingsModelsContext,
  useModelChoices,
} from "@pi-spore/module-api";
import { modelServerView, type TrustedModelServer } from "@pi-spore/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ModelServersSection } from "./model-servers-section.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const path = "agents/model-servers";
const config: TrustedModelServer = {
  name: "lab",
  endpoint: "https://lab.example/v1",
  profile: { streamingText: true, tools: true, contextWindow: 8192, maxOutput: 1024, cost: "free" },
};
const empty = { generation: 0, servers: [] };
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

function Settings() {
  const models = useModelChoices({ settings: true });
  return (
    <SettingsModelsContext value={models}>
      <ModelServersSection />
    </SettingsModelsContext>
  );
}

async function render() {
  const get = vi.fn<ApiClient["get"]>().mockResolvedValue(empty);
  const send = vi.fn<ApiClient["send"]>();
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <ApiContext
        value={
          {
            get: (url: string) =>
              url === "agents/models" ? Promise.resolve({ models: [] }) : get(url),
            send,
          } as unknown as ApiClient
        }
      >
        <Settings />
      </ApiContext>,
    );
  });
  expect(get).toHaveBeenCalledWith(path);
  await click("Add server");
  input("name").value = config.name;
  input("endpoint").value = config.endpoint;
  input("contextWindow").value = "8192";
  input("maxOutput").value = "1024";
  return { get, send };
}

const input = (name: string) => container.querySelector(`input[name=${name}]`) as HTMLInputElement;
const button = (label: string) => {
  const found = [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!found) throw new Error(`No button: ${label}`);
  return found;
};
const click = (label: string) => act(async () => button(label).click());
const pricing = (value: string) =>
  act(async () => {
    const select = container.querySelector("select") as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

it("requires confirmation, trusts a common profile, and distinguishes last-known models from an empty refresh before removal", async () => {
  const { get, send } = await render();
  const cost = { input: 0.5, output: 2, cacheRead: 0, cacheWrite: 1 };
  const paid = {
    ...config,
    secretRef: "file:~/.pi-spore/providers/lab-key.key",
    profile: { ...config.profile, cost },
  };
  const lastSuccess = { at: 1000, ids: ["alpha"] };
  const added = modelServerView({ config: paid, lastSuccess }, 1000);
  input("key").value = "lab-key";
  await pricing("rates");
  for (const [field, value] of Object.entries(cost)) input(field).value = String(value);
  await click("Trust and refresh");
  expect(send).not.toHaveBeenCalled();
  await act(async () => input("confirmed").click());
  send.mockResolvedValueOnce(added);
  get.mockResolvedValueOnce({ generation: 1, servers: [added] });
  await click("Trust and refresh");
  expect(send).toHaveBeenCalledWith("POST", path, paid);
  expect(container.textContent).toContain(config.endpoint);
  expect(container.textContent).toContain("1 model · Updated");

  const failed = modelServerView(
    { config: paid, lastSuccess, failure: { at: 2000, reason: "timeout" } },
    2000,
  );
  const refresh = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(refresh.promise);
  get.mockResolvedValueOnce({ generation: 2, servers: [failed] });
  await click("Refresh");
  expect(send).toHaveBeenLastCalledWith("POST", `${path}/lab/refresh`, { force: true });
  expect(button("Refresh").disabled).toBe(true);
  expect(container.textContent).toContain("Checking…");
  await act(async () => refresh.resolve(failed));
  expect(container.textContent).toContain("1 last known");
  expect(container.textContent).toContain("timed out");

  const cleared = modelServerView({ config: paid, lastSuccess: { at: 3000, ids: [] } }, 3000);
  send.mockResolvedValueOnce(cleared);
  get.mockResolvedValueOnce({ generation: 3, servers: [cleared] });
  await click("Retry");
  expect(container.textContent).toContain("0 models · Updated");
  expect(container.textContent).not.toContain("last known");
  await click("Remove");
  expect(send).toHaveBeenCalledTimes(3);
  send.mockResolvedValueOnce({ ...empty, generation: 4 });
  await click("Remove server");
  expect(send).toHaveBeenLastCalledWith("DELETE", `${path}/lab`);
  expect(container.textContent).not.toContain(config.endpoint);
});

it("rejects a key path, keeps the form on a name conflict and shows a saved server even when first discovery fails", async () => {
  const { send, get } = await render();
  await pricing("free");
  await act(async () => input("confirmed").click());
  input("key").value = "../other";
  await click("Trust and refresh");
  expect(send).not.toHaveBeenCalled();
  input("key").value = "";
  input("name").value = "taken";
  send.mockRejectedValueOnce(new ApiRequestError(409, "provider_in_use", "Choose an unused name"));
  await click("Trust and refresh");
  expect(container.textContent).toContain("Choose an unused name");
  input("name").value = config.name;
  const failed = modelServerView({ config, failure: { at: 1000, reason: "network" } }, 1000);
  send.mockResolvedValueOnce(failed);
  get.mockResolvedValueOnce({ generation: 1, servers: [failed] });
  await click("Trust and refresh");
  expect(send).toHaveBeenLastCalledWith("POST", path, config);
  expect(container.textContent).toContain("Never updated");
  expect(container.textContent).not.toContain("0 models");

  send.mockRejectedValueOnce(new ApiRequestError(409, "server_replaced", "Server was replaced"));
  get.mockResolvedValueOnce({ generation: 2, servers: [failed] });
  await click("Retry");
  expect(container.textContent).toContain("Server was replaced");

  send.mockRejectedValueOnce(new ApiRequestError(404, "unknown_model_server", "Server removed"));
  await click("Retry");
  expect(container.textContent).not.toContain(config.endpoint);
});
