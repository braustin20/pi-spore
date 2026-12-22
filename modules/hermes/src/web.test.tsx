// @vitest-environment happy-dom
import { projectsWeb, type SettingsPageView } from "@pi-spore/mod-projects/web";
import { type ApiClient, ApiContext, type WebHost, type WebPage } from "@pi-spore/module-api";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { hermesWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const pages: WebPage[] = [];
let settings: SettingsPageView;
const host = {
  provide: (_: unknown, view: SettingsPageView) => (settings = view),
  use: () => settings,
  addPage: (page: WebPage) => pages.push(page),
} as unknown as WebHost;
projectsWeb.setup(host);
hermesWeb.setup(host);

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("shows history only with local records and opens plain text detail and back on a phone", async () => {
  settings.addExternalAgentsPage(({ children }) => <>{children}</>);
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  const base = "/settings/external-agents";
  const history = `${base}/history`;
  const detail = `${history}/:group/:id`;
  const row = { title: "Notes", state: "completed", createdAt: 1 };
  const get = vi.fn(async (path: string): Promise<unknown> => {
    if (path === "hermes/history")
      return { handoffs: [{ ...row, id: "h", title: "Check" }], sessions: [{ ...row, id: "s" }] };
    if (path === "hermes/history/sessions/s")
      return { prompts: [{ createdAt: 1, state: "completed", input: "<img src=sample>" }] };
    if (path === "hermes/history/handoffs/h")
      return {
        direction: "out",
        request: "Review",
        result: "Done",
        sessionId: null,
        resolution: null,
      };
    throw new Error(path);
  });
  const api = { get } as unknown as ApiClient;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  async function visit(path: string, params: Record<string, string> = {}) {
    const Page = pages.find((page) => page.path === path)?.component;
    if (!Page) throw new Error(path);
    await act(async () =>
      root.render(
        <ApiContext value={api}>
          <Page key={JSON.stringify(params) + path} params={params} />
        </ApiContext>,
      ),
    );
  }
  get.mockResolvedValueOnce({ handoffs: [], sessions: [] });
  await visit(base);
  expect(container.querySelector("a")).toBeNull();
  await visit(history);
  await visit(base);
  expect(container.querySelector("a")?.getAttribute("href")).toBe(`#${history}`);
  await visit(history);
  expect(container.textContent).toContain("Read only");
  expect(container.querySelector("article")).toBeNull();
  expect(container.querySelector(`a[href="#${history}/sessions/s"]`)).not.toBeNull();
  await visit(detail, { group: "sessions", id: "s" });
  expect(container.querySelector("nav, img, button")).toBeNull();
  expect(container.textContent).toContain("<img src=sample>");
  expect(container.querySelector("details")?.textContent).toContain("original profile");
  expect(container.querySelector("a")?.getAttribute("href")).toBe(`#${history}`);
  await visit(history);
  expect(container.querySelector(`a[href="#${history}/handoffs/h"]`)).not.toBeNull();
  await visit(detail, { group: "handoffs", id: "h" });
  expect(container.textContent).toContain("Review");
  expect(container.textContent).toContain("Done");
  await visit(detail, { group: "sessions", id: "missing" });
  expect(container.textContent).toContain("unavailable");
  expect(container.textContent).not.toContain("Review");
  await act(async () => root.unmount());
});
