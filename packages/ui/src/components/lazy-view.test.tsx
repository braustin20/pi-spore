// @vitest-environment happy-dom
import { act, lazy } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LazyView } from "./lazy-view.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MissingView = lazy(() => Promise.reject(new Error("chunk unavailable")));

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("LazyView", () => {
  it("keeps the page when a view fails to load", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});

    await act(async () => {
      root.render(
        <>
          <LazyView name="Terminals">
            <MissingView />
          </LazyView>
          <p>Workspace shell</p>
        </>,
      );
    });

    expect(container.textContent).toContain("Workspace shell");
    expect(container.querySelector("[role='alert']")?.textContent).toContain(
      "Terminals could not load or render.",
    );
    expect(reload).not.toHaveBeenCalled();

    const button = [...container.querySelectorAll("button")].find(
      (each) => each.textContent === "Reload page",
    );
    if (!button) throw new Error("no reload button");
    act(() => button.click());
    expect(reload).toHaveBeenCalledOnce();
  });
});
