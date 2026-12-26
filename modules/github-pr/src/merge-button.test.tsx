// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import type { PrStatus, Workspace } from "@pi-spore/shared";
import { TooltipProvider } from "@pi-spore/ui";
import type { ComponentType } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubPrWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NoNote = () => null;
const headId = "a".repeat(40);
const workspace = { id: "W1" } as Workspace;

const status = (mergeBlocked?: string, mergeWhenReady = false): PrStatus => ({
  workspaceId: "W1",
  publishable: true,
  defaults: { title: "Work", body: "" },
  pr: {
    number: 12,
    url: "https://github.com/owner/repo/pull/12",
    title: "Work",
    state: "open",
    draft: false,
    line: "spore/work",
    base: "main",
    headId,
    review: "none",
    mergeable: "mergeable",
    checks: [],
  },
  ...(mergeBlocked ? { mergeBlocked } : {}),
  mergeWhenReady,
  watch: { state: "off", tries: 0, maxTries: 3 },
  tries: [],
  local: { headId, uncommitted: 0 },
});

let container: HTMLElement | undefined;
afterEach(() => {
  container?.remove();
  vi.restoreAllMocks();
});

async function render(shown: PrStatus) {
  let tab: ComponentType<{ workspace: Workspace }> | undefined;
  const view = {
    addTab: (added: { component: typeof tab }) => (tab = added.component),
    addPanel: () => {},
    addApprovalView: () => {},
    DeclineNote: NoNote,
  };
  githubPrWeb.setup({ use: () => view } as unknown as WebHost);
  if (!tab) throw new Error("the github-pr module did not add its tab");
  const Tab = tab;
  const send = vi.fn(async (_method: string, path: string) =>
    path.endsWith("/update-preview") ? { diff: "pending", blocked: "Needs review" } : shown,
  );
  let publish!: (status: PrStatus) => void;
  const api = {
    get: async () => shown,
    send,
    subscribe: (_topic: string, notify: (raw: unknown) => void) => {
      publish = (status) => notify({ type: "status", status });
      return () => {};
    },
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    createRoot(container as HTMLElement).render(
      <ApiContext value={api}>
        <TooltipProvider>
          <Tab workspace={workspace} />
        </TooltipProvider>
      </ApiContext>,
    );
  });
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Merge",
  );
  if (!button) throw new Error("the Merge button did not render");
  return { button, send, publish };
}

it("keeps the update preview across watch polls until a tip changes or the user refreshes", async () => {
  const shown = status();
  shown.task = {
    repository: "owner/repo",
    armed: false,
    revoked: false,
    locked: false,
    detail: "Open",
  };
  shown.local.headId = "b".repeat(40);
  const { send, publish } = await render(shown);
  await act(async () => publish({ ...shown, watch: { ...shown.watch, polledAt: 10 } }));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    "POST",
    "github-pr/workspaces/W1/update-preview",
    {},
  );
  shown.local = { ...shown.local, headId: "c".repeat(40) };
  await act(async () => publish({ ...shown }));
  expect(send).toHaveBeenCalledTimes(2);
  await act(async () =>
    container?.querySelector<HTMLButtonElement>('[aria-label="Refresh from GitHub"]')?.click(),
  );
  expect(send).toHaveBeenCalledTimes(3);
});

describe("the Merge button", () => {
  it("is disabled while the PR cannot merge", async () => {
    const { button } = await render(status("Checks are still running: test"));
    expect(button.disabled).toBe(true);
  });

  it("asks first, sends nothing on no, and posts the head the user saw on yes", async () => {
    const { button, send } = await render(status());
    expect(button.disabled).toBe(false);

    const dialogButton = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find(
        (candidate) => candidate.textContent === label,
      );
    await act(async () => button.click());
    expect(document.querySelector("[role=alertdialog]")?.textContent).toContain(
      "Merge #12 into main with a merge commit?",
    );
    const cancel = dialogButton("Cancel");
    if (!cancel) throw new Error("the dialog has no Cancel button");
    await act(async () => cancel.click());
    expect(send).not.toHaveBeenCalled();

    await act(async () => button.click());
    const merge = dialogButton("Merge");
    if (!merge) throw new Error("the dialog has no Merge button");
    await act(async () => merge.click());
    expect(send).toHaveBeenCalledWith("POST", "github-pr/workspaces/W1/merge", {
      confirm: true,
      headId,
    });
  });
});
