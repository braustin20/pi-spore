import { describe, expect, it } from "vitest";
import { parseProviderManifest } from "./provider-manifest.js";

const sample = {
  manifestVersion: 1,
  id: "strata2-qwen-2026-11-28",
  createdAt: "2026-11-28T10:00:00Z",
  createdBy: "homelab-maintainer",
  supersedes: "strata2-qwen-2026-10-01",
  endpoint: "http://strata2.tailnet.example:8080/v1",
  api: "openai-completions",
  model: "qwen3.8-flash-next-unsloth-ud-iq2_xs",
  tested: {
    at: "2026-11-28T09:40:00Z",
    contextWindow: 131072,
    maxOutput: 8192,
    concurrency: 1,
    outputTokensPerSecond: 42.5,
    prompts: ["Say OK.", "Call the add tool with 2 and 3."],
  },
  capabilities: { streaming: true, tools: true, reasoning: false, images: false },
  health: { url: "http://strata2.tailnet.example:8080/health", warmupSeconds: 30 },
  secretRef: "file:~/.pi-spore/providers/strata2.key",
  notes: "Served by llama.cpp.",
};

type Sample = typeof sample & Record<string, unknown>;

/** A deep copy of the sample, changed by `edit`. */
function manifest(edit: (copy: Sample) => void = () => {}): Sample {
  const copy = JSON.parse(JSON.stringify(sample)) as Sample;
  edit(copy);
  return copy;
}

/** Fake key strings, made at test time. */
const fakeKey = `sk-${"a1".repeat(12)}`;

function errorOf(value: unknown): string {
  try {
    parseProviderManifest(value);
  } catch (error) {
    expect((error as Error).name).toBe("ValidationError");
    return (error as Error).message;
  }
  throw new Error("expected the manifest to be refused");
}

describe("parseProviderManifest", () => {
  it("accepts the sample and returns it unchanged", () => {
    expect(parseProviderManifest(manifest())).toEqual(sample);
  });

  it("accepts a manifest without supersedes and notes, and with secretRef none", () => {
    const value = manifest((m) => {
      delete (m as Partial<Sample>).supersedes;
      delete (m as Partial<Sample>).notes;
      m.secretRef = "none";
    });
    expect(parseProviderManifest(value)).toEqual(value);
  });

  it.each([
    ["/notes", (m: Sample) => (m.notes = `key ${fakeKey}`)],
    ["/model", (m: Sample) => (m.model = fakeKey)],
    ["/createdBy", (m: Sample) => (m.createdBy = fakeKey)],
    ["/tested/prompts/0", (m: Sample) => (m.tested.prompts[0] = `Use ${fakeKey}`)],
    ["/extra", (m: Sample) => (m.extra = fakeKey)],
  ])("refuses a key value at %s and names the path, not the value", (path, edit) => {
    const message = errorOf(manifest(edit));
    expect(message).toContain(` ${path} looks like a secret value`);
    expect(message).not.toContain(fakeKey);
  });

  it.each([
    ["a prefix key", `ghp_${"Ab3".repeat(8)}`],
    ["a PEM header", "-----BEGIN RSA PRIVATE KEY-----"],
    ["a JWT", "eyJ" + "hbGci" + ".eyJzdWIi" + ".c2lnbmF0dXJl"],
    ["a Bearer token", `Authorization: Bearer ${"x9".repeat(6)}`],
    ["an api_key pair", `api_key=${"q7".repeat(6)}`],
    ["a long opaque run", `Zm9v${"Q2x".repeat(12)}`],
  ])("refuses %s", (_name, secret) => {
    const message = errorOf(manifest((m) => (m.notes = secret)));
    expect(message).toContain("/notes looks like a secret value");
    expect(message).not.toContain(secret);
  });

  it.each([
    fakeKey,
    "env:STRATA2_API_KEY",
    "file:/etc/passwd",
    "file:~/.pi-spore/providers/../x.key",
  ])("refuses secretRef %s", (secretRef) => {
    expect(errorOf(manifest((m) => (m.secretRef = secretRef)))).not.toContain(fakeKey);
    expect(errorOf(manifest((m) => (m.secretRef = secretRef)))).toMatch(
      /secretRef|looks like a secret/,
    );
  });

  it.each([
    "http://user:pass@host:8080/v1",
    "http://host/v1?key=1",
    "http://host/v1#x",
    "ftp://host",
  ])("refuses endpoint %s", (endpoint) => {
    expect(errorOf(manifest((m) => (m.endpoint = endpoint)))).toContain("/endpoint");
  });

  it("refuses user info in health.url", () => {
    const value = manifest((m) => (m.health.url = "http://user:pass@host:8080/health"));
    expect(errorOf(value)).toContain("/health/url");
  });

  it("refuses a missing or empty model", () => {
    expect(errorOf(manifest((m) => delete (m as Partial<Sample>).model))).toContain("model");
    expect(errorOf(manifest((m) => (m.model = "")))).toContain("/model");
  });

  it("refuses manifestVersion 2 with the unsupported-version message", () => {
    expect(errorOf(manifest((m) => (m.manifestVersion = 2)))).toBe(
      "Unsupported provider manifest version 2; pi-spore reads version 1",
    );
  });

  it("does not put a key-like manifestVersion in the message", () => {
    const message = errorOf(
      manifest((m) => ((m as Record<string, unknown>).manifestVersion = fakeKey)),
    );
    expect(message).toContain("/manifestVersion looks like a secret value");
    expect(message).not.toContain(fakeKey);
  });

  it("does not put a key-like field name in the message", () => {
    const message = errorOf(manifest((m) => (m[fakeKey] = 1)));
    expect(message).toContain("Invalid provider manifest: / looks like a secret value");
    expect(message).not.toContain(fakeKey);
  });

  it("refuses unknown fields at the top level and inside capabilities", () => {
    expect(errorOf(manifest((m) => (m.extra = "harmless")))).toContain(
      "must not have additional properties",
    );
    const nested = manifest((m) => Object.assign(m.capabilities, { vision: true }));
    expect(errorOf(nested)).toContain("/capabilities");
  });

  it("refuses an api dialect it does not know", () => {
    expect(errorOf(manifest((m) => (m.api = "anthropic-messages")))).toContain("/api");
  });
});
