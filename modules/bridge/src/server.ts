import { createHash } from "node:crypto";
import { ActionsKey } from "@pi-spore/mod-actions/server";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { type ArtifactOwner, ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import {
  type PlanConfirmation,
  ProjectPeersKey,
  ProjectQuestionsKey,
  QuestionsKey,
} from "@pi-spore/mod-attention/server";
import { CardsKey, DelegationsKey, TaskPrGrantsKey } from "@pi-spore/mod-kanban/server";
import { LatestPipelineKey, PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { RunsKey } from "@pi-spore/mod-runs/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type BridgeCaller, bridgeCaller, type ServerModule } from "@pi-spore/module-api";
import {
  type ActionRun,
  AnswerLaneRequest,
  AnswerProjectQuestionRequest,
  AnswerStageRequest,
  AskCoordinatorRequest,
  AskProjectAgentRequest,
  AskStageRequest,
  AssignedReply,
  BridgeAddCardRequest,
  type BridgeArtifactFile,
  type BridgeArtifactList,
  type BridgeCardList,
  type BridgeRunLog,
  BridgeStartCardRequest,
  BridgeStartPipelineRequest,
  BridgeUpdateCardRequest,
  BridgeWriteArtifactRequest,
  CARD_COLUMNS,
  type Card,
  type CardColumn,
  ChatTasks,
  DecideTaskPrRequest,
  DeclineLaneRequest,
  defaultPipelineForBrief,
  FileQuestionRequest,
  MergeLaneRequest,
  OpenRunPrRequest,
  OpenWorkspacePrRequest,
  PeerMessage,
  ProjectPeerQuery,
  PushLineRequest,
  parse,
  parseJsonBody,
  ReadTaskPr,
  RecheckGateRequest,
  ReviseLaneRequest,
  type RoutinePlan,
  StageReport,
  StartBridgeRunRequest,
  StartLaneRequest,
  slugify,
  type TaskPrScope,
  type Workspace,
  WorkspaceInquiry,
} from "@pi-spore/shared";
import Type from "typebox";

import { type Bridge, BridgeKey, type CachedPrReader, type TaskPrTools } from "./contract.js";
import { registerDelegatedNotices } from "./delegated-notices.js";
import { openWorkbench } from "./mcp.js";
import { registerMemory } from "./memory.js";
import { digest } from "./memory-consent.js";
import { projectStatus } from "./project-status.js";
import { registerWorkspaceEvidence } from "./workspace-evidence.js";

export * from "./contract.js";

/** Longest a request may wait for a run to change, so clients do not time out. Same as the actions routes. */
const MAX_WAIT_MS = 30_000;
/** The log tail an agent gets: enough for the errors, small enough for a model's context. */
const LOG_TAIL = 16 * 1024;

const ENDED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

/** The last `LOG_TAIL` characters, starting at a line. */
export function tail(text: string): { text: string; truncated: boolean } {
  if (text.length <= LOG_TAIL) return { text, truncated: false };
  const cut = text.slice(-LOG_TAIL);
  const newline = cut.indexOf("\n");
  return { text: newline === -1 ? cut : cut.slice(newline + 1), truncated: true };
}

/**
 * The server side of spore-bridge (architecture 2): routes under `/api/bridge/` that agents call with their own
 * token. Every route acts for the calling agent and its workspace only. Mutating calls carry the tool call id as
 * their Idempotency-Key, which the server scopes to the agent.
 */
export const bridgeModule: ServerModule = {
  id: "bridge",
  requires: [
    "workspaces",
    "agents",
    "memory",
    "attention",
    "actions",
    "kanban",
    "artifacts",
    "pipelines",
    "runs",
    "projects",
  ],
  core: false,
  setup(host) {
    const workspaces = host.use(WorkspacesKey);
    const questions = host.use(QuestionsKey);
    const projectQuestions = host.use(ProjectQuestionsKey);
    const agents = host.use(AgentsKey);
    const actions = host.use(ActionsKey);
    const cards = host.use(CardsKey);
    const artifacts = host.use(ArtifactsKey);
    const pipelines = host.use(PipelinesKey);
    const runs = host.use(RunsKey);
    const projects = host.use(ProjectsKey);
    const latestPipeline = host.use(LatestPipelineKey);
    let cachedPr: CachedPrReader | undefined;
    const readProjectStatus = (projectId: string) =>
      projectStatus(projectId, {
        projects,
        workspaces,
        questions,
        cards,
        latestPipeline,
        cachedPr,
      });
    workspaces.setProjectStatusReader(readProjectStatus);
    host.store.migrate("bridge", [
      `CREATE TABLE bridge_memory_grants (
        chat_id TEXT PRIMARY KEY,
        request_id TEXT UNIQUE NOT NULL,
        binding TEXT
      )`,
      `CREATE TABLE bridge_memory_calls (
        tool_hash TEXT PRIMARY KEY,
        change_hash TEXT NOT NULL,
        approval_id TEXT
      )`,
      "CREATE INDEX bridge_memory_changes ON bridge_memory_calls (change_hash)",
      `CREATE TABLE bridge_delegation_stops (
        workspace_id TEXT PRIMARY KEY,
        blocked_run TEXT,
        failed_agent TEXT
      )`,
      `CREATE TABLE bridge_run_exclusions (
        run_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        PRIMARY KEY (run_id, card_id)
      )`,
      `ALTER TABLE bridge_delegation_stops ADD COLUMN original_chat TEXT;
       ALTER TABLE bridge_delegation_stops ADD COLUMN original_card TEXT;`,
    ]);
    registerMemory(host, readProjectStatus);
    const suppressReport = registerDelegatedNotices(host);
    let requestWorkspacePr: Parameters<Bridge["setPrRequester"]>[0] | undefined;
    let readDecline: Parameters<Bridge["setPrDeclineReader"]>[0] | undefined;
    const declinedPr: Bridge["declinedPr"] = async (caller) => {
      if (!readDecline || caller.readOnly) return;
      const decline = readDecline(caller.workspaceId);
      if (decline?.agentId !== caller.agentId) return;
      requireWorker(caller, "orchestrator");
      return decline;
    };
    let taskPr: TaskPrTools | undefined;
    host.provide(BridgeKey, {
      setTaskPrTools(tools) {
        if (taskPr) throw new Error("Task PR tools already registered");
        taskPr = tools;
      },
      currentProofs: (proofs) =>
        proofs.every(
          ({ workspaceId, path, revision }) =>
            artifacts.revision({ scope: "workspace", id: workspaceId }, path) === revision,
        ),
      async taskPrAttachments({ plans, grant, proofs }) {
        const text: Record<string, string> = {};
        const append = (bytes: Buffer, hash: string | undefined) => {
          if (
            !hash ||
            createHash("sha256").update(bytes).digest("hex") !== hash ||
            bytes.includes(0)
          )
            throw new Error("Task PR attachment changed or unreadable");
          text[hash] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        };
        for (const plan of plans) {
          for (const [i, file] of plan.artifacts.entries()) {
            const { bytes } =
              file.scope === "workspace"
                ? await artifacts.readEvidence(grant.workspaceId, file.path)
                : await artifacts.read(
                    { scope: "project", id: grant.snapshot.projectId },
                    file.path,
                  );
            append(bytes, plan.hashes[i]);
          }
        }
        for (const proof of proofs) {
          const { bytes } = await artifacts.readEvidence(proof.workspaceId, proof.path);
          append(bytes, proof.hash);
        }
        return text;
      },
      declinedPr,
      setCachedPrReader(read) {
        if (cachedPr) throw new Error("The bridge module already has a cached PR reader");
        cachedPr = read;
      },
      setPrDeclineReader(read) {
        if (readDecline) throw new Error("The bridge already has a PR decline reader");
        readDecline = read;
        pipelines.setPrDeclineReader((workspaceId, reviewing) => {
          const decline = read(workspaceId);
          if (reviewing && decline) requireWorker(decline, "orchestrator");
          return decline;
        });
      },
      setPrRequester(request) {
        if (requestWorkspacePr) throw new Error("The bridge module already has a PR requester");
        requestWorkspacePr = request;
      },
    });

    /** A run of the caller's workspace. Other workspaces' runs look like they do not exist. */
    const ownRun = (caller: BridgeCaller, id: string): ActionRun => {
      const run = actions.get(id);
      if (run.workspaceId !== caller.workspaceId)
        throw new ApiError(404, "run_not_found", `No action run ${id}`);
      return run;
    };

    /** A read-only chat changes nothing; the tools leave it out, and the routes refuse it as well. */
    const refuseReadOnly = (caller: BridgeCaller, what: string) => {
      if (caller.readOnly)
        throw new ApiError(403, "read_only_chat", `A read-only chat cannot ${what}`);
    };

    const refusePlanner = (caller: BridgeCaller, what: string) => {
      if (workspaces.get(caller.workspaceId).planner)
        throw new ApiError(
          403,
          "planner_workspace",
          `A Project Agent chat cannot ${what} in the planner workspace`,
        );
    };

    /** A run's coordinator lists and adds cards; the user changes and starts them. */
    const refuseCoordinator = (caller: BridgeCaller) => {
      if (runs.runOf(caller.workspaceId))
        throw new ApiError(
          403,
          "run_coordinator",
          "A run's coordinator only lists and adds cards; the user changes and starts them",
        );
    };

    const suppressCoordinatorReport = (caller: BridgeCaller) => {
      const run = runs.runOf(caller.workspaceId);
      if (run?.coordinatorAgentId === caller.agentId) {
        caller.requireCurrent?.();
        suppressReport(caller.agentId);
      }
    };

    /** A brief is an artifact of the caller's workspace. A missing one is a 404 that names it. */
    const readBrief = async (caller: BridgeCaller, path: string): Promise<string> => {
      try {
        const { bytes } = await artifacts.read(
          { scope: "workspace", id: caller.workspaceId },
          path,
        );
        return bytes.toString("utf8");
      } catch (error) {
        if (error instanceof ApiError && error.code === "file_not_found") {
          throw new ApiError(404, "brief_not_found", `No brief artifact ${path} in the workspace`);
        }
        throw error;
      }
    };

    const projectOf = (caller: BridgeCaller) => workspaces.get(caller.workspaceId).projectId;

    /** A card of the caller's project. Other cards look like they do not exist. */
    const ownCard = (caller: BridgeCaller, id: string): Card => {
      const card = cards.get(id);
      if (card.projectId !== projectOf(caller))
        throw new ApiError(404, "card_not_found", `No card ${id}`);
      return card;
    };

    const blockers = (caller: BridgeCaller, ids: readonly string[] | undefined) =>
      ids?.map((id) => ({ kind: "card" as const, id: ownCard(caller, id).id }));

    const author = (caller: BridgeCaller) => ({
      agentId: caller.agentId,
      workspaceId: caller.workspaceId,
    });

    host.routes.get("/project-status", async (c) => {
      const caller = bridgeCaller(c);
      if (!workspaces.get(caller.workspaceId).planner)
        throw new ApiError(
          403,
          "not_a_planner",
          "Project status is available only to a planner chat",
        );
      return c.json({ status: await readProjectStatus(projectOf(caller)) });
    });

    host.routes.get("/cards", (c) => {
      const caller = bridgeCaller(c);
      const projectId = projectOf(caller);
      const label = c.req.query("label");
      const column = c.req.query("column");
      if (column !== undefined && !(CARD_COLUMNS as readonly string[]).includes(column))
        throw new ApiError(400, "bad_query", `"column" must be one of ${CARD_COLUMNS.join(", ")}`);
      const body: BridgeCardList = {
        cards: cards.list({
          projectId,
          ...(label ? { label } : {}),
          ...(column ? { column: column as CardColumn } : {}),
        }),
        // The planner workspace is not a place to work, so no chat is offered it as a start target.
        workspaces: workspaces
          .list({ projectId, state: "active" })
          .filter((workspace) => !workspace.planner)
          .map((workspace) => ({
            id: workspace.id,
            name: workspace.name,
            current: workspace.id === caller.workspaceId,
          })),
      };
      return c.json(body);
    });

    host.routes.post("/cards", async (c) => {
      const caller = bridgeCaller(c);
      const request = parseJsonBody(BridgeAddCardRequest, await c.req.text(), "card");
      refuseReadOnly(caller, "add cards");
      const { blockedBy: ids, ...fields } = request;
      const blockedBy = blockers(caller, ids);
      // A coordinator's card waits in the backlog, marked with its run, until the user moves it.
      const run = runs.runOf(caller.workspaceId);
      if (run) {
        const label = `from-run:${slugify(workspaces.get(run.workspaceId).name, 31)}`;
        fields.column = "backlog";
        if (!fields.labels?.includes(label)) fields.labels = [...(fields.labels ?? []), label];
      }
      const card = await cards.create(
        { ...fields, projectId: projectOf(caller), ...(blockedBy ? { blockedBy } : {}) },
        author(caller),
        () => {
          caller.requireCurrent?.();
          blockers(caller, ids);
        },
      );
      suppressCoordinatorReport(caller);
      return c.json({ card }, 201);
    });

    /** Reading a card changes nothing, so every role and a read-only token may. */
    host.routes.get("/cards/:id", (c) => {
      const caller = bridgeCaller(c);
      return c.json({ card: ownCard(caller, c.req.param("id")) });
    });

    host.routes.post("/cards/:id", async (c) => {
      const caller = bridgeCaller(c);
      const request = parseJsonBody(BridgeUpdateCardRequest, await c.req.text(), "card change");
      const card = ownCard(caller, c.req.param("id"));
      refuseReadOnly(caller, "change cards");
      refuseCoordinator(caller);
      const { blockedBy: ids, ...fields } = request;
      const blockedBy = blockers(caller, ids);
      const changed = await cards.update(
        card.id,
        { ...fields, ...(blockedBy ? { blockedBy } : {}) },
        author(caller),
        () => {
          caller.requireCurrent?.();
          ownCard(caller, card.id);
          blockers(caller, ids);
        },
      );
      return c.json({ card: changed });
    });

    host.routes.post("/cards/:id/start", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "start work");
      refuseCoordinator(caller);
      const request = parseJsonBody(BridgeStartCardRequest, await c.req.text(), "start request");
      const id = c.req.param("id");
      const proof = c.req.header("x-spore-evidence");
      const { description, companionIds, suggestion, target } = request;
      let scope: TaskPrScope | undefined;
      if (proof || description !== undefined || companionIds || suggestion) {
        requirePlanner(caller, proof);
        if (
          companionIds?.length &&
          (target.kind !== "run" || !description || companionIds.includes(id))
        )
          throw new ApiError(
            400,
            "bad_companions",
            "List other cards only for a new run and describe the complete combined work",
          );
        for (const companion of companionIds ?? []) ownCard(caller, companion);
        scope = { description: description ?? request.reason, companionIds: companionIds ?? [] };
      }
      caller.requireCurrent?.();
      const approval = cards.requestStart(caller, id, request, scope);
      return c.json({ approval }, 201);
    });

    /** The folder of a scope: always the caller's own workspace or its project, never one the request names. */
    const artifactOwner = (caller: BridgeCaller, scope: string): ArtifactOwner => {
      if (scope === "workspace") return { scope, id: caller.workspaceId };
      if (scope === "project") return { scope, id: projectOf(caller) };
      throw new ApiError(400, "bad_query", '"scope" must be workspace or project');
    };

    host.routes.get("/artifacts", async (c) => {
      const caller = bridgeCaller(c);
      const body: BridgeArtifactList = {
        workspace: await artifacts.list(artifactOwner(caller, "workspace")),
        project: await artifacts.list(artifactOwner(caller, "project")),
      };
      return c.json(body);
    });

    host.routes.get("/artifacts/file", async (c) => {
      const caller = bridgeCaller(c);
      const owner = artifactOwner(caller, c.req.query("scope") ?? "");
      const { info, bytes } = await artifacts.read(owner, c.req.query("path") ?? "");
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new ApiError(
          415,
          "not_text",
          `${info.path} is not a text file; the user can open it in the Artifacts tab`,
        );
      }
      const body: BridgeArtifactFile = { artifact: info, content };
      return c.json(body);
    });

    host.routes.post("/artifacts", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "write artifacts");
      const request = parseJsonBody(BridgeWriteArtifactRequest, await c.req.text(), "artifact");
      const artifact = await artifacts.write(
        artifactOwner(caller, request.scope),
        request.path,
        request.content,
        caller.agentId,
        caller.requireCurrent,
      );
      suppressCoordinatorReport(caller);
      return c.json({ artifact });
    });

    host.routes.post("/questions", async (c) => {
      const caller = bridgeCaller(c);
      const request = parseJsonBody(FileQuestionRequest, await c.req.text(), "question");
      if (runs.laneOf(caller.workspaceId)) {
        throw new ApiError(
          409,
          "ask_coordinator",
          "Agents in a run ask their coordinator: use ask_coordinator",
        );
      }
      // Every Read button on the question must open a real file, so a stale path is the agent's
      // mistake, not the user's. One listing per scope the request uses.
      const listed = new Map<string, Set<string>>();
      for (const artifact of request.artifacts ?? []) {
        let paths = listed.get(artifact.scope);
        if (paths === undefined) {
          const files = await artifacts.list(artifactOwner(caller, artifact.scope));
          paths = new Set(files.map((file) => file.path));
          listed.set(artifact.scope, paths);
        }
        if (!paths.has(artifact.path))
          throw new ApiError(
            400,
            "artifact_not_found",
            `No ${artifact.scope} artifact ${artifact.path}`,
          );
      }
      return c.json({ question: questions.file(caller, request) }, 201);
    });

    host.routes.post("/lanes", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "start lanes");
      refusePlanner(caller, "start lanes");
      const request = parseJsonBody(StartLaneRequest, await c.req.text(), "lane");
      const lane = await runs.startLane(caller, request);
      suppressCoordinatorReport(caller);
      return c.json({ lane }, 201);
    });

    host.routes.post("/pipelines", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "start pipeline runs");
      refusePlanner(caller, "start pipeline runs");
      const request = parseJsonBody(BridgeStartPipelineRequest, await c.req.text(), "pipeline run");
      const brief = await readBrief(caller, request.brief);
      if (request.taskReview) {
        requireChatOwner(caller, c.req.header("x-spore-evidence"));
        if (request.review) throw new ApiError(400, "bad_request", "Name one approved task review");
      }
      const decline = request.review && (await declinedPr(caller));
      if (request.review && !decline)
        throw new ApiError(
          403,
          "review_not_allowed",
          "Only the chat of a declined PR can request review",
        );
      caller.requireCurrent?.();
      const run = await pipelines.start(caller.workspaceId, {
        ...(caller.requireCurrent && { requireCurrent: caller.requireCurrent }),
        ...(request.previousRunId && { previousRunId: request.previousRunId }),
        ...(request.contributingRunIds && { contributingRunIds: request.contributingRunIds }),
        ...(request.freshWorker && { freshWorker: true }),
        ...(request.taskReview && { taskReview: request.taskReview }),
        ...(decline && request.review
          ? { review: { approvalId: decline.approvalId, tests: request.review.tests } }
          : {}),
        pipeline: request.pipeline ?? defaultPipelineForBrief(brief),
        briefPath: request.brief,
        brief,
        askingAgentId: caller.agentId,
        ...(request.name === undefined ? {} : { name: request.name }),
        ...(request.bugFix === undefined ? {} : { bugFix: request.bugFix }),
      });
      return c.json({ run }, 201);
    });

    host.routes.post("/pipelines/:id/stop", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "stop a revision");
      requireWorker(caller, "orchestrator");
      parseJsonBody(
        Type.Object({}, { additionalProperties: false }),
        await c.req.text(),
        "stop revision",
      );
      caller.requireCurrent?.();
      return c.json({ run: pipelines.stopRevision(c.req.param("id"), caller) });
    });

    host.routes.post("/pipelines/:id/deferred-gates", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "run deferred gates");
      refusePlanner(caller, "run deferred gates");
      parseJsonBody(
        Type.Object({}, { additionalProperties: false }),
        await c.req.text(),
        "deferred gates",
      );
      const run = await pipelines.runDeferredGates(c.req.param("id"), caller);
      suppressCoordinatorReport(caller);
      return c.json({ run });
    });

    host.routes.post("/pipelines/:id/recheck", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "recheck tests");
      refusePlanner(caller, "recheck tests");
      const { failureId } = parseJsonBody(RecheckGateRequest, await c.req.text(), "gate recheck");
      const run = await pipelines.recheck(c.req.param("id"), failureId, caller);
      suppressCoordinatorReport(caller);
      return c.json({ run });
    });

    host.routes.post("/lanes/revise", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "revise lanes");
      refusePlanner(caller, "revise lanes");
      const request = parseJsonBody(ReviseLaneRequest, await c.req.text(), "lane revision");
      const lane = await runs.reviseLane(caller, request);
      suppressCoordinatorReport(caller);
      return c.json({ lane });
    });

    host.routes.post("/lanes/merge", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "merge lanes");
      refusePlanner(caller, "merge lanes");
      const request = parseJsonBody(MergeLaneRequest, await c.req.text(), "lane merge");
      const lane = await runs.mergeLane(caller, request);
      suppressCoordinatorReport(caller);
      return c.json({ lane });
    });

    host.routes.post("/lanes/decline", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "decline lanes");
      refusePlanner(caller, "decline lanes");
      const request = parseJsonBody(DeclineLaneRequest, await c.req.text(), "lane decline");
      caller.requireCurrent?.();
      const lane = runs.declineLane(caller, request);
      suppressCoordinatorReport(caller);
      return c.json({ lane });
    });

    host.routes.post("/coordinator/pr", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "open the run's PR");
      refusePlanner(caller, "open the run's PR");
      const request = parseJsonBody(OpenRunPrRequest, await c.req.text(), "run PR request");
      const approval = await runs.requestPr(caller, request);
      suppressCoordinatorReport(caller);
      return c.json({ approval }, 201);
    });

    host.routes.post("/workspace/pr", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "open the workspace's PR");
      refusePlanner(caller, "open the workspace's PR");
      const request = parseJsonBody(
        OpenWorkspacePrRequest,
        await c.req.text(),
        "workspace PR request",
      );
      if (!requestWorkspacePr) {
        throw new ApiError(
          422,
          "not_supported",
          "No module opens pull requests: enable the github-pr module",
        );
      }
      return c.json({ approval: await requestWorkspacePr(caller, request) }, 201);
    });

    // It never forces, and `publish.push` throws 409 push_failed itself when the remote refuses.
    host.routes.post("/workspace/push", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "push the branch");
      refusePlanner(caller, "push the branch");
      refuseCoordinator(caller);
      parseJsonBody(PushLineRequest, await c.req.text(), "push request");
      const workspace = workspaces.get(caller.workspaceId);
      const provider = projects.vcsFor(await projects.get(workspace.projectId));
      const line = workspace.line;
      if (!provider.publish || !line) {
        throw new ApiError(
          422,
          "not_supported",
          "Only a workspace on its own branch of a Git project can be pushed",
        );
      }
      const { remote } = await provider.publish.push({ path: workspace.path, line }, line);
      return c.json({ remote, line });
    });

    // Lane reviewers are read-only and may ask their coordinator, so this route does not refuse read-only callers.
    host.routes.post("/coordinator/questions", async (c) => {
      const caller = bridgeCaller(c);
      refusePlanner(caller, "ask a coordinator");
      const request = parseJsonBody(AskCoordinatorRequest, await c.req.text(), "question");
      caller.requireCurrent?.();
      return c.json({ question: runs.askCoordinator(caller, request) }, 201);
    });

    host.routes.post("/coordinator/answers", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "answer lanes");
      refusePlanner(caller, "answer lanes");
      const request = parseJsonBody(AnswerLaneRequest, await c.req.text(), "answer");
      caller.requireCurrent?.();
      const question = runs.answerLane(caller, request);
      suppressCoordinatorReport(caller);
      return c.json({ question });
    });

    // It only reads, so lane reviewers and side chats may call it.
    host.routes.get("/run-status/:id", (c) => {
      const caller = bridgeCaller(c);
      const status = runs.status(caller, c.req.param("id"));
      suppressCoordinatorReport(caller);
      return c.json({ status });
    });

    // Reviewers are read-only and report too, so this route does not refuse read-only callers.
    host.routes.post("/reports", async (c) => {
      const caller = bridgeCaller(c);
      const request = parseJsonBody(StageReport, await c.req.text(), "report");
      return c.json(
        await pipelines.report(caller, request, c.req.header("idempotency-key") !== undefined),
      );
    });

    const projectCall = (caller: BridgeCaller, key: string | undefined, body: string) => {
      if (!key?.trim() || key.length > 512)
        throw new ApiError(
          400,
          "receipt_missing",
          "Send the tool call id as Idempotency-Key (1–512 characters)",
        );
      return { key: digest([caller.agentId, key]), hash: digest(body) };
    };
    const activeWorker = (caller: BridgeCaller, role: "orchestrator" | "planner") => {
      caller.requireCurrent?.();
      const agent = agents.get(caller.agentId);
      const workspace = workspaces.get(caller.workspaceId);
      if (
        agent.workspaceId !== workspace.id ||
        agent.kind !== "worker" ||
        agent.role !== role ||
        !agent.active ||
        agents.isClosed(agent.id) ||
        workspace.state !== "active" ||
        workspace.planner !== (role === "planner")
      )
        throw new ApiError(403, "wrong_chat", `This requires an active ${role} chat`);
      return workspace;
    };
    const requireWorker = (caller: BridgeCaller, role: "orchestrator" | "planner") => {
      const workspace = activeWorker(caller, role);
      if (
        role === "orchestrator" &&
        (caller.readOnly || runs.runOf(workspace.id) || runs.laneOf(workspace.id))
      )
        throw new ApiError(
          403,
          "wrong_chat",
          "This requires an active orchestrator chat outside a run",
        );
      return workspace;
    };
    const isParent = registerWorkspaceEvidence(host, requireWorker);
    agents.setWorkbench(openWorkbench(host));
    const peers = host.use(ProjectPeersKey);
    const requirePlanner = (caller: BridgeCaller, proof: string | undefined) => {
      requireWorker(caller, "planner");
      if (caller.readOnly || !isParent(caller, proof))
        throw new ApiError(403, "wrong_chat", "This requires the active Project Agent itself");
    };
    for (const action of ["read", "decide"]) {
      host.routes.post(`/task-pr/${action}`, async (c) => {
        const caller = bridgeCaller(c);
        const body = await c.req.text();
        requirePlanner(caller, c.req.header("x-spore-evidence"));
        if (!taskPr) throw new ApiError(409, "task_pr_unavailable", "No task PR handler");
        // A cached HTTP response would skip the parent credential and live proposal checks.
        if (c.req.header("idempotency-key") !== undefined)
          throw new ApiError(400, "unexpected_receipt", "Do not cache task PR responses");
        if (action === "read")
          return c.json(await taskPr.read(caller, parseJsonBody(ReadTaskPr, body, "task PR read")));
        const { callId, ...input } = parseJsonBody(DecideTaskPrRequest, body, "task PR decision");
        return c.json(await taskPr.decide(caller, input, projectCall(caller, callId, body)));
      });
    }
    host.routes.get("/project-peers", (c) => {
      const caller = bridgeCaller(c);
      requirePlanner(caller, c.req.header("x-spore-evidence"));
      parse(ProjectPeerQuery, c.req.query(), "peer discovery");
      return c.json(peers.list(caller));
    });
    host.routes.post("/project-peers", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      requirePlanner(caller, c.req.header("x-spore-evidence"));
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      return c.json(
        peers.send(caller, parseJsonBody(PeerMessage, body, "peer message"), call),
        201,
      );
    });
    projectQuestions.setWorkerCheck(requireWorker);
    const failCancelled = () =>
      projectQuestions.failCancelled((id) => runs.runOf(id)?.state === "cancelled");
    failCancelled();
    runs.onChange(failCancelled);
    host.routes.post("/workspace-inquiries", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      requireWorker(caller, "planner");
      if (!isParent(caller, c.req.header("x-spore-evidence")))
        throw new ApiError(403, "wrong_chat", "Workspace inquiries require the planner itself");
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(WorkspaceInquiry, body, "workspace inquiry");
      return c.json(await projectQuestions.inquire(caller, request, call), 201);
    });
    host.routes.post("/assigned-replies", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(AssignedReply, body, "inquiry reply");
      const parent = isParent(caller, c.req.header("x-spore-evidence"));
      const receipt = await projectQuestions.reply(caller, request, call, parent);
      caller.requireCurrent?.();
      suppressReport(caller.agentId);
      return c.json(receipt);
    });
    const requireChatOwner = (caller: BridgeCaller, proof: string | undefined) => {
      const workspace = activeWorker(caller, "orchestrator");
      const run = runs.runOf(workspace.id);
      if (
        caller.readOnly ||
        !isParent(caller, proof) ||
        runs.laneOf(workspace.id) ||
        (run &&
          (run.projectId !== workspace.projectId ||
            run.state === "cancelled" ||
            run.coordinatorAgentId !== caller.agentId))
      )
        throw new ApiError(
          403,
          "wrong_chat",
          "This requires the active orchestrator or current coordinator itself",
        );
      return workspace;
    };
    host.routes.get("/tasks", (c) => {
      const caller = bridgeCaller(c);
      requireChatOwner(caller, c.req.header("x-spore-evidence"));
      return c.json(agents.tasks.read(caller.agentId));
    });
    host.routes.post("/tasks", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      requireChatOwner(caller, c.req.header("x-spore-evidence"));
      agents.tasks.replace(caller.agentId, parseJsonBody(ChatTasks, body, "chat tasks"));
      return c.json({ updated: true });
    });
    const linkedCard = (workspace: Workspace, cardId?: string) => {
      const linked = cards
        .forWorkspace(workspace.id)
        .filter((card) => card.projectId === workspace.projectId);
      if (cardId && !linked.some((card) => card.id === cardId))
        throw new ApiError(404, "card_not_found", "That card is not linked to this workspace");
      if (!cardId && linked.length > 1)
        throw new ApiError(400, "card_required", "Select the relevant linked card with cardId");
      return cardId ?? linked[0]?.id;
    };
    const delegations = host.use(DelegationsKey);
    const grants = host.use(TaskPrGrantsKey);
    const revision = (caller: BridgeCaller, files: RoutinePlan["artifacts"]) => {
      const stamps = files.map(({ scope, path }) =>
        artifacts.revision(artifactOwner(caller, scope), path),
      );
      if (stamps.includes(undefined)) return;
      return digest([projectOf(caller), runs.runOf(caller.workspaceId)?.id, stamps]);
    };
    const hashes = (caller: BridgeCaller, files: RoutinePlan["artifacts"]) =>
      Promise.all(
        files.map(async ({ scope, path }) => {
          const { bytes } =
            scope === "workspace"
              ? await artifacts.readEvidence(caller.workspaceId, path)
              : await artifacts.read(artifactOwner(caller, scope), path);
          return createHash("sha256").update(bytes).digest("hex");
        }),
      );
    projectQuestions.setPlanChecks({
      hashes,
      current(caller, plan) {
        const { workspaceId } = caller;
        return (
          !runs.laneOf(workspaceId) &&
          runs.runOf(workspaceId)?.state !== "cancelled" &&
          (!plan.cardId ||
            cards
              .forWorkspace(workspaceId)
              .some((card) => card.id === plan.cardId && card.projectId === projectOf(caller))) &&
          revision(caller, plan.artifacts) === plan.revision
        );
      },
      eligible({ workspaceId }, cardId) {
        return (
          !!cardId &&
          delegations.cardIds(workspaceId).includes(cardId) &&
          !readDecline?.(workspaceId)
        );
      },
    });
    host.routes.post("/project-questions", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      const proof = c.req.header("x-spore-evidence");
      const workspace = requireChatOwner(caller, proof);
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(AskProjectAgentRequest, body, "project question");
      const replay = projectQuestions.replayAsk(call);
      if (replay) {
        suppressReport(caller.agentId);
        return c.json(replay, 201);
      }
      if ("plan" in request) {
        const { summary, action, artifacts: files, taskRuns } = request.plan;
        if (files[0]?.scope !== "workspace")
          throw new ApiError(400, "plan_required", "Attach the workspace plan first");
        const stamp = revision(caller, files);
        if (!stamp)
          throw new ApiError(
            400,
            "artifact_unavailable",
            "Expected regular, unprotected plan artifacts",
          );
        let scope = "";
        let task: PlanConfirmation["task"];
        if (taskRuns) {
          const grant = grants.status(workspace.id)?.grant;
          if (
            !grant ||
            grant.snapshot.card.id !== request.cardId ||
            !host.store.get(
              "SELECT 1 FROM bridge_delegation_stops WHERE workspace_id = ? AND original_chat = ? AND original_card = ?",
              workspace.id,
              caller.agentId,
              request.cardId,
            )
          )
            throw new ApiError(
              409,
              "task_missing",
              "Expected the original task and its primary card",
            );
          const { approvalId, description, card, companions } = grant.snapshot;
          const ids = [card, ...companions].map((item) => item.id);
          for (const run of taskRuns) {
            if (
              files[0].path === run.brief ||
              !files.some((file) => file.scope === "workspace" && file.path === run.brief) ||
              (run.kind === "lane" &&
                (!grant.runId || (run.cardId && !ids.includes(run.cardId)))) ||
              (run.kind === "work" && grant.runId)
            )
              throw new ApiError(
                400,
                "bad_task_plan",
                "Name only this task's work and attach every run brief",
              );
          }
          task = {
            approvalId,
            ...(grant.runId && { runId: grant.runId }),
            summary,
            action,
            runs: taskRuns,
          };
          scope = [
            "",
            `Task ${approvalId} (cards ${ids.join(", ")}): ${description}`,
            `${grant.runId ? "Run spec" : "Plan"}: ${files[0].path}`,
            ...taskRuns.map(
              (run) =>
                `- ${run.kind}: ${run.name} (${run.pipeline}), ${run.brief}${run.kind === "lane" ? `, card: ${run.cardId ?? "none"}` : ""}`,
            ),
            "Independent cumulative review and all gates. No PR permission.",
          ].join("\n\n");
        }
        const prompt = `**Is this the shared understanding?**\n\n${summary}${scope}\n\n**Yes: ${action}**`;
        if (prompt.length > 4000)
          throw new ApiError(
            400,
            "plan_too_long",
            "Shorten the plan confirmation to 4000 characters",
          );
        const plan = {
          ...(request.cardId && { cardId: request.cardId }),
          ...(task && { task }),
          prompt,
          artifacts: files,
          revision: stamp,
          hashes: await hashes(caller, files),
        };
        requireChatOwner(caller, proof);
        const receipt = projectQuestions.confirm(caller, plan, call, "homeOnly" in request);
        suppressReport(caller.agentId);
        return c.json(receipt, 201);
      }
      const cardId = linkedCard(workspace, request.cardId);
      const planner = await workspaces.planner(workspace.projectId, caller.requireCurrent);
      const agent = await agents.activeWorker(
        planner.id,
        caller.requireCurrent && { requireCurrent: caller.requireCurrent },
      );
      // Either chat or the linked work can change while the planner is being created.
      const origin = requireChatOwner(caller, proof);
      const target = requireWorker({ agentId: agent.id, workspaceId: planner.id }, "planner");
      if (target.projectId !== origin.projectId)
        throw new ApiError(403, "wrong_project", "The Project Agent must belong to this project");
      if (linkedCard(origin, request.cardId) !== cardId)
        throw new ApiError(
          409,
          "card_changed",
          "The linked work changed while opening the Project Agent",
        );
      if (cardId) request.cardId = cardId;
      const receipt = await projectQuestions.ask(caller, agent.id, request, call);
      caller.requireCurrent?.();
      suppressReport(caller.agentId);
      return c.json(receipt, 201);
    });
    host.routes.post("/project-answers", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      requirePlanner(caller, c.req.header("x-spore-evidence"));
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(AnswerProjectQuestionRequest, body, "project answer");
      return c.json(await projectQuestions.answer(caller, request, call));
    });

    // A stage agent asks its run's asking chat. Reviewers are read-only and may ask.
    host.routes.post("/stage-questions", async (c) => {
      const caller = bridgeCaller(c);
      const request = parseJsonBody(AskStageRequest, await c.req.text(), "question");
      return c.json({ question: await pipelines.askStage(caller, request) }, 201);
    });

    host.routes.post("/stage-answers", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "answer stage questions");
      refusePlanner(caller, "answer stage questions");
      const request = parseJsonBody(AnswerStageRequest, await c.req.text(), "answer");
      return c.json({ question: await pipelines.answerStage(caller, request) });
    });

    host.routes.post("/runs", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "run actions");
      const request = parseJsonBody(StartBridgeRunRequest, await c.req.text(), "run request");
      const workspace = workspaces.get(caller.workspaceId);
      if (workspace.state !== "active") {
        throw new ApiError(
          409,
          "workspace_not_active",
          `The workspace is ${workspace.state}; actions run only in active workspaces`,
        );
      }
      const stage = pipelines.stageTurn(caller);
      const run = await actions.start(workspace.id, request.action, "agent", {
        ...(stage?.role === "worker" &&
          !stage.reported &&
          !request.background && { verificationRunId: stage.runId }),
        ...(caller.requireCurrent && { requireCurrent: caller.requireCurrent }),
        ...(!request.background && caller.promptSignal && { signal: caller.promptSignal }),
      });
      return c.json({ run }, 201);
    });

    /** `?wait=<ms>` answers when the run ends or the time is up. */
    host.routes.get("/runs/:id", async (c) => {
      const caller = bridgeCaller(c);
      const raw = c.req.query("wait");
      if (raw !== undefined && !/^\d{1,15}$/.test(raw))
        throw new ApiError(400, "bad_query", '"wait" must be a non-negative integer');
      const wait = Math.min(Number(raw ?? 0), MAX_WAIT_MS);
      let run = ownRun(caller, c.req.param("id"));
      if (wait > 0 && !ENDED.has(run.status)) {
        let timer: NodeJS.Timeout | undefined;
        run = await Promise.race([
          actions.wait(run.id),
          new Promise<ActionRun>((resolve) => {
            timer = setTimeout(() => resolve(actions.get(run.id)), wait);
          }),
        ]);
        clearTimeout(timer);
      }
      return c.json({ run });
    });

    host.routes.get("/runs/:id/log", async (c) => {
      const caller = bridgeCaller(c);
      const run = ownRun(caller, c.req.param("id"));
      const log = await actions.readLog(run.id, undefined);
      const cut = tail(log.text);
      const body: BridgeRunLog = {
        run: log.run,
        text: cut.text,
        truncated: cut.truncated || log.start > 0,
      };
      return c.json(body);
    });

    host.routes.post("/runs/:id/cancel", (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "cancel actions");
      return c.json({ run: actions.cancel(ownRun(caller, c.req.param("id")).id) });
    });
  },
};
