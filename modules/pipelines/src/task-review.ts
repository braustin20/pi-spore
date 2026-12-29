import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { ProjectQuestionsKey, type TaskPlan } from "@pi-spore/mod-attention/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type BridgeCaller, type ServerHost } from "@pi-spore/module-api";
import type {
  PipelineRun,
  PipelineStage,
  PipelineTurn,
  ReviewAcceptance,
  TestProof,
} from "@pi-spore/shared";
import { isNativeRuntime, isolatedBinding } from "@pi-spore/shared";
import type {
  StartRunRequest,
  TaskBaseAdvance,
  TaskPrContext,
  TaskPrEvidence,
  TaskPrReader,
  TaskPrRemote,
} from "./contract.js";
import { evaluateReview, type GateSnapshot, type PrReview, supportsReview } from "./pr-review.js";

const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const unavailable = () =>
  new ApiError(
    409,
    "task_review_unavailable",
    "Missing or changed task approval, ownership, revision or review evidence",
  );

export class TaskVerificationError extends Error {}
const lookup =
  "Could not verify the task PR remote or publication state. Check the destination before continuing.";
const changed =
  "Task PR destination, publication state or revision changed. Automatic review stopped.";

function matchesBrief(plan: TaskPlan, path: string, brief: string) {
  const index = plan.artifacts.findIndex(
    (file) => file.scope === "workspace" && file.path === path,
  );
  return index >= 0 && plan.hashes[index] === hash(brief);
}

function taskPlanId(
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
  advancedTo?: string;
  replacementFor?: TaskBaseAdvance;
  material?: Material;
  contributors?: string[];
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
      (!task.grant.directStart && !isDeepStrictEqual(questions.taskPlans(caller), task.plans))
    )
      throw unavailable();
  };

  const verify = async (
    caller: BridgeCaller,
    task: TaskReview,
    head: string,
    allowAdvance = false,
  ) => {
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
      !reader ||
      !vcs.changes?.comparison ||
      remote.repository !== destination.repository ||
      remote.pushDestination !== destination.pushDestination ||
      remote.line !== grant.line ||
      remote.base !== destination.base ||
      !oid.test(remote.baseOid) ||
      (remote.kind === "update" &&
        (!oid.test(remote.postedHead) || !Number.isSafeInteger(remote.number) || remote.number < 1))
    )
      throw unavailable();
    const actual = await reader.resolve(grant, remote.baseAncestor).catch((error) => {
      throw new TaskVerificationError(
        error instanceof ApiError && ["publication_busy", "publication_rewind"].includes(error.code)
          ? changed
          : lookup,
      );
    });
    const moved = actual.baseOid !== remote.baseOid;
    if (
      !isDeepStrictEqual(actual, { ...remote, baseOid: actual.baseOid }) ||
      !oid.test(actual.baseOid)
    )
      throw new TaskVerificationError(changed);
    if ((task.advancedTo && actual.baseOid !== task.advancedTo) || (moved && task.replacementFor))
      throw new TaskVerificationError("The task PR base changed again. Automatic review stopped.");
    if (moved && (!allowAdvance || remote.kind !== "open"))
      throw new TaskVerificationError(changed);
    await vcs.verifyConflict(project, workspace, head).catch(() => {
      throw new TaskVerificationError(
        "The task PR checkout is dirty or its branch or head changed.",
      );
    });
    const ancestors = new Set([task.initialHead, destination.initialOid]);
    for (const lane of integration?.lanes ?? []) {
      const liveLane = integration?.run.lanes.find((item) => item.id === lane.id);
      if (liveLane?.state === "declined") continue;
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
    if (moved) {
      const result = await reader.checkAdvance(workspaceId, remote.baseOid, actual.baseOid, head);
      if (result === "conflict")
        throw new TaskVerificationError(
          "The new base conflicts with the task head. Resolve manually and review again.",
        );
      if (result === "changed") throw new TaskVerificationError(changed);
      if (result !== "clean") throw new TaskVerificationError(lookup);
      await vcs.verifyConflict(project, workspace, head);
    }
    if (
      (await vcs.changes.head(workspace)) !== head ||
      (moved &&
        (vcs.evidence?.identity(workspace.path) !== ownership.identity ||
          !isDeepStrictEqual(ownership, workspaces.conflictOwnership(workspaceId))))
    )
      throw new TaskVerificationError(changed);
    for (const proof of task.material?.proofs ?? []) {
      if (version(proof.workspaceId, proof.path) !== proof.revision) throw unavailable();
    }
    for (const [path, stamp] of Object.entries(task.versions)) {
      if (version(workspaceId, path) !== stamp.revision) throw unavailable();
    }
    current(caller, task);
    return moved ? actual.baseOid : undefined;
  };

  const version = (id: string, path: string) => {
    const revision = artifacts.revision({ scope: "workspace", id }, path);
    if (!revision) throw unavailable();
    return revision;
  };

  /** Returns the agent's session/models, or undefined for a crashed worker that never produced assistant or tool activity. */
  const session = async (
    agentId: string,
    required: boolean,
    attempt?: { run: PipelineRun; turn: PipelineTurn },
  ) => {
    const agent = agents.get(agentId);
    const models = await agents.modelsUsed(agentId);
    if (!models.length && !required) {
      const { lastText, toolCalls } = await agents.handoff(agentId);
      if (!lastText && !toolCalls.length) return undefined;
    }
    const stage = attempt?.run.stages[attempt.turn.stageIndex];
    if (isNativeRuntime(agent.runtime) || stage?.runtime) {
      if (
        !attempt ||
        !stage?.runtime ||
        agent.runtime !== stage.runtime ||
        agent.workspaceId !== attempt.run.workspaceId ||
        agent.role !== stage.role ||
        attempt.turn.role !== stage.role ||
        attempt.turn.agentId !== agentId
      )
        throw unavailable();
      const actual = agents.nativeSession(agentId, isolatedBinding(attempt.turn.id, stage));
      if (
        !actual ||
        stage.effort !== actual.effort ||
        stage.model !== actual.model ||
        (required && attempt.turn.model !== actual.model) ||
        !isDeepStrictEqual(models, [actual.model])
      )
        throw unavailable();
      return { agentId, session: actual.session, models, effort: actual.effort };
    }
    const file = agents
      .sessionRoles(agent.workspaceId)
      .find((s) => s.agentId === agentId)?.sessionFile;
    if (!file || !models.length) throw unavailable();
    return { agentId, session: hash(file), models };
  };

  const sources = async (
    caller: BridgeCaller,
    task: TaskReview,
    stages: PipelineStage[],
    finalId?: string,
  ) => {
    const { grant, integration, plans } = task;
    const direct = grant.directStart === true;
    const authors = new Map<string, boolean>([[caller.agentId, true]]);
    const attempts = new Map<string, { run: PipelineRun; turn: PipelineTurn }>();
    const manifests: Material["manifests"] = [];
    const proofs: Material["proofs"] = [];
    const passes = history(caller.workspaceId);
    const byId = new Map(passes.map((entry) => [entry.run.id, entry]));
    // Revalidate the original contributor set, not later work on the same clean head.
    const selected =
      direct && !integration
        ? (task.contributors ?? task.material?.manifests.map(({ runId }) => runId))
        : undefined;
    if (selected?.some((id) => !byId.has(id))) throw unavailable();
    const work = passes.filter(
      ({ run }) =>
        run.id === finalId || (selected ? selected.includes(run.id) : !!run.workerAgentId),
    );
    const named = plans.flatMap(({ task }) => task.runs);
    if (integration) {
      const lanes = integration.run.lanes;
      const gates = stages.flatMap((stage) => stage.gates ?? []);
      if (
        !lanes.length ||
        new Set(lanes.map((lane) => lane.name)).size !== lanes.length ||
        integration.run.questions.some((q) => q.state === "open") ||
        integration.run.gates.some((gate) => !gates.includes(gate)) ||
        work.some(({ run }) => run.workerAgentId)
      )
        throw unavailable();
      const merged = lanes.filter((lane) => lane.state === "merged");
      if (
        !merged.length ||
        (direct
          ? lanes.some((lane) => lane.state !== "merged" && lane.state !== "declined")
          : lanes.length !== merged.length ||
            lanes.length !== named.filter((r) => r.kind === "lane").length)
      )
        throw unavailable();
      for (const lane of merged) {
        const ref = integration.lanes.find((item) => item.id === lane.id);
        if (!ref?.mergeId || !lane.workspaceId || !lane.pipelineRunId) throw unavailable();
        const runs = history(lane.workspaceId);
        const latest = runs.at(-1)?.run;
        if (
          latest?.id !== lane.pipelineRunId ||
          (latest.state !== "passed" &&
            !(
              (latest.state === "failed" || latest.state === "changes_requested") &&
              latest.decision
            ))
        )
          throw unavailable();
        if (!direct) {
          const plan = plans.find((item) => item.id === ref.planId);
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
            !runs[0] ||
            (launch.brief !== lane.brief && !runs.slice(1).some(({ run }) => !run.cuts)) ||
            !matchesBrief(plan, launch.brief, runs[0].run.brief) ||
            runs[0].run.pipelineId !== lane.pipeline
          )
            throw unavailable();
        }
        work.push(...runs);
      }
    } else if (!direct) {
      const scheduled = new Map<string, (typeof named)[number]>();
      for (const item of named) {
        if (item.kind !== "work") continue;
        const prior = scheduled.get(item.name);
        if (prior && !isDeepStrictEqual(prior, item)) throw unavailable();
        scheduled.set(item.name, item);
      }
      const started = new Set<string>();
      for (const { run, planId } of work) {
        if (!run.workerAgentId || run.cuts) continue;
        const plan = plans.find((item) => item.id === planId);
        const launch = run.name && scheduled.get(run.name);
        if (
          !launch ||
          !plan?.task.runs.some((item) => isDeepStrictEqual(item, launch)) ||
          launch.pipeline !== run.pipelineId ||
          !matchesBrief(plan, launch.brief, run.brief)
        )
          throw unavailable();
        if (run.previousRunId) {
          const prior = byId.get(run.previousRunId);
          if (
            !prior ||
            prior.run.id !== run.previousRunId ||
            prior.run.endedAt === undefined ||
            !prior.run.workerAgentId ||
            prior.run.cuts ||
            !run.rootId ||
            prior.run.rootId !== run.rootId ||
            prior.planId !== planId ||
            prior.run.name !== run.name
          )
            throw unavailable();
        } else {
          if ((run.rootId && run.rootId !== run.id) || started.has(launch.name))
            throw unavailable();
          started.add(launch.name);
        }
      }
      if (!scheduled.size || started.size !== scheduled.size) throw unavailable();
    }
    const seenProofs = new Set<string>();
    for (const { run, planId } of work) {
      if (run.askingAgentId !== caller.agentId) throw unavailable();
      if (
        run.stages.some((stage) => stage.access) &&
        (!direct || JSON.stringify(run.stages) !== JSON.stringify(stages))
      )
        throw unavailable();
      for (const turn of run.turns) {
        if (turn.role !== "worker") continue;
        attempts.set(turn.agentId, { run, turn });
        const reported = Boolean(turn.report);
        authors.set(turn.agentId, (authors.get(turn.agentId) ?? false) || reported);
      }
      const { workspaceId, tests } = run;
      manifests.push({
        runId: run.id,
        workspaceId,
        pipelineId: run.pipelineId,
        ...(run.name && { name: run.name }),
        ...(planId && { planId }),
        tests,
      });
      if (
        run.bugFix &&
        (!supportsReview(stages, true) ||
          !(run.id === finalId && !run.workerAgentId
            ? work.some((entry) => entry.run.tests.some((test) => test.regression))
            : tests.some((test) => test.regression)))
      )
        throw unavailable();
      for (const test of tests) {
        if (!test.regression) continue;
        const path = test.proof;
        if (!path) throw unavailable();
        const key = `${workspaceId}\0${path}`;
        if (seenProofs.has(key)) continue;
        seenProofs.add(key);
        const revision = version(workspaceId, path);
        const { bytes } = await artifacts.readEvidence(workspaceId, path);
        if (!bytes.toString().trim()) throw unavailable();
        proofs.push({ workspaceId, path, revision, hash: hash(bytes) });
      }
    }
    const resolved = await Promise.all(
      [...authors.entries()].map(([agentId, required]) =>
        session(agentId, required, attempts.get(agentId)),
      ),
    );
    const sessions = resolved.filter(
      (entry): entry is NonNullable<typeof entry> => entry !== undefined,
    );
    return { manifests, proofs, sessions };
  };

  const matchesGrant = (plans: TaskPlan[], grant: TaskPrContext["grant"]) =>
    plans.length > 0 &&
    plans.every(
      ({ task, decision, cardId }) =>
        task.approvalId === grant.snapshot.approvalId &&
        task.runId === grant.runId &&
        cardId === grant.snapshot.card.id &&
        (!("plannerId" in decision) || decision.plannerId === grant.snapshot.plannerId),
    );

  const prepare = async (
    caller: BridgeCaller,
    request: StartRunRequest,
    stages: PipelineStage[],
  ): Promise<PrReview | undefined> => {
    const context = reader?.context(caller);
    if (!reader || !context) return;
    const { grant, integration } = context;
    const { snapshot } = grant;
    const direct = grant.directStart === true;
    const plans = direct ? [] : questions.taskPlans(caller);
    if (!direct && (!matchesGrant(plans, grant) || stages.some((stage) => stage.access)))
      throw unavailable();
    const { workspaceId } = caller;
    const prior = history(workspaceId).findLast(
      ({ run, review }) =>
        (run.state === "passed" ||
          ((run.state === "failed" || run.state === "changes_requested") && run.decision)) &&
        review?.task?.digest,
    )?.review;
    const baseAncestor = prior?.task?.remote.baseOid ?? snapshot.destination.initialOid;
    const remote = await reader.resolve(grant, baseAncestor);
    const only = !!request.taskReview;
    const kind = only ? (remote.kind === "update" ? "update" : "review") : "work";
    if (
      remote.baseAncestor !== baseAncestor ||
      (!only && (integration || remote.kind !== "open")) ||
      (integration &&
        integration.run.state !== (remote.kind === "open" ? "running" : "finished")) ||
      (prior?.task?.remote.kind === "update" &&
        (remote.kind !== "update" || remote.number !== prior.task.remote.number))
    )
      throw unavailable();
    if (!direct) {
      if (
        (!only &&
          plans.some(({ task }) =>
            task.runs.some((run) => run.kind === "review" && run.pipeline !== request.pipeline),
          )) ||
        !taskPlanId(plans, kind, request)
      )
        throw unavailable();
    }
    const workspace = workspaces.get(workspaceId);
    const project = await projects.get(snapshot.projectId);
    const head = await projects.vcsFor(project).changes?.head(workspace);
    if (!head) throw unavailable();
    const task: TaskReview = {
      ...context,
      plans,
      remote,
      initialHead: prior?.headId ?? snapshot.destination.initialOid,
      ...(direct &&
        !integration &&
        request.contributingRunIds?.length && { contributors: request.contributingRunIds }),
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
    checkIsolatedGrant(caller: BridgeCaller, task?: TaskReview) {
      if (task) {
        if (!task.grant.directStart) throw unavailable();
        current(caller, task);
      } else if (reader?.context(caller)) throw unavailable();
    },
    register(value: TaskPrReader) {
      if (reader) throw new Error("Task PR reader already registered");
      reader = value;
    },
    async prepare(caller: BridgeCaller, request: StartRunRequest, stages: PipelineStage[]) {
      try {
        return await prepare(caller, request, stages);
      } catch {
        if (request.taskReview || stages.some((stage) => stage.access)) throw unavailable();
        return undefined;
      }
    },
    current,
    verify,
    workPlan(caller: BridgeCaller, request: StartRunRequest) {
      const plans = questions.taskPlans(caller);
      const planId = taskPlanId(plans, "work", request);
      if (!planId) return;
      const grant = reader?.context(caller)?.grant;
      if (grant?.directStart) return;
      return {
        planId,
        planGrant: grant && matchesGrant(plans, grant) ? hash(JSON.stringify(grant)) : undefined,
      };
    },
    advanced: (advance: TaskBaseAdvance) => reader?.advanced(advance),
    recovering: (workspaceId: string) => reader?.recovering(workspaceId),
    replacementRequest(task: TaskReview, run: PipelineRun): StartRunRequest {
      const legacy = task.plans.flatMap((plan) =>
        plan.task.runs.filter(
          (item) =>
            item.kind === "review" &&
            item.pipeline === run.pipelineId &&
            (!run.name || run.workerAgentId || item.name === run.name) &&
            matchesBrief(plan, item.brief, run.brief),
        ),
      );
      const [approved] = legacy;
      if (
        !task.grant.directStart &&
        (!approved || legacy.some((item) => !isDeepStrictEqual(item, approved)))
      )
        throw unavailable();
      const name = approved?.name ?? run.name;
      return {
        askingAgentId: run.askingAgentId,
        pipeline: run.pipelineId,
        brief: run.brief,
        ...(name && { name }),
        ...(approved && { briefPath: approved.brief }),
        bugFix: !!run.bugFix,
        taskReview: { tests: run.tests },
      };
    },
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
      snapshot: GateSnapshot,
      review: PrReview,
      mergeBase: string,
      comparison: string,
      acceptance?: { caller: BridgeCaller; input?: ReviewAcceptance },
    ): Promise<{ evidence: TaskPrEvidence; changedDecision: boolean }> {
      const { plans, grant, integration, remote, material } = task;
      if (
        !material ||
        pipeline.cuts ||
        pipeline.turns.some((t) => !t.error && t.kind !== "task" && t.kind !== "review")
      )
        throw unavailable();
      const headId = task.initialHead;
      const evaluated = evaluateReview(pipeline, snapshot, {
        headId,
        base: remote.base,
        mergeBase,
        review,
        ...(acceptance && {
          actor: {
            agentId: acceptance.caller.agentId,
            role: integration ? "coordinator" : "orchestrator",
            at: host.now(),
          },
          acceptance: acceptance.input,
        }),
      });
      const sessions = [...material.sessions];
      for (const stage of pipeline.stages.slice(1)) {
        if (stage.gates) continue;
        const turn = pipeline.turns.findLast(
          (t) => t.stage === stage.name && t.kind === "review" && !t.error,
        );
        if (!turn || turn.role !== stage.role) throw unavailable();
        const actual = await session(turn.agentId, true, { run: pipeline, turn });
        if (
          !actual ||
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
      const { decision, implementerResponses } = evaluated.evidence;
      const recordedPipeline: PipelineRun = decision ? { ...pipeline, decision } : pipeline;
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
        gates: snapshot.actions,
        ...(implementerResponses && { implementerResponses }),
        ...(decision && { decision }),
        pipeline: { ...pipeline, endedAt: undefined, decision: undefined },
      };
      const digest = hash(JSON.stringify([result, task.versions]));
      if (!evaluated.changedDecision && task.digest && task.digest !== digest) throw unavailable();
      return {
        evidence: { ...result, digest, pipeline: recordedPipeline },
        changedDecision: evaluated.changedDecision,
      };
    },
  };
}
