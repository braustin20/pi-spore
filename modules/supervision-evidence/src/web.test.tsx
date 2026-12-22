// @vitest-environment happy-dom
import { artifactsWeb } from "@pi-spore/mod-artifacts/web";
import { attentionWeb } from "@pi-spore/mod-attention/web";
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import { type Inbox, NON_CODE_APPROVAL } from "@pi-spore/shared";
import { TooltipProvider } from "@pi-spore/ui";
import { act, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { supervisionEvidenceWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("reads the exact submission on Home and sends an unedited acceptance or a return note", async () => {
  const inbox: Inbox = {
    interrupted: [],
    running: [],
    items: [
      {
        kind: "approval",
        at: 1,
        agentId: "a",
        chat: { id: "a", kind: "worker", active: true },
        workspace: { id: "w", name: "Audit", projectName: "Example", state: "active" },
        approval: {
          id: "r",
          kind: NON_CODE_APPROVAL,
          agentId: "a",
          workspaceId: "w",
          state: "open",
          createdAt: 1,
          title: "Review non-code result: Accessibility audit",
          reason: "Accepting counts this version toward dependent work.",
          subject: { fileName: "audit.md", version: 2 },
        },
      },
    ],
  };
  const getBlob = vi.fn(async () => new Blob(["# Findings"]));
  const send = vi.fn(async (_method: string, path: string) => {
    if (path.endsWith("/approve")) throw new Error("Result changed");
  });
  const api: Partial<ApiClient> = {
    get: async () => undefined,
    getBlob,
    send,
    subscribe: (_topic, onEvent) => {
      onEvent({ type: "inbox", inbox });
      return () => {};
    },
  };
  let Home: ComponentType | undefined;
  const services = new Map<unknown, unknown>();
  const other = {
    useProjectAgentData: () => ({ projects: [], workspaces: [] }),
    addTab: vi.fn(),
    setFileLink: vi.fn(),
    setUserWaits: vi.fn(),
    addChatPanel: vi.fn(),
  };
  const host = {
    api,
    provide: (key: unknown, value: unknown) => services.set(key, value),
    use: (key: unknown) => services.get(key) ?? other,
    addPage: (page: { component: ComponentType }) => {
      Home = page.component;
    },
  } as unknown as WebHost;
  attentionWeb.setup(host);
  artifactsWeb.setup(host);
  supervisionEvidenceWeb.setup(host);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const click = async (text: string) =>
    act(async () => {
      const button = [...document.querySelectorAll("button")].find(
        (b) => b.textContent === text || b.getAttribute("aria-label") === text,
      );
      if (!button) throw new Error(`Missing button: ${text}`);
      button.click();
    });
  try {
    await act(async () => {
      if (!Home) throw new Error("Missing Home");
      root.render(
        <ApiContext value={api as ApiClient}>
          <TooltipProvider>
            <Home />
          </TooltipProvider>
        </ApiContext>,
      );
    });
    expect(container.textContent).toContain("Read audit.md · Version 2");
    await click("Read audit.md");
    expect(getBlob).toHaveBeenCalledWith("supervision-evidence/results/r");
    expect(document.querySelector("[role=dialog] h1")?.textContent).toBe("Findings");
    await click("Close");
    await click("Accept result");
    expect(send).toHaveBeenCalledWith("POST", "attention/approvals/r/approve", {});
    expect(container.textContent).toContain("Result changed");
    const note = container.querySelector("textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        note,
        " Check focus ",
      );
      note?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Return");
    expect(send).toHaveBeenCalledWith("POST", "attention/approvals/r/decline", {
      note: "Check focus",
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
