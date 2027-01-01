import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "@pi-spore/module-api";
import {
  containsCredentialPattern,
  nativePin,
  PipelineFile,
  type PipelineSource,
  type PipelineStage,
  parse,
  ValidationError,
} from "@pi-spore/shared";
import { parse as parseToml } from "smol-toml";

/** Used when no user or project file has the id `default`. It goes through the same parser, so it has a hash too. */
export const BUILT_IN_DEFAULT = `id = "default"

[[stage]]
name = "implement"
role = "worker"
tier = "route"

[[stage]]
name = "review"
role = "reviewer"

[[stage]]
name = "adversarial"
role = "adversarial-reviewer"
with_previous = true

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
`;

/** Used when no user or project file has the id `light`: `default` without the adversarial stage, for small slices. */
export const BUILT_IN_LIGHT = `id = "light"

[[stage]]
name = "implement"
role = "worker"
tier = "route"

[[stage]]
name = "review"
role = "reviewer"

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
`;

/** Used when no user or project file has the id `revise`: a short fix pass by the worker of an earlier run. */
export const BUILT_IN_REVISE = `id = "revise"

[[stage]]
name = "fix"
role = "worker"
worker = "reuse"

[[stage]]
name = "review"
role = "reviewer"

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
`;

const PR_CONFLICT = `id = "pr-conflict"

[[stage]]
name = "implement"
role = "worker"
tier = "route"

[[stage]]
name = "review"
role = "reviewer"

[[stage]]
name = "gates"
with_previous = true
gates = ["check", "test"]
fail_first = "artifact"
`;

const BUILT_INS = [
  { id: "default", text: BUILT_IN_DEFAULT },
  { id: "light", text: BUILT_IN_LIGHT },
  { id: "pr-conflict", text: PR_CONFLICT },
  { id: "revise", text: BUILT_IN_REVISE },
];

/** A pipeline file that passed every check. */
export interface Pipeline {
  id: string;
  source: PipelineSource;
  path?: string;
  hash: string;
  stages: PipelineStage[];
}

export interface FailedPipeline {
  id: string;
  source: PipelineSource;
  path: string;
  error: string;
}

export type PipelineEntry = Pipeline | FailedPipeline;

const TOP_KEYS = ["id", "stage"];
const AGENT_KEYS = [
  "name",
  "role",
  "model",
  "tier",
  "access",
  "cli",
  "context7",
  "unity_mcp",
  "runtimes",
  "thinking",
];
const WORKER_KEYS = [...AGENT_KEYS, "worker", "runtime", "effort", "file"];
const REVIEWER_KEYS = [
  ...AGENT_KEYS,
  "runtime",
  "effort",
  "rounds",
  "fix_passes",
  "early_stop",
  "min_strength_over",
  "with_previous",
  "polish",
];
// with_previous passes the key check here so a gate stage gets the specific refusal in checkStages.
const GATE_KEYS = ["name", "gates", "fail_first", "with_previous"];
const ALL_STAGE_KEYS = new Set([...WORKER_KEYS, ...REVIEWER_KEYS, ...GATE_KEYS]);

/** The model `tier = "route"` stands for. */
export const ROUTE_MODEL = "spore/auto";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads one pipeline file and checks it. `name` is the file name without `.toml`, which the file's `id` must
 * equal. `label` is the path shown in errors. Any problem throws a 422 `bad_pipeline` that names the file.
 */
export function parsePipeline(
  bytes: Buffer,
  name: string,
  source: PipelineSource,
  label: string,
): Pipeline {
  const bad = (reason: string) => new ApiError(422, "bad_pipeline", `${label}: ${reason}`);
  let raw: Record<string, unknown>;
  try {
    raw = parseToml(bytes.toString("utf8"));
  } catch (error) {
    throw bad(`not valid TOML: ${(error as Error).message}`);
  }
  // TypeBox names no key for an extra property, so unknown keys are found here first.
  for (const key of Object.keys(raw))
    if (!TOP_KEYS.includes(key)) throw bad(`unknown key "${key}"`);
  if (Array.isArray(raw.stage)) {
    for (const stage of raw.stage) {
      if (!isRecord(stage)) continue;
      for (const key of Object.keys(stage)) {
        if (!ALL_STAGE_KEYS.has(key))
          throw bad(`stage ${JSON.stringify(stage.name ?? "?")} has unknown key "${key}"`);
      }
    }
  }
  let file: PipelineFile;
  try {
    file = parse(PipelineFile, raw, label);
  } catch (error) {
    if (error instanceof ValidationError) throw new ApiError(422, "bad_pipeline", error.message);
    throw error;
  }
  if (file.id !== name) throw bad(`id "${file.id}" must equal the file name "${name}"`);
  const first = file.stage[0];
  if (
    first?.role === "worker" &&
    (first.runtime || (first.runtimes && !first.runtimes.includes("pi"))) &&
    !first.file &&
    first.access !== "isolated"
  ) {
    for (const stage of file.stage) {
      if (stage.runtime || (stage.runtimes && !stage.runtimes.includes("pi")))
        stage.access ??= "workspace";
    }
  }
  checkStages(file.stage, name, source, bad);
  return {
    id: file.id,
    source,
    ...(source === "built-in" ? {} : { path: label }),
    hash: createHash("sha256").update(bytes).digest("hex"),
    stages: file.stage,
  };
}

function checkStages(
  stages: readonly PipelineStage[],
  name: string,
  source: PipelineSource,
  bad: (reason: string) => ApiError,
): void {
  const seen = new Set<string>();
  stages.forEach((stage, index) => {
    const where = `stage "${stage.name}"`;
    if (seen.has(stage.name)) throw bad(`${where}: the name is used twice`);
    seen.add(stage.name);
    // A file in the repository never chooses models.
    if (stage.model !== undefined && source === "project") {
      throw bad(
        `${where}: model is not allowed in project pipeline files (R17.3); set it in ~/.pi-spore/pipelines/${name}.toml`,
      );
    }
    if (stage.gates !== undefined && stage.role !== undefined)
      throw bad(`${where}: a stage is an agent stage or a gate stage, never both`);
    if (stage.gates === undefined && stage.role === undefined)
      throw bad(`${where}: needs a role or gates`);
    const kind = stage.gates !== undefined ? "gate" : (stage.role as string);
    const allowed = kind === "gate" ? GATE_KEYS : kind === "worker" ? WORKER_KEYS : REVIEWER_KEYS;
    for (const key of Object.keys(stage)) {
      if (!allowed.includes(key))
        throw bad(`${where}: key "${key}" is not allowed on a ${kind} stage`);
    }
    if (
      stage.runtimes &&
      (source !== "user" ||
        BUILT_INS.some((entry) => entry.id === name) ||
        stage.runtime ||
        stage.model ||
        stage.worker ||
        stage.effort ||
        stage.thinking)
    )
      throw bad(
        `${where}: runtimes requires a separate user pipeline without reuse or an explicit model, runtime or effort`,
      );
    if (
      stage.thinking &&
      (source !== "user" || stage.runtime || !stage.model || stage.model === ROUTE_MODEL)
    )
      throw bad(`${where}: thinking requires an explicit Pi model in a user pipeline`);
    const native = stage.runtime || stage.runtimes?.some((runtime) => runtime !== "pi");
    if (stage.file && !native) throw bad(`${where}: file requires a native worker`);
    if (stage.unity_mcp && (!native || stage.role !== "worker" || stage.access !== "workspace"))
      throw bad(`${where}: Unity MCP requires a native workspace worker`);
    if (stage.cli && (!native || !stage.access))
      throw bad(`${where}: cli requires a multi-file native stage`);
    if (
      stage.context7 &&
      (!native ||
        stage.access !== "workspace" ||
        !stage.context7.query.trim() ||
        containsCredentialPattern(JSON.stringify(stage.context7)))
    )
      throw bad(`${where}: Context7 requires a native workspace stage and a fixed public query`);
    if (stage.access && (!native || stage.file || BUILT_INS.some((entry) => entry.id === name)))
      throw bad(`${where}: access needs a separate native user pipeline without file`);
    if (stage.access === "workspace" && stages[0]?.access !== "workspace")
      throw bad(`${where}: workspace review requires a workspace worker`);
    if (native) {
      if (stage.role === "worker") {
        if (BUILT_INS.some((entry) => entry.id === name) || stage.worker)
          throw bad(`${where}: a native worker needs a separate user pipeline without reuse`);
        if (
          stage.file &&
          (!/^(?:[\w-]+\/){0,12}[\w-]+(?:\.[\w-]+)*\.(?:ts|tsx|js|jsx|py|cs|rs|go|java|md|txt)$/.test(
            stage.file,
          ) ||
            /(?:^|[./_-])(?:agents|claude|hooks?|scripts?|config|settings|setup|build|secrets?|env|credentials?|tokens?|auth|passwords?|keys?|private|vendor|node_modules)(?:[./_-]|$)/i.test(
              stage.file,
            ))
        )
          throw bad(`${where}: expected a safe source file path`);
        const gates = stages.flatMap((member) => member.gates ?? []);
        if (
          !stages.some((member) => member.role === "reviewer") ||
          !gates.includes("check") ||
          !gates.includes("test")
        )
          throw bad(
            `${where}: a native worker requires independent review and check and test gates`,
          );
      }
      if (
        stage.runtime &&
        (source !== "user" ||
          !nativePin(stage.runtime, stage.model, stage.effort) ||
          stage.tier !== undefined)
      )
        throw bad(
          `${where}: native review needs a user pipeline, model = "${stage.runtime}/<model id>" and explicit ${stage.runtime === "codex" ? "low, medium, high or xhigh" : "low"} effort without a tier`,
        );
    } else if (stage.effort) throw bad(`${where}: effort requires a native runtime`);
    if (stage.model !== undefined && stage.tier !== undefined)
      throw bad(`${where}: set model or tier, not both`);
    if (stage.worker === "reuse" && (stage.model !== undefined || stage.tier !== undefined))
      throw bad(
        `${where}: worker = "reuse" keeps the earlier worker and its model; remove model and tier`,
      );
    if (stage.tier !== undefined && stage.tier !== "route")
      throw bad(`${where}: tier ${stage.tier} is not built; use route or model`);
    if (stage.role === "worker" && index !== 0)
      throw bad(`${where}: only the first stage may be the worker stage`);
    // A group never holds the worker stage.
    if (stage.with_previous === true && index === 1)
      throw bad(
        `${where}: with_previous = true needs a stage before it in the group; the worker stage is never in a group`,
      );
  });
  if (stages[0]?.role !== "worker") throw bad("the first stage must be the worker stage");
}

export function checkResolved(stages: PipelineStage[], id: string) {
  checkStages(stages, id, "user", (reason) => new ApiError(422, "bad_pipeline", reason));
}

const noFolder = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function readFolder(dir: string, source: PipelineSource): Promise<PipelineEntry[]> {
  const names = await readdir(dir).catch((error) => {
    if (noFolder(error)) return [];
    throw error;
  });
  const entries: PipelineEntry[] = [];
  for (const file of names.filter((entry) => entry.endsWith(".toml")).sort()) {
    const path = join(dir, file);
    const id = file.slice(0, -".toml".length);
    try {
      const entry = parsePipeline(await readFile(path), id, source, path);
      if (
        (entry.stages[0]?.runtime || entry.stages.some((s) => s.access || s.runtimes)) &&
        ((await realpath(path)) !== path || (await lstat(path)).nlink !== 1)
      )
        throw new ApiError(
          422,
          "bad_pipeline",
          "Use a regular, unlinked user pipeline file for a native worker",
        );
      entries.push(entry);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      entries.push({ id, source, path, error: error.message });
    }
  }
  return entries;
}

/**
 * A project file wins unless it would shadow a native worker. A bad file never falls back to a built-in.
 */
export async function loadPipelines(userDir: string, projectDir: string): Promise<PipelineEntry[]> {
  const byId = new Map<string, PipelineEntry>();
  for (const entry of await readFolder(userDir, "user")) byId.set(entry.id, entry);
  for (const entry of await readFolder(projectDir, "project")) {
    const user = byId.get(entry.id);
    if (
      user &&
      "stages" in user &&
      (user.stages[0]?.runtime || user.stages.some((s) => s.access || s.runtimes))
    )
      byId.set(entry.id, {
        id: entry.id,
        source: entry.source,
        path: entry.path ?? entry.id,
        error:
          "Project pipeline conflicts with a native worker pipeline. Choose a distinct user pipeline id.",
      });
    else byId.set(entry.id, entry);
  }
  for (const { id, text } of BUILT_INS) {
    if (!byId.has(id)) byId.set(id, builtInPipeline(id, text));
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

const builtInPipeline = (id: string, text: string) =>
  parsePipeline(Buffer.from(text), id, "built-in", `built-in ${id}`);
