// @vitest-environment happy-dom
import { workspacesWeb } from "@pi-spore/mod-workspaces/web";
import { type ApiClient, ApiContext, type WebHost, type WebPage } from "@pi-spore/module-api";
import { PHONE_QUERY, PhoneHeader, THEMES } from "@pi-spore/ui";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  window.location.hash = "";
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function phone() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === PHONE_QUERY,
    addEventListener() {},
    removeEventListener() {},
  }));
}

async function renderApp(
  pages: readonly WebPage[] = [],
  get: () => Promise<unknown> = () => new Promise(() => {}),
  subscribe?: ApiClient["subscribe"],
): Promise<HTMLElement> {
  const api = { get, subscribe } as unknown as ApiClient;
  const div = document.body.appendChild(document.createElement("div"));
  container = div;
  root = createRoot(div);
  await act(async () => {
    root?.render(
      <ApiContext value={api}>
        <App pages={pages} />
      </ApiContext>,
    );
  });
  return div;
}

describe("the app top bar", () => {
  it("shows the spore logo and the name in the brand link", async () => {
    const app = await renderApp();
    const brand = app.querySelector('header a[href="#/"]');
    const logo = brand?.querySelector("svg");
    expect(logo?.getAttribute("aria-hidden")).toBe("true");
    // The logo: one core and five spores, five arms.
    expect(logo?.querySelectorAll("circle")).toHaveLength(6);
    expect(logo?.querySelectorAll("path")).toHaveLength(5);
    expect(brand?.textContent).toBe("spore");
    expect(app.querySelector('header[aria-label="spore"]')).not.toBeNull();
  });
});

function NoIcon() {
  return null;
}

describe("the sidebar", () => {
  const page = (path: string, visible?: boolean): WebPage => ({
    path,
    title: path,
    component: () => null,
    rail: {
      order: 1,
      icon: NoIcon,
      ...(visible === undefined ? {} : { useVisible: () => visible }),
    },
  });

  it("leaves out an entry whose useVisible hook says false", async () => {
    const app = await renderApp([page("/shown"), page("/hidden", false), page("/on", true)]);
    const links = [...app.querySelectorAll('nav[aria-label="Main"] a')].map((a) =>
      a.getAttribute("href"),
    );
    expect(links).toContain("#/shown");
    expect(links).toContain("#/on");
    expect(links).not.toContain("#/hidden");
  });

  it("uses a destination hook without changing highlight by registered path", async () => {
    window.location.hash = "#/project-agents/p1/chats/old";
    const app = await renderApp([
      {
        path: "/project-agents",
        title: "Project Agents",
        component: () => null,
        rail: {
          order: 1,
          icon: NoIcon,
          useHref: () => "#/project-agents/p1",
        },
      },
    ]);
    const links = [...app.querySelectorAll('nav[aria-label="Main"] a[aria-label]')];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("#/project-agents/p1");
    expect(links[0]?.getAttribute("aria-current")).toBe("page");
  });

  it("keeps Home's count live on the phone menu and its ordered visible links", async () => {
    phone();
    let count = 0;
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const update = (value: number) => {
      count = value;
      for (const notify of listeners) notify();
    };
    const app = await renderApp([
      page("/next"),
      page("/hidden", false),
      {
        ...page("/"),
        title: "Home",
        rail: {
          icon: NoIcon,
          order: 0,
          useBadge: () => useSyncExternalStore(subscribe, () => count),
        },
      },
    ]);
    const trigger = app.querySelector<HTMLButtonElement>("header button");
    expect(app.querySelector("header")?.hasAttribute("data-hide-while-typing")).toBe(false);
    expect(app.querySelector('header[aria-label="spore"]')?.textContent).toBe("spore");
    act(() => update(123));
    expect(trigger?.getAttribute("aria-label")).toContain("123");
    expect(trigger?.textContent).toBe("99+");
    await act(async () => trigger?.click());
    const drawer = document.querySelector('[role="dialog"]');
    const title = drawer?.getAttribute("aria-labelledby");
    expect(title && document.getElementById(title)?.textContent).toBe("spore menu");
    expect(drawer?.querySelector('header a[href="#/"]')?.textContent).toBe("spore");
    const links = [...document.querySelectorAll('[role="dialog"] nav a[aria-label]')];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["#/", "#/next"]);
    expect(links[0]?.getAttribute("aria-label")).toBe("Home (123)");
    act(() => update(0));
    expect(links[0]?.getAttribute("aria-label")).toBe("Home");
    expect(trigger?.textContent).toBe("");
    await act(async () => (links[0] as HTMLAnchorElement).click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("composes page controls in the phone bar and resumes a highlighted descendant only on selection", async () => {
    phone();
    window.location.hash = "#/agents/old";
    const app = await renderApp([
      {
        ...page("/agents"),
        rail: { order: 1, icon: NoIcon, useHref: () => "#/agents/current" },
      },
      {
        path: "/agents/:id",
        title: "Agent",
        component: ({ params }) => (
          <PhoneHeader
            title={params.id}
            subtitle="Details"
            actions={<button type="button">Edit</button>}
          />
        ),
      },
    ]);
    const trigger = app.querySelector<HTMLButtonElement>("header button");
    expect(app.querySelector("header")?.textContent).toContain("oldDetailsEdit");
    await act(async () => trigger?.click());
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(window.location.hash).toBe("#/agents/old");
    await act(async () => trigger?.click());
    const active = document.querySelector<HTMLAnchorElement>(
      '[role="dialog"] a[aria-current="page"]',
    );
    expect(active?.getAttribute("href")).toBe("#/agents/current");
    await act(async () => active?.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(window.location.hash).toBe("#/agents/current");
  });

  const project = {
    id: "p",
    name: "Maps",
    slug: "maps",
    path: "/maps",
    vcs: "git",
    traits: [],
    createdAt: 0,
  };
  function workspacePages() {
    const pages: WebPage[] = [{ ...page("/"), component: () => <h1>Home</h1> }];
    workspacesWeb.setup({
      provide: () => {},
      addPage: (page: WebPage) => pages.push(page),
    } as unknown as WebHost);
    return pages;
  }

  it("prepares Resume Agents before opening the phone drawer and shares it with search", async () => {
    phone();
    localStorage.setItem("pi-spore.project-agents.visits", JSON.stringify([project.id]));
    let stalled = false;
    const app = await renderApp(
      workspacePages(),
      async () => (stalled ? new Promise(() => {}) : { projects: [project] }),
      () => () => {},
    );
    expect(app.querySelector("main h1")?.textContent).toBe("Home");
    expect(window.location.hash).toBe("");
    stalled = true;
    await act(async () => app.querySelector<HTMLButtonElement>("header button")?.click());
    const resume = () =>
      document.querySelector('a[aria-label="Resume Agents"]')?.getAttribute("href");
    expect(resume()).toBe("#/project-agents/p");
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[aria-label="Close menu"]')?.click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    });
    expect(resume()).toBe("#/project-agents/p");
  });

  it("keeps the project tree across switches and selects the workspace without opening its project chat", async () => {
    const workspace = {
      id: "w",
      name: "Trails",
      slug: "trails",
      path: "/trails",
      projectId: "p",
      planner: false,
      isolation: "new",
      state: "active",
      createdAt: 0,
      updatedAt: 0,
    };
    let offline = false;
    const app = await renderApp(
      workspacePages(),
      async () => {
        if (offline) throw new Error("Offline");
        return { projects: [project] };
      },
      (_, push) => {
        push({ type: "snapshot", workspaces: [workspace] });
        return () => {};
      },
    );
    const tree = app.querySelector('aside[aria-label="Workspaces"]');
    const toggle = tree?.querySelector<HTMLButtonElement>('button[aria-label="Collapse Maps"]');
    const follow = (href: string) =>
      act(async () => {
        const changed = new Promise<void>((resolve) =>
          window.addEventListener("hashchange", () => resolve(), { once: true }),
        );
        app.querySelector<HTMLAnchorElement>(`nav a[href="${href}"]`)?.click();
        await changed;
      });
    await act(async () => toggle?.click());
    expect(tree?.querySelector('a[href="#/project-agents/p"]')).not.toBeNull();
    await follow("#/workspaces");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(tree?.textContent).not.toContain("Trails");
    expect(app.querySelector("main")?.textContent).toContain("Trails");
    await act(async () => toggle?.click());
    await follow("#/workspaces/w");
    expect(tree?.querySelector('a[aria-current="page"]')?.getAttribute("href")).toBe(
      "#/workspaces/w",
    );
    expect(app.querySelectorAll('aside[aria-label="Workspaces"]')).toHaveLength(1);
    offline = true;
    await follow("#/");
    expect(tree?.querySelector('[role="alert"]')?.textContent).toContain("Offline");
    expect(tree?.querySelector('a[href="#/workspaces/w"]')?.textContent).toContain("Trails");
    offline = false;
    await follow("#/workspaces/w");
    expect(tree?.querySelector('[role="alert"]')).toBeNull();
  });

  it("searches folded destinations from the keyboard and leaves the drawer on selection", async () => {
    phone();
    const app = await renderApp([page("/"), { ...page("/runs"), title: "Runs" }]);
    const key = (target: EventTarget, key: string, ctrlKey = false) =>
      act(async () => {
        target.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true }));
      });
    await act(async () => app.querySelector<HTMLButtonElement>("header button")?.click());
    expect(document.querySelector('a[href="#/runs"]')?.closest("[hidden]")).toBeTruthy();
    await key(window, "k", true);
    const input = document.querySelector('input[type="search"]');
    if (!(input instanceof HTMLInputElement)) throw new Error("Search did not open");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "run");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await key(input, "ArrowDown");
    expect(document.activeElement?.getAttribute("href")).toBe("#/runs");
    await key(input, "Enter");
    expect(window.location.hash).toBe("#/runs");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("shows a phone outage until the same health poll recovers", async () => {
    phone();
    vi.useFakeTimers();
    const get = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({});
    const app = await renderApp([], get);
    expect(app.querySelector('[role="status"]')?.textContent).toContain("Retrying");
    await act(async () => app.querySelector<HTMLButtonElement>("header button")?.click());
    const status = document.querySelector('[role="dialog"] [role="status"]');
    expect(status?.textContent).toContain("not reachable");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(get).toHaveBeenCalledTimes(2);
    expect(status?.textContent).toContain("connected");
    expect(app.querySelector('[role="status"]')).toBeNull();
  });

  it("keeps the drawer theme menu clear of phone safe areas", async () => {
    phone();
    const app = await renderApp();
    await act(async () => app.querySelector<HTMLButtonElement>("header button")?.click());
    const theme = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-haspopup="menu"]',
    );
    await act(async () => {
      theme?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    });
    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.querySelectorAll('[role="menuitemradio"]')).toHaveLength(THEMES.length);
    expect(menu?.querySelector('[aria-checked="true"]')?.textContent).toBe("Ink");
    expect(menu?.className).toContain(
      "data-[side=top]:max-h-[calc(var(--radix-dropdown-menu-content-available-height)-env(safe-area-inset-top))]",
    );
    expect(menu?.className).toContain(
      "data-[side=bottom]:max-h-[calc(var(--radix-dropdown-menu-content-available-height)-env(safe-area-inset-bottom))]",
    );
  });
});
