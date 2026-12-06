// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HelpTip } from "./help-tip.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLElement | undefined;

beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = "";
});

function tap(button: HTMLButtonElement) {
  act(() => {
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    button.focus();
    button.click();
  });
}

describe("HelpTip", () => {
  it("opens on a tap and closes on a second tap", () => {
    act(() => root?.render(<HelpTip label="Branch prefix">Start of each branch name.</HelpTip>));
    const button = document.querySelector<HTMLButtonElement>("[aria-label='Help: Branch prefix']");
    if (!button) throw new Error("no help button");
    const help = () => {
      const id = button.getAttribute("aria-describedby");
      return id ? document.getElementById(id)?.textContent : undefined;
    };

    tap(button);
    expect(help()).toBe("Start of each branch name.");
    expect(button.getAttribute("aria-haspopup")).toBe("false");
    tap(button);
    expect(help()).toBeUndefined();
  });
});
