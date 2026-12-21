// @vitest-environment happy-dom
import { type AttentionWeb, attentionWeb } from "@pi-spore/mod-attention/web";
import { type ApiClient, ApiContext, type WebHost, type WebPage } from "@pi-spore/module-api";
import { TooltipProvider } from "@pi-spore/ui";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { messagingWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("shows plain assistant text on Home and sends the answer only to its named destination", async () => {
  const text = "<a href='/unsafe'>link</a>";
  const send = vi.fn(async () => undefined);
  const api = {
    send,
    subscribe(_: string, listener: (event: unknown) => void) {
      listener({
        type: "inbox",
        inbox: {
          items: [
            {
              kind: "notice",
              source: "messaging",
              id: "attempt",
              at: 1,
              title: "Question",
              href: "#/",
              messaging: {
                assistant: "Helper",
                project: "Atlas",
                assistantId: "A",
                projectId: "P",
                grantId: "G",
                requestId: "Q",
                state: "waiting",
                kind: "question",
                text,
              },
            },
          ],
          interrupted: [],
          running: [],
        },
      });
      return () => {};
    },
  } as unknown as ApiClient;
  let attention: AttentionWeb | undefined;
  let page: WebPage | undefined;
  attentionWeb.setup({
    api,
    use: () => ({
      useProjectAgentData: () => ({ projects: [], workspaces: [] }),
      addChatPanel() {},
      setUserWaits() {},
    }),
    provide: (_: unknown, impl: AttentionWeb) => (attention = impl),
    addPage: (added: WebPage) => (page = added),
  } as unknown as WebHost);
  messagingWeb.setup({ use: () => attention } as unknown as WebHost);
  if (!page) throw new Error("Missing Home");
  const Home = page.component;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ApiContext value={api}>
          <TooltipProvider>
            <Home params={{}} />
          </TooltipProvider>
        </ApiContext>,
      ),
    );
    expect(container.textContent).toContain(text);
    expect(container.textContent).toContain("Atlas");
    const box = container.querySelector("textarea");
    expect(box?.closest("label")?.textContent).toContain("Helper");
    const button = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Send answer",
    );
    expect(button?.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        box,
        "Use main",
      );
      box?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button?.click());
    expect(send).toHaveBeenCalledWith("POST", "messaging/assistants/A/projects/P/home", {
      grantId: "G",
      requestId: "Q",
      attempt: "attempt",
      action: "answer",
      text: "Use main",
    });
  } finally {
    await act(async () => root.unmount());
  }
});
