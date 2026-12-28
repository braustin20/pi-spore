// Synthetic chat tasks in Chromium. Inspect the PNGs in the printed temporary directory.
// PI_SPORE_HOME=/dev/null npm run build -w @pi-spore/web
// node scripts/check-workspace-viewport.mjs --tasks
//
// Inspected all six states at 1440×800 and 320×640. Activity and both active titles wrapped
// without horizontal overflow. Both Lane links fit together on desktop; on the phone the list
// scrolled to each focused link. Enter folded the list to one line with an ellipsis. Space
// reopened it. Tab reached the scroll area, then w1 and w2. Completion folded the list and
// returned focus to Tasks; Enter showed the four done rows again. The composer accepted a
// draft and kept it and its controls visible throughout.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const dist = join(import.meta.dirname, "../packages/web/dist");
const origin = "https://workspace.invalid";
const viewport = { width: 1440, height: 800 };
const project = {
  id: "p",
  name: "Sample",
  slug: "sample",
  path: "/sample",
  vcs: "git",
  traits: [],
  createdAt: 0,
};
const workspaces = Array.from({ length: 24 }, (_, i) => ({
  id: `w${i}`,
  projectId: "p",
  name: `Workspace ${i}`,
  slug: `work-${i}`,
  isolation: "new",
  planner: false,
  path: `/sample/work-${i}`,
  state: "active",
  createdAt: 0,
  updatedAt: 0,
}));
const agent = {
  id: "a",
  workspaceId: "w0",
  role: "orchestrator",
  kind: "worker",
  active: true,
  status: "busy",
  statusSince: 0,
  createdAt: 0,
};
const actions = Array.from({ length: 16 }, (_, i) => ({
  name: `check-${i}`,
  run: ["check", String(i)],
  source: "project file",
  shell: false,
  exclusive: false,
}));
const pr = {
  workspaceId: "w0",
  publishable: false,
  defaults: { title: "", body: "" },
  mergeWhenReady: false,
  watch: { state: "off", tries: 0, maxTries: 0 },
  tries: [],
  local: { uncommitted: 0 },
};
const api = {
  "changes/workspaces/w0/comments": { comments: [] },
  "github-pr/workspaces/w0": pr,
  "workspaces/projects/p/status": {
    projectId: "p",
    decisions: [],
    cards: [],
    workspaces: [],
    pullRequests: [],
    docs: "missing",
    omitted: { decisions: 0, cards: 0, workspaces: 0, pullRequests: 0 },
    partial: false,
  },
  "agents/a": { agent },
  health: {},
  projects: { projects: [project] },
  agents: { agents: [agent] },
  "projects/settings": {
    settings: [
      {
        key: "workspaces.archiveOnMerge",
        value: false,
        default: false,
        schema: {},
        source: "default",
      },
    ],
  },
  "actions/workspaces/w0": { actions },
  "actions/workspaces/w0/runs": { runs: [] },
  "unity/workspaces/w0": { unity: false },
  "attention/push/focus": {},
  "agents/a/seen": {},
};
const messages = Array.from({ length: 40 }, (_, i) => ({
  role: "user",
  content: `Earlier prompt ${i}`,
}));
const snapshots = {
  "changes:w0": { type: "comments", comments: [] },
  "github-pr:w0": { type: "status", status: pr },
  "pipelines:w0": { type: "runs", runs: [] },
  "runs:list": { type: "runs", runs: [] },
  "kanban:board": { type: "board", cards: [] },
  "workspaces:list": { type: "snapshot", workspaces },
  "agents:live": { type: "snapshot", agents: [agent] },
  "agents:working": { type: "working", workspaces: {} },
  "attention:inbox": { type: "inbox", inbox: { items: [], interrupted: [], running: [] } },
  "usage:calls:a": { type: "snapshot", show: false, calls: [] },
  "agent-tasks:a": { agentId: "a", tasks: [] },
  "agent-recent:a": {
    type: "snapshot",
    sequence: 0,
    history: {
      revision: "test",
      start: 0,
      total: messages.length,
      turnCount: messages.length,
      markerCount: messages.length,
    },
    agent,
    chat: {
      messages,
      running: [],
      pending: [],
      queue: { steering: [], followUp: [] },
      busy: true,
    },
  },
};

export async function fixture(browser, history, size = history?.viewport ?? viewport) {
  const context = await browser.newContext({
    viewport: size,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(5000);
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) {
      if (history && url.pathname.startsWith("/api/agents/a/")) return history.read(route, url);
      const json = api[url.pathname.slice(5)];
      assert(json, `Missing response for ${url.pathname}`);
      return route.fulfill({ json });
    }
    const file = url.pathname === "/" ? "index.html" : url.pathname;
    return route.fulfill({ path: join(dist, file) });
  });
  let send;
  await context.routeWebSocket("**/*", (socket) => {
    if (socket.url() !== "wss://workspace.invalid/api/ws") return socket.close();
    send = (topic, event) => socket.send(JSON.stringify({ type: "event", topic, event }));
    socket.onMessage((frame) => {
      const { type, topic } = JSON.parse(frame);
      if (type !== "subscribe") return;
      assert(snapshots[topic], `Missing snapshot for ${topic}`);
      if (history && topic === "agent-recent:a")
        return history.subscribe((event) => send(topic, event));
      send(topic, snapshots[topic]);
    });
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => {
    throw error;
  });
  await page.clock.setFixedTime(10000);
  if (history) {
    await page.addInitScript(history.init);
    await page.goto(`${origin}/#/workspaces/w0`);
    return { page, send };
  }
  const details = size.width >= 768;
  await page.goto(`${origin}/#/workspaces/w0${details ? "?pane=details" : ""}`);
  await page.getByText("Earlier prompt 39", { exact: true }).waitFor();
  if (details) await page.getByLabel("Run check-15").waitFor();
  await page.getByText("Loading workspace").waitFor({ state: "hidden" });
  await page.evaluate(() => document.fonts.ready);
  return { page, send };
}

const panes = {
  list: 'aside[aria-label="Workspaces"] > .overflow-y-auto',
  chat: 'section[aria-label="Chat"] > .overflow-y-auto',
  details: 'aside[aria-label="Workspace details"] [role="tabpanel"][data-state="active"]',
};
const boxes = {
  ...panes,
  shell: 'header[aria-label="pi-spore"]',
  header: 'header[aria-label="pi-spore"] [aria-label="Chat navigation"]',
  composer: 'div:has(> textarea[aria-label="Message the agent"])',
};

async function measure(page, step, baseline) {
  const { height, client, y, bounds, tops, gap } = await page.evaluate(
    ({ boxes, panes }) => {
      const root = document.scrollingElement;
      const bounds = {};
      const tops = {};
      let gap;
      for (const [name, selector] of Object.entries(boxes)) {
        const el = document.querySelector(selector);
        if (!el) throw new Error(`Missing ${name}: ${selector}`);
        const { left, top, right, bottom } = el.getBoundingClientRect();
        bounds[name] = [left, top, right, bottom];
        if (name in panes) tops[name] = el.scrollTop;
        if (name === "chat") gap = el.scrollHeight - el.clientHeight - el.scrollTop;
      }
      const { scrollHeight: height, clientHeight: client } = root;
      return { height, client, y: window.scrollY, bounds, tops, gap };
    },
    { boxes, panes },
  );
  console.log(
    step,
    JSON.stringify({ height, client, y, tops, gap, bounds: baseline ? undefined : bounds }),
  );
  assert(
    height <= client + 1,
    `${step}: document scrollHeight ${height} > clientHeight ${client} + 1`,
  );
  assert.equal(y, 0, `${step}: window scrolled`);
  for (const [name, [left, top, right, bottom]] of Object.entries(bounds)) {
    assert(left >= 0 && right > left && right <= viewport.width, `${step}: ${name} width`);
    assert(top >= 0 && bottom > top && bottom <= viewport.height, `${step}: ${name} height`);
  }
  if (baseline) assert.deepEqual(bounds, baseline.bounds, `${step}: layout moved`);
  return { bounds, tops, gap };
}

async function wheel(page, target, delta) {
  const box = page.locator(boxes[target]);
  const { x, y, width, height } = await box.boundingBox();
  await page.mouse.move(x + width / 2, y + height / 2);
  // mouse.wheel returns before scrolling. Wait for delivery and a repaint even at a scroll boundary.
  await box.evaluate((el) => {
    window.afterWheel = new Promise((done) => {
      const painted = () => requestAnimationFrame(() => requestAnimationFrame(done));
      el.addEventListener("wheel", painted, { once: true, passive: true });
    });
  });
  await page.mouse.wheel(0, delta);
  await page.waitForFunction(() => window.afterWheel);
}

async function exercise(page, phase, baseline) {
  const start = await measure(page, phase, baseline);
  assert(start.gap <= 1 && start.tops.chat > 800, "Expected a long chat at the bottom");
  const expected = { ...start.tops };
  const verify = async (step) => {
    const { tops } = await measure(page, `${phase} ${step}`, start);
    assert.deepEqual(tops, expected, `${phase} ${step}: panes did not scroll independently`);
  };
  for (const [pane, delta] of [
    ["list", 160],
    ["details", 160],
    ["chat", -320],
    ["chat", 320],
  ]) {
    await wheel(page, pane, delta);
    expected[pane] += delta;
    await verify(`${pane} ${delta}`);
  }
  await wheel(page, "chat", 320);
  await verify("past end");
  await wheel(page, "shell", 320);
  await verify("shell");
  await page.evaluate(() => window.scrollTo(0, 1000));
  await verify("document");
}

async function check(browser) {
  const { page, send } = await fixture(browser);
  let sequence = 0;
  let total = messages.length;
  const pi = (event) =>
    send("agent-recent:a", {
      type: "pi",
      event,
      sequence: ++sequence,
      ...(event.type === "message_end" && {
        history: {
          revision: "test",
          position: total++,
          total,
          turnCount: messages.length,
          markerCount: messages.length,
        },
      }),
    });
  const chat = page.locator(panes.chat);
  const summary = chat.locator("details:not([open]) > summary").filter({ hasText: "2 actions" });
  const status = chat.locator('[role="status"][aria-live="polite"]');
  const calls = ["one", "two"].map((id) => ({
    type: "toolCall",
    id,
    name: "read",
    arguments: { path: id },
  }));
  const initial = await measure(page, "before actions");
  pi({
    type: "message_end",
    message: { role: "assistant", content: calls, stopReason: "toolUse" },
  });
  await summary.filter({ hasText: "2 queued" }).waitFor();
  assert.equal(await status.textContent(), "2 queued");
  await measure(page, "queued", initial);
  for (const { id } of calls)
    pi({ type: "tool_execution_start", toolCallId: id, toolName: "read" });
  await summary.filter({ hasText: "2 running" }).waitFor();
  assert.equal(await status.textContent(), "2 running");
  const lines = await summary.evaluate((row) => {
    row.style.width = "110px";
    const range = document.createRange();
    range.selectNodeContents(row.querySelector(".text-run").lastChild);
    const count = range.getClientRects().length;
    row.style.removeProperty("width");
    return count;
  });
  assert.equal(lines, 1, "Keep the running count and label on one line");
  await exercise(page, "running", initial);
  for (const { id } of calls) {
    pi({ type: "tool_execution_end", toolCallId: id });
    pi({ type: "message_end", message: { role: "toolResult", toolCallId: id, content: "ok" } });
  }
  await summary.filter({ hasText: "2 reads" }).waitFor();
  assert.equal(await status.count(), 0);

  pi({ type: "message_start", message: { role: "assistant", content: [] } });
  let text = "";
  for (const [label, delta] of [
    ["paused", -40],
    ["following", 0],
    ["reading", -640],
  ]) {
    if (label === "following") {
      const { gap } = await measure(page, "returning", initial);
      await wheel(page, "chat", gap - 40);
    } else await wheel(page, "chat", delta);
    const before = await measure(page, label, initial);
    if (label === "following") assert(before.gap <= 40);
    else assert.equal(before.gap, -delta);
    const chunk = `${label}\n\n`.repeat(8);
    text += chunk;
    pi({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: chunk },
    });
    await chat.getByText(label, { exact: true }).first().waitFor();
    const after = await measure(page, `${label} after output`, before);
    assert(
      after.tops.chat + after.gap > before.tops.chat + before.gap + 100,
      "Output did not grow",
    );
    if (label === "following") assert(after.gap <= 1, "Lost the end of the chat");
    else assert.equal(after.tops.chat, before.tops.chat, "Lost the reading position");
  }
  pi({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  pi({ type: "agent_settled" });
  send("agent-recent:a", { type: "status", status: "idle", since: 10000, sequence: ++sequence });
  await page.getByRole("button", { name: "Send", exact: true }).waitFor();
  const idle = await measure(page, "idle");
  for (const name of ["shell", "header", "composer", "list", "details"]) {
    assert.deepEqual(idle.bounds[name], initial.bounds[name], `${name} moved on completion`);
  }
  await wheel(page, "chat", 3000);
  await exercise(page, "finished", idle);
}

async function checkTasks(browser, size, output) {
  const { page, send } = await fixture(browser, undefined, size);
  const activity =
    "Checking the harbor map at several zoom levels while both lanes compare the route labels and navigation controls against the latest chart.";
  const lanes = [
    "Compare the position of every buoy label with its marker in the harbor entrance and along the main shipping channel",
    "Check the navigation controls at each zoom level and confirm that the nearest waypoint stays visible when the map rotates",
  ].map((title, i) => ({ title, status: "active", laneId: `lane-${i}`, workspaceId: `w${i + 1}` }));
  const tasks = [
    { title: "Load charts", status: "completed" },
    ...lanes,
    { title: "Review both maps", status: "pending" },
  ];
  const panel = page.getByRole("region", { name: "Chat tasks" });
  const toggle = panel.getByRole("button");
  const composer = page.getByLabel("Message the agent");
  const capture = async (step, expanded) => {
    await panel.getByRole("button", { expanded }).waitFor();
    assert.equal(await panel.getByRole("list").isVisible(), expanded, `${step}: task visibility`);
    const widths = await panel.evaluate((panel) =>
      [document.documentElement, panel.parentElement, panel, ...panel.children].map(
        (el) => el.scrollWidth - el.clientWidth,
      ),
    );
    assert(
      widths.every((extra) => extra === 0),
      `${step}: horizontal overflow ${widths}`,
    );
    const box = await page.locator(boxes.composer).boundingBox();
    assert(box && box.y > 0 && box.y + box.height <= size.height, `${step}: composer height`);
    assert(box.x >= 0 && box.x + box.width <= size.width, `${step}: composer width`);
    assert.equal(await composer.inputValue(), "Map draft");
    await page.screenshot({ path: join(output, `${size.width}-${step}.png`) });
  };

  send("agent-tasks:a", { agentId: "a", tasks, activity });
  await toggle.filter({ hasText: "1/4 done · 2 active" }).waitFor();
  await composer.click();
  await composer.fill("Map draft");
  await capture("active", true);
  for (const text of [activity, ...lanes.map((lane) => lane.title)]) {
    const wraps = await panel
      .getByText(text, { exact: true })
      .evaluate((el) => el.clientHeight > Number.parseFloat(getComputedStyle(el).lineHeight));
    assert(wraps, `Expected wrapping: ${text}`);
  }

  await toggle.focus();
  await page.keyboard.press("Enter");
  await capture("collapsed", false);
  await page.keyboard.press("Space");
  const body = panel.locator('[tabindex="0"]');
  await body.waitFor();
  assert(await body.evaluate((el) => el.scrollHeight > el.clientHeight), "Expected a long list");
  await page.keyboard.press("Tab");
  assert(await body.evaluate((el) => el.matches(":focus")), "Tab missed the task scroll area");
  for (const { title, workspaceId } of lanes) {
    const link = panel.getByRole("link", { name: `Lane workspace: ${title}` });
    await page.keyboard.press("Tab");
    assert(await link.evaluate((el) => el.matches(":focus")), `Tab missed ${workspaceId}`);
    assert.equal(await link.getAttribute("href"), `#/workspaces/${workspaceId}`);
    await capture(workspaceId, true);
  }

  send("agent-tasks:a", {
    agentId: "a",
    tasks: tasks.map((task) => ({ ...task, status: "completed" })),
    activity: "Both maps reviewed",
  });
  await toggle.filter({ hasText: "4/4 done" }).waitFor();
  await capture("complete", false);
  assert(await toggle.evaluate((el) => el.matches(":focus")), "Completion lost keyboard focus");
  await page.keyboard.press("Enter");
  await capture("reopened", true);
  assert.equal(await panel.getByText("Done", { exact: true }).count(), tasks.length);
  await page.context().close();
}

if (import.meta.main) {
  assert(
    existsSync(join(dist, "index.html")),
    "Build the web app first: npm run build -w @pi-spore/web",
  );
  const browser = await chromium.launch().catch((error) => {
    console.error("Chromium required. Install with: npx playwright install chromium");
    throw error;
  });
  try {
    if (process.argv.includes("--tasks")) {
      const output = mkdtempSync(join(tmpdir(), "chat-tasks-"));
      console.log("Chat task screenshots:", output);
      await checkTasks(browser, viewport, output);
      await checkTasks(browser, { width: 320, height: 640 }, output);
    } else await check(browser);
  } finally {
    await browser.close();
  }
}
