// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebPage } from "@pi-spore/module-api";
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
): Promise<HTMLElement> {
  const api = { get } as unknown as ApiClient;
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
    expect(brand?.textContent).toBe("pi-spore");
  });
});

function NoIcon() {
  return null;
}

describe("the rail", () => {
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
    const links = [...app.querySelectorAll('nav[aria-label="Main"] a')];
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
    expect(app.querySelector("header")?.textContent).toBe("Home");
    act(() => update(123));
    expect(trigger?.getAttribute("aria-label")).toContain("123");
    expect(trigger?.textContent).toBe("99+");
    await act(async () => trigger?.click());
    const links = [...document.querySelectorAll('[role="dialog"] nav a')];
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
