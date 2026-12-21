// @vitest-environment happy-dom
import { workspacesWeb } from "@pi-spore/mod-workspaces/web";
import {
  type ApiClient,
  ApiContext,
  ApiRequestError,
  type WebHost,
  type WebPage,
} from "@pi-spore/module-api";
import type { MemoryNote, MemoryReceipt, MemorySummary, Project } from "@pi-spore/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { memoryWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const pages: WebPage[] = [];
workspacesWeb.setup({
  provide: (_key: unknown, view: unknown) =>
    memoryWeb.setup({ use: () => view } as unknown as WebHost),
  addPage: (page: WebPage) => pages.push(page),
} as unknown as WebHost);

const projects: Project[] = ["Orchard", "Meadow"].map((name, index) => ({
  id: String(index).repeat(26),
  name,
  slug: name.toLowerCase(),
  path: `/tmp/${name}`,
  vcs: "git",
  traits: [],
  createdAt: 0,
}));
const projectId = "0".repeat(26);
const collection = `memory/projects/${projectId}`;
const original: MemoryNote = {
  format: 1,
  id: "A".repeat(26),
  owner: { scope: "project", projectId },
  title: "Build cache",
  status: "verified",
  source: { kind: "Test run", reference: "run-42", evidence: "Clean build passed" },
  conditions: "Toolchain 2 only",
  createdAt: 0,
  updatedAt: 0,
  revision: 1,
  version: "a".repeat(64),
  body: "<img src=x> ![image](https://example.org/image.png)",
};
function summary({ id, owner, title, status, updatedAt, revision }: MemoryNote): MemorySummary {
  return { id, owner, title, status, updatedAt, revision };
}
function receipt({ id, owner, revision, version }: MemoryNote): MemoryReceipt {
  return { id, owner, revision, version };
}

let root: Root;
let container: HTMLElement;
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
});

async function mount(get: ApiClient["get"], send = vi.fn<ApiClient["send"]>()) {
  const Page = pages.find((page) => page.path === "/project-agents/:projectId/memory")?.component;
  if (!Page) throw new Error("Missing Memory route");
  const api = {
    get: async (path: string) => (path === "projects" ? { projects } : get(path)),
    send,
    subscribe: () => () => {},
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const show = (id: string) =>
    act(async () => {
      root.render(
        <ApiContext value={api}>
          <Page params={{ projectId: id }} />
        </ApiContext>,
      );
    });
  await show(projectId);
  return show;
}

function button(label: string) {
  const target = [...document.querySelectorAll("button")].find((node) =>
    node.textContent.startsWith(label),
  );
  if (!target) throw new Error(`Missing button: ${label}`);
  return target;
}
const click = (label: string) => act(async () => button(label).click());
function fill(selector: string, text: string) {
  const field = container.querySelector(selector);
  if (!field) throw new Error(`Missing ${selector}`);
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, text);
    field.dispatchEvent(
      new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
}

it("defaults to project scope and names the impact of creating and forgetting a global preference", async () => {
  const fields = { title: "Short summaries", body: "Use three lines.", conditions: "" };
  const saved: MemoryNote = {
    ...original,
    ...fields,
    owner: { scope: "global" },
    status: "user-confirmed",
    source: { kind: "user", reference: "Workbench" },
  };
  const send = vi.fn<ApiClient["send"]>().mockResolvedValue(receipt(saved));
  await mount(
    async (path) =>
      path === collection
        ? { notes: send.mock.calls.length === 1 ? [summary(saved)] : [], errors: [] }
        : saved,
    send,
  );
  await click("+ New");
  expect(container.querySelector("select")?.value).toBe("project");
  fill("select", "global");
  fill("input", fields.title);
  fill("textarea", fields.body);
  expect(container.textContent).toContain("Applies to every project");
  await click("Save for all projects");
  expect(send).toHaveBeenCalledWith("POST", collection, { ...fields, scope: "global" });
  expect(container.textContent).toContain("Global preferences (1)");
  await click("Edit");
  expect(container.querySelector("select")).toBeNull();
  expect(button("Save for all projects").disabled).toBe(false);
  await click("Cancel");
  await click("Forget…");
  const dialog = document.querySelector("[role=alertdialog]");
  expect(dialog?.textContent).toContain("Forget “Short summaries” for all projects?");
  expect(dialog?.textContent).toContain("Messages already delivered");
  await click("Forget for all projects");
  expect(send).toHaveBeenCalledWith("DELETE", `${collection}/global/${saved.id}`, {
    version: saved.version,
  });
  expect(container.textContent).not.toContain(saved.title);
});

it("keeps a correction through a conflict and requires fresh review before saving or forgetting", async () => {
  let current = original;
  const path = `${collection}/project/${original.id}`;
  const changed = new ApiRequestError(409, "memory_changed", "Changed");
  const send = vi.fn<ApiClient["send"]>().mockRejectedValueOnce(changed);
  await mount(
    async (url) => (url === collection ? { notes: [summary(current)], errors: [] } : current),
    send,
  );
  await click(original.title);
  expect(container.textContent).toContain(original.body);
  expect(container.querySelector("article img,article a")).toBeNull();
  await click("Edit");
  fill("textarea", "Draft correction");
  current = { ...original, version: "b".repeat(64), body: "Edited on disk" };
  await click("Save correction");
  expect(send).toHaveBeenCalledWith("PUT", path, {
    version: original.version,
    title: original.title,
    body: "Draft correction",
    conditions: original.conditions,
  });
  expect(button("Save correction").disabled).toBe(true);
  await click("Review latest version");
  expect(container.textContent).toContain(current.body);
  expect(container.querySelector("textarea")?.value).toBe("Draft correction");
  expect(button("Save correction").disabled).toBe(true);
  await click("Keep draft against this version");
  const reviewed = current.version;
  current = {
    ...current,
    body: "Draft correction",
    version: "c".repeat(64),
    status: "user-confirmed",
    correctedAt: 1,
    correctedBy: { kind: "user", reference: "Home approval 123" },
    revision: 2,
  };
  send.mockResolvedValueOnce(receipt(current)).mockRejectedValueOnce(changed);
  await click("Save correction");
  expect(send).toHaveBeenLastCalledWith(
    "PUT",
    path,
    expect.objectContaining({ version: reviewed, body: current.body }),
  );
  const text = container.querySelector("article")?.textContent;
  expect(text).toContain("User-confirmed · Revision 2");
  expect(text).toContain("Test run · run-42");
  expect(text).toContain("Clean build passed");
  expect(text).toContain("Home approval 123");
  expect(text).toContain("predate this correction");
  await click("Forget…");
  expect(document.querySelector("[role=alertdialog]")?.textContent).toContain("from Orchard?");
  await click("Forget note");
  expect(container.textContent).not.toContain("Forget…");
  current = { ...current, title: "Another correction", version: "d".repeat(64) };
  await click("Retry");
  expect(container.querySelector("article")?.textContent).toContain(current.title);
  expect(send).toHaveBeenCalledTimes(3);
});

it("retries broken files alongside healthy notes and isolates pending reads and drafts across projects", async () => {
  const issue = {
    owner: { scope: "global" },
    id: "broken",
    path: "memory/global/broken.md",
    problem: "Invalid metadata",
  };
  const pending = Promise.withResolvers<MemoryNote>();
  let repaired = false;
  const show = await mount(async (path) => {
    if (path === collection) return { notes: [summary(original)], errors: repaired ? [] : [issue] };
    if (path.endsWith(original.id)) return pending.promise;
    return { notes: [], errors: [] };
  });
  expect(container.textContent).toContain("Global · broken");
  expect(container.textContent).toContain(issue.path);
  expect(container.textContent).toContain(issue.problem);
  expect(container.textContent).toContain(original.title);
  repaired = true;
  await click("Retry");
  expect(container.textContent).not.toContain(issue.path);
  await click(original.title);
  await show("1".repeat(26));
  await click("+ New");
  fill("textarea", "Meadow draft");
  await act(async () => pending.resolve(original));
  expect(container.textContent).not.toContain(original.title);
  expect(container.querySelector("textarea")?.value).toBe("Meadow draft");
  await show(projectId);
  await click("+ New");
  expect(container.querySelector("textarea")?.value).toBe("");
  await click("Cancel");
  await click(original.title);
  await click("‹ Notes");
  expect(document.activeElement).toBe(button(original.title));
});
