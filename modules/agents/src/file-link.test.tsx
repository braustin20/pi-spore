// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import type { ChatMessage } from "@pi-spore/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasArtifactScheme } from "./links.js";
import { MessageList } from "./messages.js";
import { agentsWeb } from "./web.js";
import { type AgentsWeb, AgentsWebKey } from "./web-contract.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const reply = (text: string): ChatMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
});

let container: HTMLElement | undefined;
afterEach(() => container?.remove());

async function show(text: string, api: Partial<ApiClient> = {}) {
  container = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    createRoot(container as HTMLElement).render(
      <ApiContext value={api as ApiClient}>
        <MessageList agentId="a1" workspaceId="w1" messages={[reply(text)]} running={[]} />
      </ApiContext>,
    );
  });
  return container;
}

describe("links to Markdown files in a message", () => {
  it("stay plain links while no module sets a file link", async () => {
    const root = await show("Read [the plan](docs/plan.md).");
    const link = root.querySelector("a");
    expect(link?.getAttribute("href")).toBe("docs/plan.md");
    expect(root.querySelector("[data-file-link]")).toBeNull();
  });

  it("never sends an unbound or malformed artifact URL to a file, image or browser link", async () => {
    expect.soft(hasArtifactScheme("\u0001artifact%3Aworkspace/x.md")).toBe(true);
    expect.soft(hasArtifactScheme("other%zz:workspace/x.md")).toBe(true);
    for (const path of [
      "artifact.md",
      "artifact/x.png",
      "artifact/notes.md",
      "artifact.png",
      "art%zzfact.md",
      "file:///tmp/x%20y.md",
      "https://example.org/a%20b.png",
    ]) {
      expect(hasArtifactScheme(path), path).toBe(false);
    }
    const invalid = [
      "project/no-context.md",
      "other/a.md",
      "workspace/../a.md",
      "workspace/%2e%2e/a.md",
      "workspace/%252E%252E/a.md",
      "workspace/a%2fb.md",
      "workspace/a%5Cb.md",
      "workspace/./x",
      "workspace//tmp/x.md",
      "workspace/C:/x.md",
      "workspace/%00",
      "workspace/%zz",
      "workspace/a?ownerId=x",
      "workspace/notes.md#title",
      `workspace/${"a".repeat(256)}`,
      "//workspace/other/file.md",
    ];
    agentsWeb.setup({
      provide: (_: unknown, web: AgentsWeb) => {
        web.setArtifactLink(() => <button type="button">Artifact</button>);
        web.setFileLink(() => <button type="button">File</button>);
      },
      use: () => ({ setMain() {}, setStatus() {}, addSection() {} }),
    } as unknown as WebHost);
    const getBlob = vi.fn().mockRejectedValue(new Error("Unexpected image request"));
    const view = await show(
      [
        ...invalid.map((path) => `[bad](artifact:${path})`),
        "![x](artifact:workspace/x.png) [x](ARTIFACT:workspace/x.md) [x](artifact%3Aworkspace/x.md)",
        "[x](artifact%253Aworkspace/x.md) [x](artifact%253Aworkspace/x.png)",
        "![x](%2520%2561rtifact%25253aworkspace/x.png) [x](art%09ifact%25%33%41project/a)",
        "[x](\u0000artifact%3Aworkspace/x.html) [x](artifact%zz%3Aworkspace/x.md)",
        "[x](artifact%zz%3Aworkspace/x.png) ![x](artifact%zz%3Aworkspace/image.png)",
        "[x](art%zzifact%253Aproject/report.html) [x](%zzrtifact%3Aworkspace/x.md)",
        "[x](art%zzfact%3Aworkspace/x.png) ![x](art%zzfact%3Aworkspace/x.png)",
        "[x](javascript:alert) [x](data:text/html,unsafe) [ok](https://example.org)",
      ].join(" "),
      { getBlob },
    );
    expect.soft(view.querySelector("button, img, iframe")).toBeNull();
    expect.soft(getBlob).not.toHaveBeenCalled();
    expect([...view.querySelectorAll("[href]")].map((a) => a.getAttribute("href"))).toEqual([
      "https://example.org",
    ]);
  });

  it("render the file link component with the workspace id and the path", async () => {
    let web: AgentsWeb | undefined;
    agentsWeb.setup({
      provide: (key: unknown, impl: AgentsWeb) => {
        if (key === AgentsWebKey) web = impl;
      },
      use: () => ({ setMain: () => {}, setStatus: () => {}, addSection: () => {} }),
    } as unknown as WebHost);
    web?.setFileLink(({ workspaceId, path, children }) => (
      <span data-file-link={`${workspaceId}:${path}`}>{children}</span>
    ));

    const root = await show(
      "Read [the plan](docs/PLAN.MD), [a site](https://example.com/x.md), and [notes](notes.txt).",
    );
    const linked = root.querySelectorAll("[data-file-link]");
    expect(linked).toHaveLength(1);
    expect(linked[0]?.getAttribute("data-file-link")).toBe("w1:docs/PLAN.MD");
    expect(linked[0]?.textContent).toBe("the plan");
    expect([...root.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "https://example.com/x.md",
      "notes.txt",
    ]);
  });
});
