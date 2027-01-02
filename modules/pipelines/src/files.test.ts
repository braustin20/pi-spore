import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@pi-spore/module-api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILT_IN_DEFAULT,
  BUILT_IN_LIGHT,
  BUILT_IN_REVISE,
  loadPipelines,
  type PipelineEntry,
  parsePipeline,
} from "./files.js";

let scratch: string;
let userDir: string;
let projectDir: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-pipelines-")));
  userDir = join(scratch, "user");
  projectDir = join(scratch, "project");
  mkdirSync(userDir);
  mkdirSync(projectDir);
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const implementOnly = (id: string, extra = "") => `id = "${id}"

[[stage]]
name = "implement"
role = "worker"
${extra}`;

const write = (dir: string, id: string, text: string) => {
  writeFileSync(join(dir, `${id}.toml`), text);
  return join(dir, `${id}.toml`);
};

const entryOf = async (id: string): Promise<PipelineEntry> => {
  const found = (await loadPipelines(userDir, projectDir)).find((entry) => entry.id === id);
  if (!found) throw new Error(`No pipeline ${id}`);
  return found;
};

/** The 422 a file raises, with its message. */
const refusal = (text: string, source: "user" | "project" = "user", name = "p") => {
  try {
    parsePipeline(Buffer.from(text), name, source, `/files/${name}.toml`);
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 422, code: "bad_pipeline" });
    return (error as ApiError).message;
  }
  throw new Error("The file was accepted");
};

describe("pipeline files", () => {
  it("reserves native runtime selection for explicitly pinned user stages", () => {
    const native = 'runtime = "antigravity"\nmodel = "antigravity/gemini-helium"\neffort = "low"';
    const review = `${implementOnly("p")}\n[[stage]]\nname = "review"\nrole = "reviewer"\n${native}`;
    expect(refusal(implementOnly("p", native))).toContain("independent review");
    expect(refusal(`${review}\naccess = "workspace"`)).toContain("workspace worker");
    const worker = implementOnly("p", `${native}\nfile = "src/thing.ts"`);
    expect(refusal(worker)).toContain("independent review");
    expect(refusal(`${worker}\naccess = "isolated"`)).toContain("without file");
    expect(refusal(implementOnly("p", 'access = "isolated"'))).toContain("native user pipeline");
    expect(refusal(`${review}\nunity_mcp = true`)).toContain("Unity MCP");
    expect(
      refusal(`${review}\ncontext7 = { libraryId = "/demo/library", query = "usage" }`),
    ).toContain("Context7 requires a native workspace");
    expect(refusal(`${review}\ncli = "installed"`)).toContain("multi-file native");
    expect(refusal(worker, "project")).toContain("model is not allowed");
    for (const path of [
      "../escape.ts",
      ".git/hooks/post-commit.js",
      "token.txt",
      "src/settings.ts",
      "vite.config.ts",
    ])
      expect(refusal(worker.replace("src/thing.ts", path))).toContain("safe source file");
    expect(refusal(review, "project")).toContain("model is not allowed");
    expect(refusal(review.replace("antigravity/", "pi/"))).toContain("native review needs");
    expect(refusal(review.replace('effort = "low"', 'tier = "route"'))).toContain(
      "native review needs",
    );
    expect(refusal(review.replace('runtime = "antigravity"', ""))).toContain("effort requires");
    const codex = review.replaceAll("antigravity", "codex").replace("gemini-helium", "gpt-5.4");
    expect(refusal(codex, "project")).toContain("model is not allowed");
    for (const wrong of ["openai/gpt-5.4", "openai-codex/gpt-5.4", "codex/auto"])
      expect(refusal(codex.replace("codex/gpt-5.4", wrong))).toContain("native review needs");
    expect(refusal(review.replace('"low"', '"high"'))).toContain("native review needs");
    expect(refusal(codex.replace('"low"', '"max"'))).toContain("effort");
    const auto = review.replace(native, 'runtimes = ["pi", "codex"]\ntier = "route"');
    expect(refusal(auto, "project")).toContain("separate user pipeline");
    expect(refusal(`${auto}\nunity_mcp = true`)).toContain("Unity MCP");
    expect(refusal(`${auto}\ncli = "installed"`)).toContain("multi-file");
    expect(
      refusal(
        `${auto}\naccess = "isolated"\ncontext7 = { libraryId = "/demo/library", query = "usage" }`,
      ),
    ).toContain("Context7");
  });
  it("lets a project file win over a user file with the same id", async () => {
    write(userDir, "p", implementOnly("p"));
    const projectPath = write(
      projectDir,
      "p",
      `${implementOnly("p")}\n[[stage]]\nname = "gates"\ngates = ["check"]\n`,
    );
    write(userDir, "other", implementOnly("other"));

    const entries = await loadPipelines(userDir, projectDir);

    expect(entries.map((entry) => [entry.id, entry.source])).toEqual([
      ["default", "built-in"],
      ["light", "built-in"],
      ["other", "user"],
      ["p", "project"],
      ["pr-conflict", "built-in"],
      ["revise", "built-in"],
    ]);
    expect(entries.find((entry) => entry.id === "p")).toMatchObject({ path: projectPath });
  });

  it("lists the built-in default, with a hash, when no file has the id default", async () => {
    const entry = await entryOf("default");

    expect(entry).toMatchObject({
      source: "built-in",
      hash: createHash("sha256").update(BUILT_IN_DEFAULT).digest("hex"),
    });
    expect("stages" in entry && entry.stages.map((stage) => stage.name)).toEqual([
      "implement",
      "review",
      "adversarial",
      "gates",
    ]);
    expect("stages" in entry && entry.stages.map((stage) => stage.with_previous)).toEqual([
      undefined,
      undefined,
      true,
      undefined,
    ]);
    expect(entry).not.toHaveProperty("path");
  });

  it("lists the built-in revise pipeline: a fix by the reused worker, one review, then the gates", async () => {
    const entry = await entryOf("revise");

    expect(entry).toMatchObject({
      source: "built-in",
      hash: createHash("sha256").update(BUILT_IN_REVISE).digest("hex"),
      stages: [
        { name: "fix", role: "worker", worker: "reuse" },
        { name: "review", role: "reviewer" },
        { name: "gates", gates: ["check", "test"], fail_first: "artifact" },
      ],
    });
    expect(entry).not.toHaveProperty("path");
  });

  it("lists the built-in light pipeline: implement, review, then the gates, with no adversarial stage", async () => {
    const entry = await entryOf("light");

    expect(entry).toMatchObject({
      source: "built-in",
      hash: createHash("sha256").update(BUILT_IN_LIGHT).digest("hex"),
      stages: [
        { name: "implement", role: "worker", tier: "route" },
        { name: "review", role: "reviewer" },
        { name: "gates", gates: ["check", "test"], fail_first: "artifact" },
      ],
    });
    expect("stages" in entry && entry.stages).toHaveLength(3);
    expect(entry).not.toHaveProperty("path");
  });

  it("accepts deprecated reviewer loop keys in existing pipeline files without failing", () => {
    const legacy = `${implementOnly("p")}\n[[stage]]\nname = "review"\nrole = "reviewer"\nrounds = 2\nfix_passes = 1\nearly_stop = "jev"\npolish = true\n`;
    const parsed = parsePipeline(Buffer.from(legacy), "p", "user", "/files/p.toml");
    expect(parsed.stages[1]).toMatchObject({
      name: "review",
      role: "reviewer",
      rounds: 2,
      fix_passes: 1,
      early_stop: "jev",
      polish: true,
    });
  });

  it.each([
    ["light", "user"],
    ["revise", "project"],
    ["default", "user"],
  ] as const)(
    "uses a %s file in the %s folder in place of the built-in one",
    async (id, source) => {
      write(source === "user" ? userDir : projectDir, id, implementOnly(id));

      expect(await entryOf(id)).toMatchObject({ source });
    },
  );

  it("allows worker reuse only on the worker stage, and never with a model or tier", () => {
    const reviewer = `${implementOnly("p")}\n[[stage]]\nname = "review"\nrole = "reviewer"\nworker = "reuse"\n`;
    expect(refusal(reviewer)).toBe(
      '/files/p.toml: stage "review": key "worker" is not allowed on a reviewer stage',
    );
    expect(refusal(implementOnly("p", 'worker = "reuse"\nmodel = "fake/a-1"'))).toBe(
      '/files/p.toml: stage "implement": worker = "reuse" keeps the earlier worker and its model; remove model and tier',
    );
    expect(refusal(implementOnly("p", 'worker = "reuse"\ntier = "route"'))).toContain(
      'worker = "reuse" keeps the earlier worker and its model',
    );
  });

  it.each([
    [
      "on the worker stage",
      implementOnly("p", "with_previous = true"),
      '/files/p.toml: stage "implement": key "with_previous" is not allowed on a worker stage',
    ],
    [
      "on the stage right after the worker stage",
      `${implementOnly("p")}\n[[stage]]\nname = "review"\nrole = "reviewer"\nwith_previous = true\n`,
      '/files/p.toml: stage "review": with_previous = true needs a stage before it in the group; the worker stage is never in a group',
    ],
  ])("refuses with_previous %s", (_where, text, message) => {
    expect(refusal(text)).toBe(message);
  });

  it.each([
    [
      "a gate stage that joins a reviewer",
      `${implementOnly("p")}\n[[stage]]\nname = "review"\nrole = "reviewer"\n\n[[stage]]\nname = "gates"\ngates = ["check"]\nwith_previous = true\n`,
      { name: "gates", with_previous: true },
    ],
    [
      "a reviewer that joins a gate stage",
      `${implementOnly("p")}\n[[stage]]\nname = "gates"\ngates = ["check"]\n\n[[stage]]\nname = "review"\nrole = "reviewer"\nwith_previous = true\n`,
      { name: "review", with_previous: true },
    ],
    [
      "with_previous on a reviewer stage after another reviewer stage",
      `${implementOnly("p")}\n[[stage]]\nname = "review"\nrole = "reviewer"\nwith_previous = false\n\n[[stage]]\nname = "adversarial"\nrole = "adversarial-reviewer"\nwith_previous = true\n`,
      { name: "adversarial", with_previous: true },
    ],
  ])("accepts %s", (_what, text, last) => {
    const pipeline = parsePipeline(Buffer.from(text), "p", "user", "/files/p.toml");

    expect(pipeline.stages[2]).toMatchObject(last);
  });

  it("keeps a bad file in the list with its error, and does not fall back for a bad default", async () => {
    const path = write(
      userDir,
      "default",
      'id = "default"\n[[stage]]\nname = "implement"\nrole = "worker"\nnope = 1\n',
    );

    const entry = await entryOf("default");

    expect(entry).toMatchObject({ source: "user", path });
    expect("error" in entry && entry.error).toContain(
      `${path}: stage "implement" has unknown key "nope"`,
    );
  });

  it("names the file and the key of an unknown key, with status 422", () => {
    expect(refusal(implementOnly("p", "colour = 1"))).toBe(
      '/files/p.toml: stage "implement" has unknown key "colour"',
    );
    expect(refusal(`${implementOnly("p")}\n[extra]\nx = 1\n`)).toBe(
      '/files/p.toml: unknown key "extra"',
    );
  });

  it("refuses a model in a project file with the project-file error, and accepts it in a user file", () => {
    const text = implementOnly("p", 'model = "fake/strong-1"');

    expect(refusal(text, "project")).toBe(
      '/files/p.toml: stage "implement": model is not allowed in project pipeline files (R17.3); set it in ~/.pi-spore/pipelines/p.toml',
    );
    const pipeline = parsePipeline(Buffer.from(text), "p", "user", "/files/p.toml");
    expect(pipeline.stages[0]).toMatchObject({ model: "fake/strong-1" });
  });

  it("requires the id to match the file name", () => {
    expect(refusal(implementOnly("other"))).toBe(
      '/files/p.toml: id "other" must equal the file name "p"',
    );
  });

  it("says a tier other than route is not built", () => {
    expect(refusal(implementOnly("p", 'tier = "heavy"'))).toBe(
      '/files/p.toml: stage "implement": tier heavy is not built; use route or model',
    );
    expect(refusal(implementOnly("p", 'tier = "route"\nmodel = "fake/a-1"'))).toContain(
      "set model or tier, not both",
    );
  });

  it("refuses a second worker stage, and a first stage that is not the worker", () => {
    const second = `${implementOnly("p")}\n[[stage]]\nname = "again"\nrole = "worker"\n`;
    expect(refusal(second)).toBe(
      '/files/p.toml: stage "again": only the first stage may be the worker stage',
    );
    const reviewFirst = 'id = "p"\n[[stage]]\nname = "review"\nrole = "reviewer"\n';
    expect(refusal(reviewFirst)).toBe("/files/p.toml: the first stage must be the worker stage");
  });

  it("refuses keys of the other kind of stage", () => {
    expect(refusal(implementOnly("p", "rounds = 2"))).toBe(
      '/files/p.toml: stage "implement": key "rounds" is not allowed on a worker stage',
    );
    const gate = `${implementOnly("p")}\n[[stage]]\nname = "gates"\ngates = ["check"]\nrole = "reviewer"\n`;
    expect(refusal(gate)).toContain("an agent stage or a gate stage, never both");
    const polished = `${implementOnly("p")}\n[[stage]]\nname = "gates"\ngates = ["check"]\npolish = true\n`;
    expect(refusal(polished)).toBe(
      '/files/p.toml: stage "gates": key "polish" is not allowed on a gate stage',
    );
  });

  it("stores the SHA-256 of the file's bytes", () => {
    const bytes = Buffer.from(implementOnly("p"));

    const pipeline = parsePipeline(bytes, "p", "user", "/files/p.toml");

    expect(pipeline.hash).toBe(createHash("sha256").update(bytes).digest("hex"));
  });
});
