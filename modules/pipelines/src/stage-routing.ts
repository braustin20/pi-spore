import type { Agents } from "@pi-spore/mod-agents/server";
import { ApiError } from "@pi-spore/module-api";
import {
  type LadderEntry,
  loadSettings,
  type RoutingRecord,
  routeStage,
  type StageClassifier,
} from "@pi-spore/router";
import {
  NativeEffort,
  type PipelineStage,
  parse,
  ThinkingLevel,
  type Workspace,
} from "@pi-spore/shared";
import { checkResolved, type Pipeline, ROUTE_MODEL } from "./files.js";

export type Routes = Record<string, RoutingRecord>;

export function reviewedWorker(stages: PipelineStage[], bugFix: boolean) {
  const [worker, ...downstream] = stages;
  const gates = downstream.flatMap((s) => s.gates ?? []);
  return (
    worker?.role === "worker" &&
    worker.worker !== "reuse" &&
    downstream.some((s) => s.role === "reviewer" || s.role === "adversarial-reviewer") &&
    gates.includes("check") &&
    gates.includes("test") &&
    (!bugFix || downstream.some((s) => s.fail_first === "artifact"))
  );
}

export function resolvedStages(entry: Pipeline, routes: Routes, reviewOnly: boolean) {
  const stages = entry.stages.map((stage) => {
    if (!stage.runtimes) return stage;
    const { runtimes, tier: _tier, ...rest } = stage;
    const route = routes[stage.name];
    if (!route && reviewOnly && stage.role === "worker") return stage;
    if (!route?.runtime || !runtimes.includes(route.runtime) || !route.model)
      throw new Error(`Missing route for ${stage.name}`);
    if (route.runtime === "pi")
      return {
        ...rest,
        model: route.model,
        thinking: parse(ThinkingLevel, route.thinking, "Pi thinking"),
      };
    return {
      ...rest,
      runtime: route.runtime,
      model: route.model,
      effort: parse(NativeEffort, route.thinking, "Native effort"),
    };
  });
  const first = stages[0];
  if (
    first?.access === "workspace" ||
    (first?.runtime && !first.file && first.access !== "isolated")
  ) {
    for (const stage of stages) if (stage.runtime) stage.access ??= "workspace";
  }
  checkResolved(stages, entry.id);
  // No worker launches, but its access still determines gate isolation.
  if (reviewOnly && first?.runtimes)
    stages[0] = { name: first.name, role: "worker", ...(first.access && { access: first.access }) };
  return stages;
}

export function stageRouting(
  home: string,
  agents: Agents,
  now: () => number,
  classifier?: StageClassifier,
) {
  return async (
    workspace: Workspace,
    caller: string,
    stage: PipelineStage,
    brief: string,
    reviewed: boolean,
    pin?: LadderEntry,
  ) => {
    try {
      const settings = await loadSettings(home);
      if (stage.runtimes && !stage.tier && stage.role) {
        pin = settings.stageRoles[stage.role];
        if (!pin)
          throw new Error(
            `Stage ${stage.name}: configure router.stageRoles.${stage.role} or set tier = "route"`,
          );
      }
      const needsNative =
        stage.access || stage.file || stage.cli || stage.context7 || stage.unity_mcp;
      return await routeStage({
        home,
        workspaceId: workspace.id,
        cwd: workspace.path,
        now,
        stage: stage.name,
        settings,
        brief:
          stage.role === "worker"
            ? brief
            : `Independent ${stage.role} review of the implementation:\n${brief}`,
        reviewed,
        ...(pin && { pin }),
        ...(classifier && { classifier }),
        ...(stage.runtimes && {
          runtimes: stage.runtimes.filter((runtime) => runtime !== "pi" || !needsNative),
        }),
        catalog: () => agents.availableModels(caller),
        native: async (runtime) => {
          if (stage.access === "isolated") agents.checkProjectWiki(runtime);
          await agents.checkNative(runtime, stage.cli);
        },
      });
    } catch (error) {
      throw new ApiError(422, "stage_route_unavailable", (error as Error).message);
    }
  };
}

export function piLaunch(route: RoutingRecord) {
  if (route.runtime !== "pi" || !route.model) throw new Error("Expected a resolved Pi stage");
  return route.route === "local"
    ? { model: ROUTE_MODEL }
    : { model: route.model, thinking: parse(ThinkingLevel, route.thinking, "Pi thinking") };
}
