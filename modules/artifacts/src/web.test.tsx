// @vitest-environment happy-dom
import { type AgentsWeb, AgentsWebKey, agentsWeb } from "@pi-spore/mod-agents/web";
import {
  type ArtifactLink,
  type AttentionWeb,
  AttentionWebKey,
  attentionWeb,
} from "@pi-spore/mod-attention/web";
import {
  type WorkspaceMainProps,
  type WorkspaceTab,
  WorkspaceViewKey,
} from "@pi-spore/mod-workspaces/web";
import { type ApiClient, ApiContext, ApiRequestError, type WebHost } from "@pi-spore/module-api";
import type {
  ArtifactInfo,
  ArtifactsEvent,
  Inbox,
  LinkedArtifact,
  Workspace,
} from "@pi-spore/shared";
import { PhoneHeaderSlot, TooltipProvider } from "@pi-spore/ui";
import type { ComponentType } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactView } from "./viewer.js";
import { artifactsWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspace: Workspace = {
  id: "w1",
  projectId: "p1",
  name: "Work",
  slug: "work",
  isolation: "new",
  planner: false,
  path: "/tmp/work",
  state: "active",
  createdAt: 0,
  updatedAt: 0,
};

const info = (scope: ArtifactInfo["scope"], path: string, more: Partial<ArtifactInfo> = {}) => ({
  scope,
  ownerId: scope === "workspace" ? "w1" : "p1",
  path,
  bytes: 2048,
  updatedAt: 0,
  ...more,
});

let container: HTMLElement | undefined;
let root: Root | undefined;
beforeEach(() => {
  URL.createObjectURL = () => "blob:fake";
  URL.revokeObjectURL = () => {};
});
afterEach(async () => {
  // Unmount, so a dialog in the document body does not stay for the next test.
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  vi.restoreAllMocks();
  window.location.hash = "";
});

async function render(node: React.ReactNode, api: Partial<ApiClient>) {
  container = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    root = createRoot(container as HTMLElement);
    root.render(<ApiContext value={api as ApiClient}>{node}</ApiContext>);
  });
  return container;
}

const local = (value: boolean) => vi.fn(async () => ({ local: value }));

const bytes = (text: string) => async () => new Blob([text]);

describe("ArtifactView", () => {
  it("renders Markdown as HTML elements", async () => {
    const root = await render(<ArtifactView source="s" name="plan.md" />, {
      getBlob: bytes("# Plan\n\nDo it."),
    });
    expect(root.querySelector("h1")?.textContent).toBe("Plan");
  });

  it("shows a Markdown image as a plain link, never an img", async () => {
    const root = await render(<ArtifactView source="s" name="plan.md" />, {
      getBlob: bytes("![chart](https://example.com/c.png)"),
    });
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("a")?.getAttribute("href")).toBe("https://example.com/c.png");
  });

  it("puts HTML in an iframe whose sandbox grants nothing", async () => {
    const root = await render(<ArtifactView source="s" name="page.html" />, {
      getBlob: bytes("<script>alert(1)</script><p>hi</p>"),
    });
    const frame = root.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("");
    expect(frame?.getAttribute("sandbox")).not.toContain("allow-scripts");
    expect(frame?.getAttribute("srcdoc")).toContain("<p>hi</p>");
  });

  it("puts other files in a pre", async () => {
    const root = await render(<ArtifactView source="s" name="data.json" />, {
      getBlob: bytes('{"a": 1}'),
    });
    expect(root.querySelector("pre")?.textContent).toBe('{"a": 1}');
  });

  it("shows an image through a blob URL", async () => {
    const root = await render(<ArtifactView source="s" name="shot.PNG" />, {
      getBlob: bytes("png"),
    });
    expect(root.querySelector("img")?.getAttribute("src")).toBe("blob:fake");
  });

  it("shows the error of a failed fetch", async () => {
    const root = await render(<ArtifactView source="s" name="plan.md" />, {
      getBlob: async () => {
        throw new ApiRequestError(404, "not_found", "No such artifact");
      },
    });
    expect(root.textContent).toContain("No such artifact");
  });
});

const noChat = { setFileLink() {}, setArtifactLink() {}, setProjectArtifacts() {} };

describe("the Artifacts tab", () => {
  function tab(): WorkspaceTab {
    let added: WorkspaceTab | undefined;
    artifactsWeb.setup({
      use: (key: unknown) => {
        if (key === WorkspaceViewKey) return { addTab: (each: WorkspaceTab) => (added = each) };
        if (key === AgentsWebKey) return noChat;
        if (key === AttentionWebKey) return { setArtifactLink: () => {} };
        throw new Error("unexpected interface");
      },
    } as unknown as WebHost);
    if (!added) throw new Error("the artifacts module did not add its tab");
    return added;
  }

  const event: ArtifactsEvent = {
    type: "artifacts",
    workspace: [info("workspace", "notes/plan.md"), info("workspace", "old.md")],
    project: [info("project", "design.md", { promotedFrom: "w0" })],
  };

  it("lists both scopes, and Promote sends the path", async () => {
    const send = vi.fn(async () => ({}));
    const Tab = tab().component;
    const root = await render(<Tab workspace={workspace} />, {
      subscribe: (topic, onEvent) => {
        expect(topic).toBe("artifacts:w1");
        onEvent(event);
        return () => {};
      },
      get: local(false),
      send,
    });
    expect(root.textContent).toContain("This workspace");
    expect(root.textContent).toContain("notes/plan.md");
    expect(root.textContent).toContain("Project");
    expect(root.textContent).toContain("design.md");
    expect(root.textContent).toContain("promoted from w0");

    const promote = root.querySelector("button");
    expect(promote?.textContent).toBe("Promote to project");
    await act(async () => promote?.click());
    expect(send).toHaveBeenCalledWith("POST", "artifacts/workspaces/w1/promote", {
      path: "notes/plan.md",
    });
  });

  it("shows the server's message when the project already has the file", async () => {
    const Tab = tab().component;
    const root = await render(<Tab workspace={workspace} />, {
      subscribe: (_topic, onEvent) => {
        onEvent(event);
        return () => {};
      },
      get: local(false),
      send: async () => {
        throw new ApiRequestError(409, "artifact_exists", "The project already has notes/plan.md");
      },
    });
    await act(async () => root.querySelector("button")?.click());
    expect(root.querySelector("[role=alert]")?.textContent).toContain(
      "The project already has notes/plan.md",
    );
  });

  const openFolderButtons = (root: HTMLElement) =>
    [...root.querySelectorAll("button")].filter((b) => b.textContent === "Open folder");

  it("shows Open folder on every row when the request is local, and sends the path", async () => {
    const send = vi.fn(async () => ({ ok: true }));
    const Tab = tab().component;
    const root = await render(<Tab workspace={workspace} />, {
      subscribe: (_topic, onEvent) => {
        onEvent(event);
        return () => {};
      },
      get: local(true),
      send,
    });
    const buttons = openFolderButtons(root);
    expect(buttons).toHaveLength(3);
    const design = buttons.find((b) => b.closest("li")?.textContent?.includes("design.md"));
    await act(async () => design?.click());
    expect(send).toHaveBeenCalledWith("POST", "artifacts/projects/p1/open-folder", {
      path: "design.md",
    });
  });

  it("hides Open folder when the request is not local", async () => {
    const Tab = tab().component;
    const root = await render(<Tab workspace={workspace} />, {
      subscribe: (_topic, onEvent) => {
        onEvent(event);
        return () => {};
      },
      get: local(false),
    });
    expect(openFolderButtons(root)).toHaveLength(0);
  });

  it("shows the message of a failed Open folder", async () => {
    const Tab = tab().component;
    const root = await render(<Tab workspace={workspace} />, {
      subscribe: (_topic, onEvent) => {
        onEvent(event);
        return () => {};
      },
      get: local(true),
      send: async () => {
        throw new ApiRequestError(500, "open_failed", "No file manager found");
      },
    });
    await act(async () => openFolderButtons(root)[0]?.click());
    expect(root.querySelector("[role=alert]")?.textContent).toContain("No file manager found");
  });

  it("opens a row in the viewer", async () => {
    const getBlob = vi.fn(async () => new Blob(["# Design"]));
    const Tab = tab().component;
    const root = await render(<Tab workspace={workspace} />, {
      subscribe: (_topic, onEvent) => {
        onEvent(event);
        return () => {};
      },
      get: local(false),
      getBlob,
    });
    const row = [...root.querySelectorAll("a")].find((a) => a.textContent?.includes("design.md"));
    await act(async () => row?.click());
    expect(getBlob).toHaveBeenCalledWith("artifacts/projects/p1/file?path=design.md");
    expect(root.querySelector("h1")?.textContent).toBe("Design");
  });

  it("says plainly when both lists are empty", async () => {
    const Tab = tab().component;
    const root = await render(<Tab workspace={workspace} />, {
      subscribe: (_topic, onEvent) => {
        onEvent({ type: "artifacts", workspace: [], project: [] });
        return () => {};
      },
      get: local(false),
    });
    expect(root.textContent).toContain("No artifacts yet");
  });
});

describe("a file a question links", () => {
  function link(): ArtifactLink {
    let set: ArtifactLink | undefined;
    artifactsWeb.setup({
      use: (key: unknown) => {
        if (key === WorkspaceViewKey) return { addTab: () => {} };
        if (key === AgentsWebKey) return noChat;
        if (key === AttentionWebKey)
          return { setArtifactLink: (component: ArtifactLink) => (set = component) };
        throw new Error("unexpected interface");
      },
    } as unknown as WebHost);
    if (!set) throw new Error("the artifacts module did not set the question's artifact link");
    return set;
  }

  async function open(artifact: LinkedArtifact) {
    const getBlob = vi.fn(async () => new Blob(["# Plan A"]));
    const Link = link();
    const root = await render(<Link artifact={artifact}>Read a.md</Link>, { getBlob });
    const button = root.querySelector("button");
    expect(button?.textContent).toBe("Read a.md");
    await act(async () => button?.click());
    // The dialog sits in the document body, outside the card.
    expect(document.querySelector("[role=dialog] h1")?.textContent).toBe("Plan A");
    return getBlob;
  }

  it("opens a project file over the page", async () => {
    const getBlob = await open({ scope: "project", ownerId: "p1", path: "plans/a.md" });
    expect(getBlob).toHaveBeenCalledWith("artifacts/projects/p1/file?path=plans%2Fa.md");
  });

  it("opens a workspace file over the page", async () => {
    const getBlob = await open({ scope: "workspace", ownerId: "w1", path: "briefs/a.md" });
    expect(getBlob).toHaveBeenCalledWith("artifacts/workspaces/w1/file?path=briefs%2Fa.md");
  });
});

describe("artifact links in conversations", () => {
  async function chat(text: string, inspectedWorkspace?: Promise<unknown>) {
    const inspect = !!inspectedWorkspace;
    let Pane!: ComponentType<WorkspaceMainProps>;
    let agents!: AgentsWeb;
    agentsWeb.setup({
      provide: (_: unknown, web: AgentsWeb) => {
        agents = web;
      },
      use: () => ({
        setMain: (pane: typeof Pane) => {
          Pane = pane;
        },
        setStatus() {},
        addSection() {},
      }),
    } as unknown as WebHost);
    artifactsWeb.setup({
      use: (key: unknown) =>
        key === AgentsWebKey ? agents : { addTab() {}, setArtifactLink() {} },
    } as unknown as WebHost);
    if (inspect) window.location.hash = "#/workspaces/w1?pane=inspect%3Astage";
    const agent = {
      id: inspect ? "stage" : "planner",
      workspaceId: inspect ? "lane" : "w1",
      kind: inspect ? "stage" : "worker",
      role: inspect ? "worker" : "planner",
      status: "idle",
      active: true,
      createdAt: 0,
      statusSince: 0,
    };
    const getBlob = vi.fn(async (_path: string) => new Blob(["# First"]));
    const view = await render(
      <TooltipProvider>
        <PhoneHeaderSlot value={document.createElement("header")}>
          <Pane
            workspace={{ ...workspace, planner: !inspect }}
            {...(!inspect && {
              projectAgent: { name: "Sample", header: null, memoryHref: () => "#/memory" },
            })}
          />
        </PhoneHeaderSlot>
      </TooltipProvider>,
      {
        getBlob,
        get: async (path) => {
          if (path === "agents/stage") return { agent };
          if (path === "workspaces/lane") return inspectedWorkspace;
          return { agents: [agent] };
        },
        send: async () => ({}),
        subscribe(topic, emit) {
          if (topic === `agent-recent:${agent.id}`)
            emit({
              type: "snapshot",
              agent,
              chat: {
                messages: [{ role: "assistant", timestamp: 0, content: [{ type: "text", text }] }],
                running: [],
                busy: false,
                queue: { steering: [], followUp: [] },
              },
            });
          if (topic === "artifacts:w1")
            emit({
              type: "artifacts",
              workspace: [info("workspace", "private.md")],
              project: [
                info("project", "folder/read.md"),
                info("project", "foreign.md", { ownerId: "p2" }),
              ],
            });
          return () => {};
        },
      },
    );
    return { view, getBlob };
  }

  const button = (name: string) =>
    [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(name));
  const click = async (name: string) => act(async () => button(name)?.click());

  it("keeps the inspected speaker but not project links while the workspace lookup is pending or failed", async () => {
    const lookup = Promise.withResolvers<unknown>();
    const { view } = await chat("[Plan](artifact:project/a.md)", lookup.promise);
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    function checkTranscript() {
      const transcript = view.querySelector("[data-transcript]");
      expect(transcript?.textContent).toContain("Plan");
      expect(transcript?.querySelector("a, button")).toBeNull();
      const speaker = transcript?.querySelector("[data-speaker]");
      expect.soft(speaker?.querySelector("img")).toBeTruthy();
      expect.soft(speaker?.textContent).toBe(`Worker${time.format(0)}`);
    }
    checkTranscript();
    await act(async () => lookup.reject(new Error("Workspace unavailable")));
    checkTranscript();
  });

  it("opens current files from the inspected stage, not the surrounding project or workspace, and downloads only on request", async () => {
    const { view, getBlob } = await chat(
      "[Lie](artifact:workspace/reports/a%20b.html) [Lie](artifact:project/a.md)",
      Promise.resolve({ workspace: { ...workspace, id: "lane", projectId: "other" } }),
    );
    expect(view.textContent).not.toContain("Lie");
    expect(button("a b.html")?.textContent).toContain("Workspace artifact");
    expect(button("a.md")?.textContent).toContain("Project artifact");
    await click("a.md");
    expect(getBlob).toHaveBeenCalledWith("artifacts/projects/other/file?path=a.md");
    expect(document.querySelector("[role=dialog] h1")?.textContent).toBe("First");
    await click("Back to chat");
    const html = "<script>throw 1</script>";
    getBlob.mockResolvedValue(new Blob([html], { type: "text/html" }));
    const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const urls = vi.spyOn(URL, "createObjectURL");
    await click("a b.html");
    expect(getBlob).toHaveBeenLastCalledWith(
      "artifacts/workspaces/lane/file?path=reports%2Fa%20b.html",
    );
    const frame = document.querySelector("[role=dialog] iframe");
    expect(frame?.getAttribute("sandbox")).toBe("");
    expect(frame?.getAttribute("srcdoc")).toContain(html);
    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector("[role=dialog] a")).toBeNull();
    await click("Download original");
    expect(save.mock.instances[0]).toHaveProperty("download", "a b.html");
    const blob = urls.mock.calls[0]?.[0] as Blob;
    expect(blob.type).toBe("application/octet-stream");
    expect(await blob.text()).toBe(html);
  });

  it("keeps the draft and reading position, restricts Work to project files and handles failed reopens without exposing paths", async () => {
    const { view, getBlob } = await chat("[Plan](artifact:project/folder/read.md)");
    const panel = view.querySelector("aside");
    expect(panel?.textContent).toContain("folder/read.md");
    expect(panel?.textContent).not.toMatch(/private|foreign/);
    const box = view.querySelector("textarea") as HTMLTextAreaElement;
    const scroll = view.querySelector("section[aria-label=Chat] .overflow-y-auto") as HTMLElement;
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1800 },
      clientHeight: { value: 400 },
    });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        box,
        "Unsent",
      );
      box.dispatchEvent(new Event("input", { bubbles: true }));
      scroll.dispatchEvent(new Event("touchmove", { bubbles: true }));
      scroll.scrollTop = 300;
      scroll.dispatchEvent(new Event("scroll"));
      scroll.dispatchEvent(new Event("scrollend"));
    });
    await click("folder/read.md");
    expect(getBlob).toHaveBeenCalledWith("artifacts/projects/p1/file?path=folder%2Fread.md");
    await click("Back to chat");
    for (const [code, reason] of [
      [404, "No such"],
      [403, "blocked"],
      [413, "too large"],
    ] as const) {
      getBlob.mockRejectedValueOnce(new ApiRequestError(code, "error", "/private/path"));
      await click("read.md");
      const error = document.querySelector("[role=dialog] [role=alert]");
      expect(error?.textContent).toContain(reason);
      expect(error?.textContent).not.toContain("/private");
      expect(button("Download original")).toBeUndefined();
      await click("Back to chat");
    }
    getBlob.mockResolvedValue(new Blob(["# Updated"]));
    await click("read.md");
    expect(document.querySelector("[role=dialog] h1")?.textContent).toBe("Updated");
    await click("Back to chat");
    expect(view.querySelector("textarea")?.value).toBe("Unsent");
    expect(scroll.isConnected).toBe(true);
    expect(scroll.scrollTop).toBe(300);
  });
});

const DialogCard = () => null;

describe("a linked file on a question on Home", () => {
  /** Home of the real attention module, with the real artifact link the artifacts module sets on it. */
  function home(api: Partial<ApiClient>): ComponentType {
    let page: ComponentType | undefined;
    let attention: AttentionWeb | undefined;
    attentionWeb.setup({
      api,
      use: () => ({
        useNavigation: () => [],
        DialogCard,
        addChatPanel: () => {},
        setUserWaits: () => {},
        shownChat: () => undefined,
      }),
      provide: (_key: unknown, impl: AttentionWeb) => (attention = impl),
      addPage: (added: { path: string; component: ComponentType }) => {
        if (added.path === "/") page = added.component;
      },
    } as unknown as WebHost);
    artifactsWeb.setup({
      use: (key: unknown) => {
        if (key === WorkspaceViewKey) return { addTab: () => {} };
        if (key === AgentsWebKey) return noChat;
        if (key === AttentionWebKey) return attention;
        throw new Error("unexpected interface");
      },
    } as unknown as WebHost);
    if (!page) throw new Error("the attention module did not add its Home page");
    return page;
  }

  const inbox: Inbox = {
    items: [
      {
        kind: "question",
        at: 1,
        agentId: "A1",
        workspace: { id: "w1", name: "work", projectName: "proj", state: "active" },
        chat: { id: "C1", kind: "worker", active: true },
        question: {
          id: "Q1",
          agentId: "A1",
          workspaceId: "w1",
          question: "First?",
          steps: [
            { type: "text", prompt: "First?" },
            { type: "text", prompt: "Second?" },
          ],
          artifacts: [{ scope: "project", ownerId: "p1", path: "plans/a.md", label: "plan" }],
          state: "open",
          createdAt: 1,
        },
      },
    ],
    interrupted: [],
    running: [],
  };

  const answerBox = (root: HTMLElement) =>
    root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your answer"]');

  async function type(box: HTMLTextAreaElement | null, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        box,
        value,
      );
      box?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  const button = (root: HTMLElement, name: string) =>
    [...root.querySelectorAll("button")].find((each) => each.textContent?.includes(name));

  it("closes on Escape and leaves the question on its step with the draft", async () => {
    const api: Partial<ApiClient> = {
      get: async () => undefined,
      send: async () => undefined,
      subscribe: (_topic, onEvent) => {
        onEvent({ type: "inbox", inbox });
        return () => {};
      },
      getBlob: async () => new Blob(["# Plan A"]),
    };
    const Home = home(api);
    const root = await render(
      <TooltipProvider>
        <Home />
      </TooltipProvider>,
      api,
    );
    await act(async () => button(root, "First?")?.click());
    await type(answerBox(root), "red");
    await act(async () => button(root, "Next")?.click());
    await type(answerBox(root), "blue");
    expect(root.textContent).toContain("Step 2 of 2");

    await act(async () => button(root, "Read plan")?.click());
    const heading = document.querySelector("[role=dialog] h1");
    expect(heading?.textContent).toBe("Plan A");
    await act(async () => {
      heading?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(root.textContent).toContain("Step 2 of 2");
    expect(answerBox(root)?.value).toBe("blue");
    expect(button(root, "Read plan")).toBeDefined();
    await act(async () => button(root, "Back")?.click());
    expect(answerBox(root)?.value).toBe("red");
  });
});
