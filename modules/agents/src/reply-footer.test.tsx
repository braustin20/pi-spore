// @vitest-environment happy-dom
import type { ChatMessage } from "@pi-spore/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { MessageList } from "./messages.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const reply = (text: string, stopReason: string): ChatMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  stopReason,
});

let container: HTMLElement | undefined;
afterEach(() => container?.remove());

describe("the footer under a reply", () => {
  it("shows under a reply that ends a run, not under a tool call or the streaming reply", async () => {
    container = document.body.appendChild(document.createElement("div"));
    await act(async () => {
      createRoot(container as HTMLElement).render(
        <MessageList
          agentId="a1"
          workspaceId="w1"
          messages={[reply("calling", "toolUse"), reply("done", "stop")]}
          streaming={reply("more", "stop")}
          running={[]}
          footer={(message) => (
            <span data-footer>{String((message.content as { text: string }[])[0]?.text)}</span>
          )}
        />,
      );
    });
    const footers = [...container.querySelectorAll("[data-footer]")].map(
      (node) => node.textContent,
    );
    expect(footers).toEqual(["done"]);
  });
});
