import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { parse, SettingsView } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null;
const has = (node: Node, field: "title" | "description") =>
  typeof node[field] === "string" && node[field] !== "";

/** A path for each place of a schema that has no help text. */
function missing(path: string, node: Node, needsTitle: boolean): string[] {
  const misses: string[] = [];
  if (needsTitle && !has(node, "title")) misses.push(`${path} (title)`);
  if (needsTitle && !has(node, "description")) misses.push(`${path} (description)`);
  const children = (name: string): [string, unknown][] =>
    isNode(node[name]) ? Object.entries(node[name]) : [];
  for (const [name, child] of children("properties")) {
    if (isNode(child)) misses.push(...missing(`${path}.${name}`, child, true));
  }
  for (const [name, child] of children("patternProperties")) {
    if (isNode(child)) misses.push(...missing(`${path}.patternProperties.${name}`, child, false));
  }
  for (const name of ["items", "additionalProperties"]) {
    if (isNode(node[name])) misses.push(...missing(`${path}.${name}`, node[name], false));
  }
  if (Array.isArray(node.anyOf)) {
    node.anyOf.forEach((member, index) => {
      if (!isNode(member)) return;
      if ("const" in member) {
        for (const field of ["title", "description"] as const) {
          if (!has(member, field)) misses.push(`${path}.anyOf.${String(member.const)} (${field})`);
        }
      }
      misses.push(...missing(`${path}.anyOf[${index}]`, member, false));
    });
  }
  return misses;
}

let server: TestServer;
let scratch: string;

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "settings-help-"));
  for (const folder of ["home", "codex", "pi-agent"]) mkdirSync(join(scratch, folder));
  vi.stubEnv("HOME", join(scratch, "home"));
  vi.stubEnv("CODEX_HOME", join(scratch, "codex"));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(scratch, "pi-agent"));
  // No network: a module that polls at startup fails here instead of reaching a real service.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("the network is off in this test");
    }),
  );
  // Imported only now, because the usage module reads CODEX_HOME and fetch when the registry loads.
  const { serverModules } = await import("./modules.js");
  server = await createTestServer(serverModules);
});
afterEach(() => {
  server.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(scratch, { recursive: true, force: true });
});

it("gives every setting, field, tier, and thinking level a title and a description", async () => {
  const response = await server.request("GET", "/api/projects/settings");
  expect(response.status).toBe(200);
  const { settings } = parse(SettingsView, await response.json(), "settings");
  const keys = settings.map((setting) => setting.key);
  expect(keys).toContain("tiers");
  expect(keys).toContain("router.threshold");
  expect(keys.some((key) => key.startsWith("hermes."))).toBe(false);
  expect(settings.flatMap((setting) => missing(setting.key, setting.schema, true))).toEqual([]);
});
