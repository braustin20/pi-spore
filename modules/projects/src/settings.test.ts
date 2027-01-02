import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  DEFAULT_SETTINGS,
  DEFAULT_TIERS,
  routerSettingEntries,
  splitModel,
} from "@pi-spore/router";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { type AgentModel, parse, SettingEntry, SettingsView } from "@pi-spore/shared";
import Type, { type TSchema } from "typebox";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectsKey, projectsModule } from "./server.js";

// Passes through to the real router, so a test can make the router answer before the server's own read.
vi.mock("@pi-spore/router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pi-spore/router")>();
  return { ...actual, routerSettingEntries: vi.fn(actual.routerSettingEntries) };
});

const listModels = vi.fn<() => Promise<AgentModel[]>>();

// The projects module needs a VCS provider before it accepts a project.
const testVcs: ServerModule = {
  id: "test-vcs",
  requires: ["projects"],
  core: true,
  setup(host) {
    const refuse = async (): Promise<never> => {
      throw new Error("no copies in this test");
    };
    // The actions module reserves this section in the real server; it is not loaded here.
    host.settings.reserve("project", "actions");
    host.use(ProjectsKey).registerModels(listModels, vi.fn());
    host.use(ProjectsKey).registerVcs({
      kind: "test",
      priority: 0,
      detect: async () => true,
      root: async (path) => path,
      isolationModes: ["in-place"],
      createCopy: refuse,
      lostWork: refuse,
      removeCopy: refuse,
    });
  },
};

let server: TestServer;

beforeEach(async () => {
  server = await createTestServer([projectsModule, testVcs]);
});
afterEach(() => {
  server.close();
  // A queued `mockRejectedValueOnce` that no call used must not reach the next test.
  listModels.mockReset();
  vi.mocked(routerSettingEntries).mockReset();
});

/** An entry without its schema and default, so a test can name only its value and source. */
const valuesOf = (entries: SettingEntry[]) =>
  entries.map(({ key, value, source }) => ({ key, value, source }));
const savedOf = (body: unknown) => {
  const { key, value, source } = (body as { setting: SettingEntry }).setting;
  return { key, value, source };
};

const writeSettings = (text: string) =>
  writeFileSync(join(server.paths.root, "settings.json"), text);

async function addProject(): Promise<{ id: string; path: string }> {
  const path = mkdtempSync(join(server.paths.root, "project-"));
  mkdirSync(join(path, ".pi-spore"));
  const response = await server.request("POST", "/api/projects", { path });
  expect(response.status).toBe(201);
  const { project } = (await response.json()) as { project: { id: string; path: string } };
  return project;
}

async function entry(key = "retention.days"): Promise<{ value: unknown; source: string }> {
  const response = await server.request("GET", "/api/projects/settings");
  expect(response.status).toBe(200);
  const found = parse(SettingsView, await response.json(), "settings").settings.find(
    (candidate) => candidate.key === key,
  );
  expect(found, `no setting ${key}`).toBeDefined();
  return { value: found?.value, source: found?.source ?? "" };
}
const retention = () => entry();

async function expectBadSettings(text: string, mentions: string): Promise<void> {
  writeSettings(text);
  const response = await server.request("GET", "/api/projects/settings");
  expect(response.status).toBe(422);
  const body = (await response.json()) as { error: { code: string; message: string } };
  expect(body.error.code).toBe("bad_settings");
  expect(body.error.message).toContain(mentions);
  expect(body.error.message).toContain("settings.json");
}

describe("GET /api/projects/settings", () => {
  it.each([
    ["no settings file", undefined, { value: 30, source: "default" }],
    ["retention.days set", '{"retention":{"days":7}}', { value: 7, source: "global" }],
    ["retention.days 0", '{"retention":{"days":0}}', { value: 0, source: "global" }],
    [
      "only other sections",
      '{"router":{"threshold":0.5},"tiers":{}}',
      { value: 30, source: "default" },
    ],
  ])("reads retention.days with %s", async (_name, text, expected) => {
    if (text !== undefined) writeSettings(text);
    expect(await retention()).toEqual(expected);
  });

  it("lists every key with its source, sorted by key", async () => {
    writeSettings('{"retention":{"days":7}}');
    const response = await server.request("GET", "/api/projects/settings");
    const { settings } = parse(SettingsView, await response.json(), "settings");
    const keys = settings.map((setting) => setting.key);
    expect(keys).toEqual([...keys].sort());
    expect(valuesOf(settings)).toEqual(
      expect.arrayContaining([
        { key: "retention.days", value: 7, source: "global" },
        { key: "server.allowedHosts", value: [], source: "default" },
        { key: "server.allowedLogins", value: [], source: "default" },
        { key: "worktree.branch_prefix", value: "spore", source: "default" },
        { key: "worktree.copy", value: [], source: "default" },
      ]),
    );
  });

  it("sends each entry's schema and default", async () => {
    writeSettings('{"tiers":{"a/model":"light"}}');
    const response = await server.request("GET", "/api/projects/settings");
    expect(response.status).toBe(200);
    const { settings } = parse(SettingsView, await response.json(), "settings");
    const of = (key: string) => settings.find((setting) => setting.key === key);

    expect(of("retention.days")?.schema).toMatchObject({ type: "integer", minimum: 0 });
    expect(of("retention.days")?.default).toBe(30);
    // `format` is an annotation for a model picker; the pattern still checks the value.
    expect(of("router.classifier")?.schema).toMatchObject({
      type: "string",
      format: "classifier",
      pattern: "^[^/\\s]+/\\S+$",
    });
    expect(of("router.ladders")?.schema).toMatchObject({
      items: { properties: { rungs: { items: { properties: { model: { format: "model" } } } } } },
    });
    expect(of("router.classifier")?.default).toBe(DEFAULT_SETTINGS.classifier);
    // The built-in tier list, even when the file sets a tier of its own.
    expect(of("tiers")?.default).toEqual(DEFAULT_TIERS);
    expect(of("tiers")?.value).toMatchObject({ "a/model": "light" });
    // The schema takes every tier list the file parser takes: any key, tiers only for values.
    const tiers = of("tiers")?.schema as TSchema;
    expect(Value.Check(tiers, { legacy: "light", "a/model": "top" })).toBe(true);
    expect(Value.Check(tiers, { legacy: "huge" })).toBe(false);
    expect(Value.Check(tiers, { "legacy\nkey": "huge" })).toBe(false);
  });

  // The router reads these keys itself (pi-extensions/router); the page shows them through its parser.
  it("shows a router key from settings.json as global and the rest as default", async () => {
    writeSettings('{"router":{"threshold":0.5}}');
    expect(await entry("router.threshold")).toEqual({ value: 0.5, source: "global" });
    expect(await entry("router.maxQueued")).toEqual({ value: 1, source: "default" });
    expect((await entry("tiers")).source).toBe("default");
  });

  it("shows tiers from settings.json as global", async () => {
    writeSettings('{"tiers":{"a/model":"light"}}');
    const tiers = await entry("tiers");
    expect(tiers.source).toBe("global");
    expect(tiers.value).toMatchObject({ "a/model": "light" });
  });

  it("reads the file fresh on each call", async () => {
    writeSettings('{"retention":{"days":7}}');
    expect((await retention()).value).toBe(7);
    writeSettings('{"retention":{"days":9}}');
    expect((await retention()).value).toBe(9);
  });

  // Both parsers refuse "[]" with different words. The server's message must win, whatever answers first.
  it("gives the server's error even when the router fails first", async () => {
    vi.mocked(routerSettingEntries).mockRejectedValueOnce(new Error("router failed first"));
    await expectBadSettings("[]", "JSON object");
  });

  it("refuses an unknown key, naming it and the file", async () => {
    await expectBadSettings('{"retention":{"day":7}}', "retention.day");
  });

  it.each([
    ["a string", '{"retention":{"days":"30"}}', "retention.days"],
    ["a bad retention section", '{"retention":"30"}', "retention"],
    ["a router value of the wrong type", '{"router":{"threshold":"high"}}', "/router/threshold"],
    ["a file that is not an object", "[]", "JSON object"],
    ["broken JSON", "{not json", "not valid JSON"],
  ])("refuses %s with 422 bad_settings", async (_name, text, mentions) => {
    await expectBadSettings(text, mentions);
  });
});

describe("saving settings", () => {
  const settingsPath = () => join(server.paths.root, "settings.json");
  const put = (path: string, body: unknown) => server.request("PUT", `/api/projects${path}`, body);
  type ErrorBody = { error: { code: string; message: string } };

  const configPath = (project: { path: string }, name: string) =>
    join(project.path, ".pi-spore", name);

  async function expectRefused(response: Response, code: string, mentions: string): Promise<void> {
    expect(response.status).toBe(422);
    const body = (await response.json()) as ErrorBody;
    expect(body.error.code).toBe(code);
    expect(body.error.message).toContain(mentions);
  }

  const strata = "strata/qwen3.8-flash-next-unsloth-ud-iq2_xs";
  const haiku = "claude-bridge/claude-haiku-5-5";
  // The page posts the whole tier list the router uses, so a save has to turn it back into the file's form.
  const postedTiers = async (): Promise<Record<string, unknown>> => {
    const { value } = await entry("tiers");
    return { ...(value as Record<string, string>) };
  };
  const fileTiers = (): unknown =>
    (JSON.parse(readFileSync(settingsPath(), "utf8")) as { tiers?: unknown }).tiers;
  const savedText = () => readFileSync(settingsPath(), "utf8");
  /** A file whose own routes name only custom models, so a tier removal cannot break them. */
  const customRoutes = (tiers: string[] = ["a/local"]) =>
    writeSettings(
      JSON.stringify({
        router: {
          localTargets: [
            {
              model: "a/local",
              thinking: "high",
              contextWindow: 1000,
              budget: 0.5,
              concurrency: 1,
            },
          ],
          ladders: [
            {
              plan: "mine",
              rungs: ["a/one", "a/two", "a/three"].map((model) => ({ model, thinking: "high" })),
            },
          ],
        },
        ...(tiers.length > 0 ? { tiers: Object.fromEntries(tiers.map((m) => [m, "local"])) } : {}),
      }),
    );

  it("rejects unsupported thinking across the submitted router list and lets each list be repaired", async () => {
    customRoutes();
    const text = savedText();
    listModels.mockResolvedValue([
      { provider: "a", id: "one", thinkingLevels: [] },
      { provider: "a", id: "two" },
      { provider: "a", id: "nested/model", thinkingLevels: ["off", "low"] },
      { provider: "a", id: "local", thinkingLevels: ["off"] },
      { ...splitModel(strata), thinkingLevels: ["low"] },
    ]);
    const key = "router.ladders";
    const rung = { model: "a/nested/model", thinking: "high" };
    const ladder = { plan: "mine", rungs: [rung, { ...rung, model: "a/two" }, rung] };
    const response = await put("/settings", { key, value: [ladder] });
    expect(response.status).toBe(422);
    const { error } = (await response.json()) as ErrorBody;
    expect(error.code).toBe("bad_settings");
    for (const i of [0, 2])
      expect(error.message).toContain(
        `${key}[0].rungs[${i}].thinking high: a/nested/model takes off, low`,
      );
    await expectRefused(
      await put("/settings", { key: "router.localTargets", unset: true }),
      "bad_settings",
      `router.localTargets[0].thinking high: ${strata} takes low`,
    );
    expect(savedText()).toBe(text);

    const value = (await entry(key)).value;
    expect((await put("/settings", { key, value })).status).toBe(200);
    const local = { ...DEFAULT_SETTINGS.localTargets[0], model: "a/local", thinking: "off" };
    expect((await put("/settings", { key: "router.localTargets", value: [local] })).status).toBe(
      200,
    );
  });

  it("blocks only router list saves when Pi cannot list models", async () => {
    customRoutes();
    const text = savedText();
    listModels.mockRejectedValue(new ApiError(502, "models_unavailable", "Pi is down"));
    const response = await put("/settings", { key: "router.localTargets", unset: true });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { message: "Pi is down" } });
    expect(savedText()).toBe(text);
    expect((await put("/settings", { key: "retention.days", value: 7 })).status).toBe(200);
    const native = { runtime: "antigravity", model: "antigravity/gemini-helium", thinking: "low" };
    const key = "router.ladders";
    expect(
      (await put("/settings", { key, value: [{ plan: "native", rungs: Array(3).fill(native) }] }))
        .status,
    ).toBe(200);
    expect(
      (await put("/settings", { key: "router.stageRoles", value: { worker: native } })).status,
    ).toBe(200);
    await expectRefused(
      await put("/settings", {
        key: "router.stageRoles",
        value: { worker: { ...native, thinking: "high" } },
      }),
      "bad_settings",
      "low thinking",
    );
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it("saves a tiers value as the file's own entries and null removals", async () => {
    writeSettings(
      JSON.stringify({
        router: {
          localTargets: [
            {
              model: "a/local",
              thinking: "high",
              contextWindow: 1000,
              budget: 0.5,
              concurrency: 1,
            },
          ],
        },
        tiers: { "a/local": "local" },
      }),
    );
    const posted = await postedTiers();
    delete posted[strata];
    // A null for a model with no built-in tier says nothing, so it never reaches the file.
    posted["a/none"] = null;
    expect((await put("/settings", { key: "tiers", value: posted })).status).toBe(200);
    const tiers = await entry("tiers");
    expect(tiers.value).not.toHaveProperty(strata);
    expect(tiers.value).toMatchObject({
      "a/local": "local",
      "claude-bridge/claude-sonnet-5-5": "medium",
    });
    expect(fileTiers()).toEqual({ "a/local": "local", [strata]: null });
  });

  it("refuses a tier removal the default local target needs and leaves the file as it was", async () => {
    const posted = await postedTiers();
    delete posted[strata];
    await expectRefused(
      await put("/settings", { key: "tiers", value: posted }),
      "bad_settings",
      strata,
    );
    expect(existsSync(settingsPath())).toBe(false);
  });

  it("unsets tiers when the save equals the built-in list", async () => {
    writeSettings('{"retention":{"days":7},"tiers":{"a/local":"local"}}');
    expect((await put("/settings", { key: "tiers", value: { ...DEFAULT_TIERS } })).status).toBe(
      200,
    );
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ retention: { days: 7 } });
    expect((await entry("tiers")).source).toBe("default");
  });

  it("keeps an explicit null for a built-in tier its routes do not use", async () => {
    customRoutes();
    const posted = { ...(await postedTiers()), [strata]: null };
    expect((await put("/settings", { key: "tiers", value: posted })).status).toBe(200);
    expect(fileTiers()).toEqual({ "a/local": "local", [strata]: null });
    expect((await entry("tiers")).value).not.toHaveProperty(strata);
  });

  it("keeps a changed built-in tier and drops a custom tier the list leaves out", async () => {
    customRoutes();
    const posted: Record<string, unknown> = {
      ...(await postedTiers()),
      "anthropic/claude-haiku-5-5": "medium",
    };
    delete posted["a/local"];
    expect((await put("/settings", { key: "tiers", value: posted })).status).toBe(200);
    expect(fileTiers()).toEqual({ "anthropic/claude-haiku-5-5": "medium" });
    expect((await entry("tiers")).value).toMatchObject({
      "anthropic/claude-haiku-5-5": "medium",
    });
    expect((await entry("tiers")).value).not.toHaveProperty("a/local");
  });

  it("removes every built-in when the list is empty and the routes name custom models", async () => {
    customRoutes();
    expect((await put("/settings", { key: "tiers", value: {} })).status).toBe(200);
    expect(fileTiers()).toEqual(
      Object.fromEntries(Object.keys(DEFAULT_TIERS).map((model) => [model, null])),
    );
    expect((await entry("tiers")).value).toEqual({});
  });

  it("saves the same list again after a removal and keeps the removal", async () => {
    customRoutes();
    const first = { ...(await postedTiers()), [strata]: null };
    expect((await put("/settings", { key: "tiers", value: first })).status).toBe(200);
    const saved = fileTiers();
    const posted = await postedTiers();
    expect(posted).not.toHaveProperty(strata);
    expect((await put("/settings", { key: "tiers", value: posted })).status).toBe(200);
    expect(fileTiers()).toEqual(saved);
    expect((await entry("tiers")).value).not.toHaveProperty(strata);
  });

  it("restores a removed built-in tier when Reset unsets the row", async () => {
    customRoutes();
    const posted = await postedTiers();
    delete posted[strata];
    expect((await put("/settings", { key: "tiers", value: posted })).status).toBe(200);
    expect((await entry("tiers")).value).not.toHaveProperty(strata);
    expect((await put("/settings", { key: "tiers", unset: true })).status).toBe(200);
    const tiers = await entry("tiers");
    expect(tiers.value).toMatchObject({ [strata]: "local" });
    expect(tiers.source).toBe("default");
  });

  it("refuses an explicit null for a built-in tier a local target uses and leaves the file as it was", async () => {
    const text = '{"retention":{"days":7}}';
    writeSettings(text);
    const posted = { ...(await postedTiers()), [strata]: null };
    await expectRefused(
      await put("/settings", { key: "tiers", value: posted }),
      "bad_settings",
      `router.localTargets[0].model ${strata}`,
    );
    expect(savedText()).toBe(text);
  });

  it("refuses a removal a ladder rung needs and names the rung", async () => {
    const posted = await postedTiers();
    delete posted[haiku];
    await expectRefused(
      await put("/settings", { key: "tiers", value: posted }),
      "bad_settings",
      `router.ladders[0].rungs[0].model ${haiku}`,
    );
    expect(existsSync(settingsPath())).toBe(false);
  });

  it("refuses a tier of a name only the prototype has, and drops a null of one", async () => {
    customRoutes();
    const posted = await postedTiers();
    // `constructor` is a name every object inherits, so it is not a built-in model with a tier.
    Object.defineProperty(posted, "constructor", { value: "huge", enumerable: true });
    await expectRefused(
      await put("/settings", { key: "tiers", value: posted }),
      "bad_settings",
      "/tiers/constructor",
    );
    const nulls = await postedTiers();
    Object.defineProperty(nulls, "constructor", { value: null, enumerable: true });
    expect((await put("/settings", { key: "tiers", value: nulls })).status).toBe(200);
    expect(fileTiers()).toEqual({ "a/local": "local" });
  });

  it("refuses a bad __proto__ tier instead of losing the entry", async () => {
    customRoutes();
    const text = savedText();
    const posted = await postedTiers();
    Object.defineProperty(posted, "__proto__", { value: "huge", enumerable: true });
    await expectRefused(
      await put("/settings", { key: "tiers", value: posted }),
      "bad_settings",
      "/tiers/__proto__",
    );
    expect(savedText()).toBe(text);
  });

  it("saves a string as the tiers value for the router parser to refuse", async () => {
    const text = '{"retention":{"days":7}}';
    writeSettings(text);
    await expectRefused(
      await put("/settings", { key: "tiers", value: "light" }),
      "bad_settings",
      "/tiers: must be object",
    );
    expect(savedText()).toBe(text);
  });

  it("refuses a tier value the router parser refuses and leaves the file as it was", async () => {
    const text = '{"tiers":{"a/local":"local"}}';
    writeSettings(text);
    const posted = { ...(await postedTiers()), "a/local": "huge" };
    await expectRefused(
      await put("/settings", { key: "tiers", value: posted }),
      "bad_settings",
      "/tiers/a~1local",
    );
    expect(savedText()).toBe(text);
  });

  it("saves a global value and answers with its new source", async () => {
    const response = await put("/settings", { key: "retention.days", value: 7 });
    expect(response.status).toBe(200);
    expect(savedOf(await response.json())).toEqual({
      key: "retention.days",
      value: 7,
      source: "global",
    });
    expect(await retention()).toEqual({ value: 7, source: "global" });
  });

  it("saves a project value to the local override and never writes config.toml", async () => {
    const project = await addProject();
    const response = await put(`/${project.id}/settings`, {
      key: "worktree.branch_prefix",
      value: "feat",
    });
    expect(response.status).toBe(200);
    expect(savedOf(await response.json())).toEqual({
      key: "worktree.branch_prefix",
      value: "feat",
      source: "local override",
    });
    expect(existsSync(configPath(project, "config.toml"))).toBe(false);
    expect(readFileSync(configPath(project, "config.local.toml"), "utf8")).toContain("feat");
  });

  it("unsets a project value so the project file applies again", async () => {
    const project = await addProject();
    writeFileSync(configPath(project, "config.toml"), '[worktree]\nbranch_prefix = "team"\n');
    writeFileSync(configPath(project, "config.local.toml"), '[worktree]\nbranch_prefix = "mine"\n');
    const response = await put(`/${project.id}/settings`, {
      key: "worktree.branch_prefix",
      unset: true,
    });
    expect(response.status).toBe(200);
    expect(savedOf(await response.json())).toEqual({
      key: "worktree.branch_prefix",
      value: "team",
      source: "project file",
    });
  });

  it("unsets a global value so the default applies again", async () => {
    writeSettings('{"retention":{"days":7}}');
    const response = await put("/settings", { key: "retention.days", unset: true });
    expect(response.status).toBe(200);
    expect(savedOf(await response.json())).toEqual({
      key: "retention.days",
      value: 30,
      source: "default",
    });
  });

  it("refuses a global value of the wrong type and leaves the file as it was", async () => {
    const text = '{"retention":{"days":7}}';
    writeSettings(text);
    await expectRefused(
      await put("/settings", { key: "retention.days", value: "seven" }),
      "bad_settings",
      "retention.days",
    );
    expect(readFileSync(settingsPath(), "utf8")).toBe(text);
  });

  it("refuses a project value of the wrong type and leaves the file as it was", async () => {
    const project = await addProject();
    const text = '[worktree]\nbranch_prefix = "mine"\n';
    writeFileSync(configPath(project, "config.local.toml"), text);
    await expectRefused(
      await put(`/${project.id}/settings`, { key: "worktree.branch_prefix", value: 5 }),
      "bad_project_config",
      "worktree.branch_prefix",
    );
    expect(readFileSync(configPath(project, "config.local.toml"), "utf8")).toBe(text);
  });

  it("refuses an unknown key, naming it", async () => {
    await expectRefused(
      await put("/settings", { key: "retention.dayz", value: 7 }),
      "bad_settings",
      "retention.dayz",
    );
    const project = await addProject();
    await expectRefused(
      await put(`/${project.id}/settings`, { key: "worktree.nope", value: 7 }),
      "bad_project_config",
      "worktree.nope",
    );
  });

  it("refuses a global key on the project route", async () => {
    const project = await addProject();
    await expectRefused(
      await put(`/${project.id}/settings`, { key: "retention.days", value: 7 }),
      "bad_project_config",
      "is a global setting",
    );
  });

  it("checks router keys with the router's own parser", async () => {
    const text = '{"retention":{"days":7}}';
    writeSettings(text);
    await expectRefused(
      await put("/settings", { key: "router.threshold", value: "high" }),
      "bad_settings",
      "threshold",
    );
    expect(readFileSync(settingsPath(), "utf8")).toBe(text);

    const response = await put("/settings", { key: "router.threshold", value: 0.5 });
    expect(response.status).toBe(200);
    expect(savedOf(await response.json())).toEqual({
      key: "router.threshold",
      value: 0.5,
      source: "global",
    });
  });

  // The seam lets a reserved section through for its owner; the page may only change keys it lists.
  it("refuses a whole router section, naming the key, and leaves the file as it was", async () => {
    const text = '{"retention":{"days":7}}';
    writeSettings(text);
    await expectRefused(
      await put("/settings", { key: "router", value: { threshold: 0.5 } }),
      "bad_settings",
      "router",
    );
    expect(readFileSync(settingsPath(), "utf8")).toBe(text);
  });

  it("refuses the actions section on the project route and writes no file", async () => {
    const project = await addProject();
    await expectRefused(
      await put(`/${project.id}/settings`, { key: "actions", value: "invalid" }),
      "bad_project_config",
      "actions",
    );
    expect(existsSync(configPath(project, "config.local.toml"))).toBe(false);
  });

  // The seam checks the new file, so a save may repair a value that is wrong on disk.
  it("replaces a global value that is invalid on disk", async () => {
    writeSettings('{"retention":{"days":"seven"}}');
    const response = await put("/settings", { key: "retention.days", value: 7 });
    expect(response.status).toBe(200);
    expect(savedOf(await response.json())).toEqual({
      key: "retention.days",
      value: 7,
      source: "global",
    });
  });

  it("replaces invalid tiers on disk while checking new model selections", async () => {
    writeSettings('{"tiers":"invalid"}');
    const value = { ...DEFAULT_TIERS, "manual/new": "medium" };
    expect((await put("/settings", { key: "tiers", value })).status).toBe(200);
    expect((await entry("tiers")).value).toEqual(value);
  });

  it("unsets a router value that is invalid on disk", async () => {
    writeSettings('{"router":{"threshold":"high"}}');
    const response = await put("/settings", { key: "router.threshold", unset: true });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { setting: { source: string } }).setting.source).toBe(
      "default",
    );
  });

  it("replaces a project value that is invalid on disk", async () => {
    const project = await addProject();
    writeFileSync(configPath(project, "config.local.toml"), "[worktree]\nbranch_prefix = 5\n");
    const response = await put(`/${project.id}/settings`, {
      key: "worktree.branch_prefix",
      value: "feat",
    });
    expect(response.status).toBe(200);
    expect(savedOf(await response.json())).toEqual({
      key: "worktree.branch_prefix",
      value: "feat",
      source: "local override",
    });
  });

  it("answers 400 for a body with neither value nor unset", async () => {
    expect((await put("/settings", { key: "retention.days" })).status).toBe(400);
    const project = await addProject();
    expect((await put(`/${project.id}/settings`, { key: "worktree.copy" })).status).toBe(400);
  });

  it("answers 404 project_not_found for an unknown project", async () => {
    const response = await put("/nope/settings", { key: "worktree.copy", value: [] });
    expect(response.status).toBe(404);
    expect(((await response.json()) as ErrorBody).error.code).toBe("project_not_found");
  });
});

describe("GET /api/projects/:id/config", () => {
  it("answers settings with the two worktree entries, each with its schema and default", async () => {
    const project = await addProject();
    const response = await server.request("GET", `/api/projects/${project.id}/config`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { settings: unknown };
    const settings = parse(Type.Array(SettingEntry), body.settings, "project config settings");
    expect(settings).toMatchObject([
      {
        key: "worktree.branch_prefix",
        value: "spore",
        source: "default",
        schema: { type: "string", pattern: "^[a-zA-Z0-9._-]+$" },
        default: "spore",
      },
      {
        key: "worktree.copy",
        value: [],
        source: "default",
        schema: { type: "array", items: { type: "string", minLength: 1 } },
        default: [],
      },
    ]);
  });
});
