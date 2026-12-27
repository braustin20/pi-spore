import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { ProjectQuestionsKey, type TaskPlan } from "@pi-spore/mod-attention/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type BridgeCaller, type ServerHost } from "@pi-spore/module-api";
import type { PipelineRun, PipelineStage, TestProof } from "@pi-spore/shared";
import type {
  StartRunRequest,
  TaskPrContext,
  TaskPrEvidence,
  TaskPrReader,
  TaskPrRemote,
} from "./contract.js";
import { type PrReview, supportsReview } from "./pr-review.js";

const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const unavailable = () =>
  new ApiError(
    409,
    "task_review_unavailable",
    "Missing or changed task approval, ownership, revision or review evidence",
  );

function matchesBrief(plan: TaskPlan, path: string, brief: string) {
  const index = plan.artifacts.findIndex(
    (file) => file.scope === "workspace" && file.path === path,
  );
  return index >= 0 && plan.hashes[index] === hash(brief);
}

export function taskPlanId(
  plans: TaskPlan[],
  kind: "work" | "review" | "update",
  request: StartRunRequest,
) {
  return plans.find((plan) =>
    plan.task.runs.some(
      (run) =>
        run.kind === kind &&
        run.name === request.name &&
        run.pipeline === request.pipeline &&
        run.brief === request.briefPath &&
        matchesBrief(plan, run.brief, request.brief),
    ),
  )?.id;
}

interface PriorWork {
  run: PipelineRun;
  planId: string | undefined;
  review: PrReview | undefined;
}

type Material = Pick<TaskPrEvidence, "manifests" | "proofs" | "sessions">;
export interface TaskReview extends TaskPrContext {
  plans: TaskPlan[];
  remote: TaskPrRemote;
  initialHead: string;
  material?: Material;
  reviewers: Record<string, string>;
  versions: Record<string, { revision: string; hash: string }>;
  digest?: string;
}

export function taskReviews(host: ServerHost, history: (id: string) => PriorWork[]) {
  const projects = host.use(ProjectsKey);
  const workspaces = host.use(WorkspacesKey);
  const agents = host.use(AgentsKey);
  const artifacts = host.use(ArtifactsKey);
  const questions = host.use(ProjectQuestionsKey);
  let reader: TaskPrReader | undefined;

  const current = (caller: BridgeCaller, task: TaskReview) => {
    const context = reader?.context(caller);
    if (
      !context ||
      !isDeepStrictEqual(context.grant, task.grant) ||
      !isDeepStrictEqual(context.integration, task.integration) ||
      !isDeepStrictEqual(questions.taskPlans(caller), task.plans)
    )
      throw unavailable();
  };

  const verify = async (caller: BridgeCaller, task: TaskReview, head: string) => {
    const { grant, remote, integration } = task;
    const { destination, projectId } = grant.snapshot;
    const { workspaceId } = caller;
    const workspace = workspaces.get(workspaceId);
    const project = await projects.get(projectId);
    const vcs = projects.vcsFor(project);
    const ownership = workspaces.conflictOwnership(workspaceId);
    if (
      !ownership.identity ||
      ownership.identity !== vcs.evidence?.identity(workspace.path) ||
      (!integration && ownership.runOwner) ||
      !vcs.verifyConflict ||
      !vcs.changes?.comparison ||
      remote.repository !== destination.repository ||
      remote.pushDestination !== destination.pushDestination ||
      remote.line !== grant.line ||
      remote.base !== destination.base ||
      !oid.test(remote.baseOid) ||
      (remote.kind === "update" &&
        (!oid.test(remote.postedHead) ||
          !Number.isSafeInteger(remote.number) ||
          remote.number < 1)) ||
      !isDeepStrictEqual(remote, await reader?.resolve(grant, remote.baseAncestor))
    )
      throw unavailable();
    await vcs.verifyConflict(project, workspace, head);
    const ancestors = new Set([task.initialHead, destination.initialOid]);
    for (const lane of integration?.lanes ?? []) {
      if (!lane.mergeId) throw unavailable();
      ancestors.add(lane.mergeId);
    }
    for (const ancestor of ancestors) {
      if (ancestor === head) continue;
      const diff = await vcs.changes.comparison(workspace, ancestor);
      if (diff.from !== ancestor || diff.to !== head) throw unavailable();
    }
    for (const plan of task.plans) {
      for (const [index, file] of plan.artifacts.entries()) {
        const { bytes } =
          file.scope === "workspace"
            ? await artifacts.readEvidence(workspaceId, file.path)
            : await artifacts.read({ scope: "project", id: projectId }, file.path);
        if (hash(bytes) !== plan.hashes[index]) throw unavailable();
      }
    }
    if ((await vcs.changes.head(workspace)) !== head) throw unavailable();
    for (const proof of task.material?.proofs ?? []) {
      if (version(proof.workspaceId, proof.path) !== proof.revision) throw unavailable();
    }
    for (const [path, stamp] of Object.entries(task.versions)) {
      if (version(workspaceId, path) !== stamp.revision) throw unavailable();
    }
    current(caller, task);
  };

  const version = (id: string, path: string) => {
    const revision = artifacts.revision({ scope: "workspace", id }, path);
    if (!revision) throw unavailable();
    return revision;
  };

  const sources = async (
    caller: BridgeCaller,
    task: TaskReview,
    stages: PipelineStage[],
    finalId?: string,
  ) => {
    const { integration, plans } = task;
    const authors = new Set([caller.agentId]);
    const manifests: Material["manifests"] = [];
    const proofs: Material["proofs"] = [];
    const work = history(caller.workspaceId).filter(
      ({ run }) => run.workerAgentId || run.id === finalId,
    );
    const named = plans.flatMap(({ task }) => task.runs);
    if (integration) {
      const lanes = integration.run.lanes;
      const gates = stages.flatMap((stage) => stage.gates ?? []);
      const approved = named.filter((r) => r.kind === "lane");
      if (
        !lanes.length ||
        lanes.length !== approved.length ||
        new Set(lanes.map((lane) => lane.name)).size !== lanes.length ||
        integration.run.questions.some((q) => q.state === "open") ||
        integration.run.gates.some((gate) => !gates.includes(gate)) ||
        work.some(({ run }) => run.workerAgentId)
      )
        throw unavailable();
      for (const lane of lanes) {
        const ref: (typeof integration.lanes)[number] | undefined = integration.lanes.find(
          (item) => item.id === lane.id,
        );
        const plan: TaskPlan | undefined = plans.find((item) => item.id === ref?.planId);
        // A revision replaces lane.brief, but the launch plan still names the original path.
        const launch = plan?.task.runs.find(
          (r) =>
            r.kind === "lane" &&
            r.name === lane.name &&
            r.pipeline === lane.pipeline &&
            r.cardId === lane.cardId,
        );
        if (
          !plan ||
          !launch ||
          !ref?.mergeId ||
          lane.state !== "merged" ||
          !lane.workspaceId ||
          !lane.pipelineRunId
        )
          throw unavailable();
        const runs = history(lane.workspaceId);
        const latest = runs.at(-1)?.run;
        if (
          latest?.id !== lane.pipelineRunId ||
          latest.state !== "passed" ||
          !runs[0] ||
          (launch.brief !== lane.brief && !runs.slice(1).some(({ run }) => !run.cuts)) ||
          !matchesBrief(plan, launch.brief, runs[0].run.brief) ||
          runs[0].run.pipelineId !== lane.pipeline
        )
          throw unavailable();
        work.push(...runs);
      }
    } else {
      // Every approved version of a brief must already match the same workspace file.
      const scheduled = new Map<string, (typeof named)[number]>();
      for (const item of named) {
        if (item.kind !== "work") continue;
        const prior = scheduled.get(item.name);
        if (prior && !isDeepStrictEqual(prior, item)) throw unavailable();
        scheduled.set(item.name, item);
      }
      const started = work.filter(({ run }) => run.workerAgentId && !run.cuts);
      if (
        !scheduled.size ||
        started.length !== scheduled.size ||
        new Set(started.map(({ run }) => run.name)).size !== started.length
      )
        throw unavailable();
      for (const { run, planId } of work) {
        if (!run.workerAgentId || run.cuts) continue;
        const plan = plans.find((item) => item.id === planId);
        if (
          !plan?.task.runs.some(
            (r) =>
              r.kind === "work" &&
              r.name === run.name &&
              r.pipeline === run.pipelineId &&
              matchesBrief(plan, r.brief, run.brief),
          )
        )
          throw unavailable();
      }
    }
    for (const { run, planId } of work) {
      if (run.askingAgentId !== caller.agentId) throw unavailable();
      for (const turn of run.turns) if (turn.role === "worker") authors.add(turn.agentId);
      const { workspaceId, tests } = run;
      manifests.push({
        runId: run.id,
        workspaceId,
        pipelineId: run.pipelineId,
        ...(run.name && { name: run.name }),
        ...(planId && { planId }),
        tests,
      });
      if (run.bugFix && (!supportsReview(stages, true) || !tests.some((test) => test.regression)))
        throw unavailable();
      for (const test of tests) {
        if (!test.regression) continue;
        const path = test.proof;
        if (!path) throw unavailable();
        const revision = version(workspaceId, path);
        const { bytes } = await artifacts.readEvidence(workspaceId, path);
        if (!bytes.toString().trim()) throw unavailable();
        proofs.push({ workspaceId, path, revision, hash: hash(bytes) });
      }
    }
    const sessions = await Promise.all([...authors].map(session));
    return { manifests, proofs, sessions };
  };

  const session = async (agentId: string) => {
    const file = agents
      .sessionRoles(agents.get(agentId).workspaceId)
      .find((s) => s.agentId === agentId)?.sessionFile;
    const models = await agents.modelsUsed(agentId);
    if (!file || !models.length) throw unavailable();
    return { agentId, session: hash(file), models };
  };

  const prepare = async (
    caller: BridgeCaller,
    request: StartRunRequest,
    stages: PipelineStage[],
  ): Promise<PrReview | undefined> => {
    const context = reader?.context(caller);
    if (!reader || !context) return;
    const { grant, integration } = context;
    const { snapshot } = grant;
    const plans = questions.taskPlans(caller);
    if (
      !plans.length ||
      plans.some(
        ({ task, decision, cardId }) =>
          task.approvalId !== snapshot.approvalId ||
          task.runId !== grant.runId ||
          cardId !== snapshot.card.id ||
          ("plannerId" in decision && decision.plannerId !== snapshot.plannerId),
      )
    )
      throw unavailable();
    const { workspaceId } = caller;
    const prior = history(workspaceId).findLast(
      ({ run, review }) => run.state === "passed" && review?.task?.digest,
    )?.review;
    const baseAncestor = prior?.task?.remote.baseOid ?? snapshot.destination.initialOid;
    const remote = await reader.resolve(grant, baseAncestor);
    const only = !!request.taskReview;
    const kind = only ? (remote.kind === "update" ? "update" : "review") : "work";
    if (
      remote.baseAncestor !== baseAncestor ||
      (!only &&
        (integration ||
          remote.kind !== "open" ||
          plans.some(({ task }) =>
            task.runs.some((run) => run.kind === "review" && run.pipeline !== request.pipeline),
          ))) ||
      (integration &&
        integration.run.state !== (remote.kind === "open" ? "running" : "finished")) ||
      (prior?.task?.remote.kind === "update" &&
        (remote.kind !== "update" || remote.number !== prior.task.remote.number)) ||
      !taskPlanId(plans, kind, request)
    )
      throw unavailable();
    const workspace = workspaces.get(workspaceId);
    const project = await projects.get(snapshot.projectId);
    const head = await projects.vcsFor(project).changes?.head(workspace);
    if (!head) throw unavailable();
    const task: TaskReview = {
      ...context,
      plans,
      remote,
      initialHead: prior?.headId ?? snapshot.destination.initialOid,
      reviewers: {},
      versions: {},
    };
    await verify(caller, task, head);
    task.initialHead = head;
    if (only) await sources(caller, task, stages);
    current(caller, task);
    return {
      task,
      agentId: caller.agentId,
      line: grant.line,
      base: remote.base,
      only,
      stages: [],
      ...(only && { headId: head }),
    };
  };

  return {
    register(value: TaskPrReader) {
      if (reader) throw new Error("Task PR reader already registered");
      reader = value;
    },
    async prepare(caller: BridgeCaller, request: StartRunRequest, stages: PipelineStage[]) {
      try {
        return await prepare(caller, request, stages);
      } catch {
        if (request.taskReview) throw unavailable();
        return undefined;
      }
    },
    current,
    verify,
    sources,
    pin(task: TaskReview, path: string, text: string) {
      task.versions[path] ??= { revision: version(task.grant.workspaceId, path), hash: hash(text) };
    },
    async reviewerTests(task: TaskReview, id: string) {
      const tests: TestProof[] = [];
      const owner = { scope: "workspace" as const, id: task.grant.workspaceId };
      for (const manifest of task.material?.manifests ?? []) {
        for (const test of manifest.tests) {
          if (manifest.workspaceId === owner.id || !test.regression || !test.proof) {
            tests.push(test);
            continue;
          }
          const path = `pipelines/${id}/proof-${tests.length}.md`;
          if (!task.versions[path]) {
            const { bytes } = await artifacts.readEvidence(manifest.workspaceId, test.proof);
            await artifacts.write(owner, path, bytes.toString());
            task.versions[path] = { revision: version(owner.id, path), hash: hash(bytes) };
          }
          tests.push({ ...test, proof: path });
        }
      }
      return tests;
    },
    async certify(
      task: TaskReview,
      pipeline: PipelineRun,
      gates: TaskPrEvidence["gates"],
      mergeBase: string,
      comparison: string,
    ) {
      const { plans, grant, integration, remote, material } = task;
      if (
        !material ||
        pipeline.cuts ||
        pipeline.turns.some((t) => t.error || (t.kind !== "task" && t.kind !== "review"))
      )
        throw unavailable();
      const sessions = [...material.sessions];
      const headId = task.initialHead;
      for (const stage of pipeline.stages.slice(1)) {
        if (stage.gates) {
          const attempts = pipeline.gateRuns.findLast((g) => g.stage === stage.name)?.attempts;
          for (const [index, name] of stage.gates.entries()) {
            const last = attempts?.findLast((attempt) => attempt.gate === index);
            if (!gates[name] || last?.status !== "succeeded" || last.action !== name)
              throw unavailable();
          }
          continue;
        }
        const turn = pipeline.turns.find((t) => t.stage === stage.name);
        if (
          turn?.kind !== "review" ||
          turn.role !== stage.role ||
          turn.report?.verdict !== "approve"
        )
          throw unavailable();
        const actual = await session(turn.agentId);
        if (
          sessions.some((s) => s.session === actual.session || s.agentId === actual.agentId) ||
          !isDeepStrictEqual(actual.models, [task.reviewers[stage.name]])
        )
          throw unavailable();
        sessions.push(actual);
      }
      for (const [path, stamp] of Object.entries(task.versions)) {
        const { bytes } = await artifacts.readEvidence(pipeline.workspaceId, path);
        if (hash(bytes) !== stamp.hash) throw unavailable();
      }
      const result = {
        grant,
        ...(integration && { integration }),
        plans,
        remote,
        headId,
        mergeBase,
        comparison,
        ...material,
        sessions,
        gates,
        pipeline: { ...pipeline, state: "passed" as const, endedAt: undefined },
      };
      const digest = hash(JSON.stringify([result, task.versions]));
      if (task.digest && task.digest !== digest) throw unavailable();
      return { ...result, digest, pipeline };
    },
  };
}
