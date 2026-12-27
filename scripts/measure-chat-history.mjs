// Build the server modules and web app first. Uses synthetic data only, without starting Pi.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import { createTestServer } from "@pi-spore/server-core/testing";
import { chromium } from "playwright";
import { fixture } from "./check-workspace-viewport.mjs";

function transcript(cwd) {
  const lines = [{ type: "session", id: "session", version: 3, cwd }];
  function add(entry) {
    const n = lines.length;
    lines.push({ ...entry, id: `m${n}`, parentId: n === 1 ? null : `m${n - 1}` });
  }
  const message = (role, content, more) =>
    add({ type: "message", message: { role, content, timestamp: lines.length, ...more } });
  for (let turn = 1; turn <= 416; turn++) {
    const topic = ["harbor entrance", "wind arrows", "buoy icons", "export panel"][turn % 4];
    message("user", `Can you check the ${topic} on a phone?`);
    const calls = ["read", "read", "check"].map((name, i) => ({
      type: "toolCall",
      name,
      id: `${turn}-${i}`,
      arguments: { path: `map-${i}.ts` },
    }));
    message("assistant", calls, { stopReason: "toolUse" });
    for (const call of calls)
      message("toolResult", "Sample output. ".repeat(80), {
        toolCallId: call.id,
        details: { status: "succeeded" },
      });
    message(
      "assistant",
      [
        {
          type: "text",
          text: `I checked the ${topic} at three widths. The labels stay clear of the map controls, and the selected point remains visible.`,
        },
      ],
      { stopReason: "stop" },
    );
    if ([405, 409, 413, 415].includes(turn))
      add({
        type: "compaction",
        summary: "Keep the selected route visible on narrow screens.",
        ...(turn === 415 && { tokensBefore: 96240 }),
      });
  }
  return lines.map((line) => JSON.stringify(line)).join("\n");
}

async function seed(root, start) {
  const folder = join(root, "sample");
  mkdirSync(folder);
  const server = await start();
  const post = async (route, body) => {
    const response = await server.request("POST", `/api/${route}`, body);
    assert.equal(response.status, 201);
    return response.json();
  };
  try {
    const { project } = await post("projects", { path: folder });
    const { workspace } = await post("workspaces", {
      projectId: project.id,
      name: "Chat",
      isolation: "in-place",
    });
    const { agent } = await post("agents", { workspaceId: workspace.id });
    const file = join(server.paths.sessions, "synthetic.jsonl");
    writeFileSync(file, transcript(folder));
    server.store.run("UPDATE agents_agents SET session_file = ? WHERE id = ?", file, agent.id);
    return agent.id;
  } finally {
    server.close();
  }
}

// Listen after the app's synchronous event dispatch, before React commits the messages.
function init() {
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (data.includes('"agent-recent:a"') && data.includes('"subscribe"')) {
      const subscribed = performance.now();
      this.addEventListener("message", ({ data }) => {
        if (!data.includes('"agent-recent:a"')) return;
        const dispatched = performance.now();
        const observer = new MutationObserver(() => {
          if (!document.querySelector('[data-position="2499"]')) return;
          observer.disconnect();
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const painted = performance.now();
              window.sample = { cold: painted - subscribed, render: painted - dispatched };
            }),
          );
        });
        observer.observe(document.body, { subtree: true, childList: true });
      });
    }
    return send.call(this, data);
  };
}

export async function measure(browser, recent, viewport, inspect) {
  const root = mkdtempSync(join(tmpdir(), "chat-history-"));
  const start = () =>
    createTestServer([projectsModule, vcsFolderModule, workspacesModule, createAgentsModule()], {
      home: join(root, "home"),
    });
  const id = await seed(root, start);
  const server = await start();
  const topic = `${recent ? "agent-recent" : "agent"}:${id}`;
  const metrics = { topic: recent ? "recent" : "full", previewBytes: 0 };
  try {
    const { page } = await fixture(browser, {
      init,
      viewport,
      async subscribe(send) {
        const t = performance.now();
        const [event] = await server.events.snapshot(topic);
        metrics.reconstruct = performance.now() - t;
        metrics.messages = event.chat.messages.length;
        metrics.snapshotBytes = Buffer.byteLength(JSON.stringify({ type: "event", topic, event }));
        // Replay both snapshots into the same renderer and shell; only transcript delivery differs.
        send({ ...event, agent: { ...event.agent, id: "a", workspaceId: "w0" } });
      },
      async read(route, url) {
        const response = await server.request(
          "GET",
          url.pathname.replace("/agents/a/", `/agents/${id}/`) + url.search,
        );
        const body = await response.text();
        if (url.pathname.endsWith("/turns")) metrics.previewBytes += Buffer.byteLength(body);
        return route.fulfill({ body, contentType: "application/json", status: response.status });
      },
    });
    await page.waitForFunction(() => window.sample, undefined, { timeout: 30000 });
    Object.assign(metrics, await page.evaluate(() => window.sample));
    await page.evaluate(() => document.fonts.ready);
    if (inspect) await inspect(page);
    else if (recent) {
      const rail = page.locator('ol[aria-label^="User messages"]');
      const tooltip = page.getByRole("tooltip").filter({ hasText: "on a phone" });
      await rail.focus();
      await tooltip.waitFor();
      await page.keyboard.press("Escape");
      await tooltip.waitFor({ state: "hidden" });
      await rail.locator("li").first().hover();
      await tooltip.waitFor();
    }
    await page.context().close();
    console.log(JSON.stringify(metrics));
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const browser = await chromium.launch();
  try {
    for (let n = 0; n < 5; n++) {
      await measure(browser, n % 2 === 0);
      await measure(browser, n % 2 !== 0);
    }
  } finally {
    await browser.close();
  }
}
