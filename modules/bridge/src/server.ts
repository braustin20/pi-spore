import { ActionsKey } from "@pi-spore/mod-actions/server";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { type ArtifactOwner, ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { ProjectQuestionsKey, QuestionsKey } from "@pi-spore/mod-attention/server";
import { CardsKey } from "@pi-spore/mod-kanban/server";
import { LatestPipelineKey, PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { RunsKey } from "@pi-spore/mod-runs/server";
import { SupervisionKey } from "@pi-spore/mod-supervision/server";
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
  AssignedInquiry,
  AssignedReply,
  BridgeAddCardRequest,
  type BridgeArtifactFile,
  type BridgeArtifactList,
  type BridgeCardList,
  BridgeCutRunRequest,
  type BridgeRunLog,
  BridgeStartCardRequest,
  BridgeStartPipelineRequest,
  BridgeUpdateCardRequest,
  BridgeWriteArtifactRequest,
  CARD_COLUMNS,
  type Card,
  type CardColumn,
  CutLaneRequest,
  DeclineLaneRequest,
  FileQuestionRequest,
  MergeLaneRequest,
  OpenRunPrRequest,
  OpenWorkspacePrRequest,
  PlanCoverageRequest,
  ProposeSupervisionRequest,
  PublicationFeedbackReview,
  PublicationInspection,
  PushLineRequest,
  parse,
  parseJsonBody,
  RecheckGateRequest,
  ReviewSupervisionRequest,
  ReviseLaneRequest,
  StageReport,
  StartBridgeRunRequest,
  StartLaneRequest,
  SubmitNonCodeRequest,
  SupervisionApprovalRequest,
  slugify,
  WorkspaceInquiry,
} from "@pi-spore/shared";

import { type Bridge, BridgeKey, type CachedPrReader } from "./contract.js";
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
    "supervision",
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
    const supervision = host.use(SupervisionKey);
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
    registerMemory(host, readProjectStatus);
    let requestWorkspacePr: Parameters<Bridge["setPrRequester"]>[0] | undefined;
    let delegated: Parameters<Bridge["setPrRequester"]>[1] | undefined;
    let reviewFeedback: Parameters<Bridge["setFeedbackReviewer"]>[0] | undefined;
    let readCoverage: Parameters<Bridge["setCoverageReader"]>[0] | undefined;
    let requestSupervision: Parameters<Bridge["setSupervisionRequester"]>[0] | undefined;
    let submitResult: Parameters<Bridge["setResultSubmitter"]>[0] | undefined;
    let readDecline: Parameters<Bridge["setPrDeclineReader"]>[0] | undefined;
    const isSupervised = async (caller: BridgeCaller) => !!(await readCoverage?.(caller));
    const declinedPr: Bridge["declinedPr"] = async (caller) => {
      if (!readDecline || caller.readOnly || (await isSupervised(caller))) return;
      const decline = readDecline(caller.workspaceId);
      if (decline?.agentId !== caller.agentId) return;
      requireWorker(caller, "orchestrator");
      return decline;
    };
    host.provide(BridgeKey, {
      declinedPr,
      isSupervised,
      setFeedbackReviewer(review) {
        if (reviewFeedback) throw new Error("The bridge already has a feedback reviewer");
        reviewFeedback = review;
      },
      setCoverageReader(read) {
        if (readCoverage) throw new Error("The bridge already has a plan coverage reader");
        readCoverage = read;
      },
      setSupervisionRequester(request) {
        if (requestSupervision) throw new Error("The bridge already has a supervision requester");
        requestSupervision = request;
      },
      setResultSubmitter(submit) {
        if (submitResult) throw new Error("The bridge already has a result submitter");
        submitResult = submit;
      },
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
      setPrRequester: (request, publication) => {
        if (requestWorkspacePr) throw new Error("The bridge module already has a PR requester");
        requestWorkspacePr = request;
        delegated = publication;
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

    /**
     * A planner chat is read-only too, but writing cards is its whole job, so it may. It moves a card
     * only within the columns the user works from; the user moves a card into `in-progress`, `review`, or `done`
     * themselves, and they start it. `columns` are the column the request asks for and, for a move, the card's column
     * now, so a planner cannot pull a card out of work either.
     */
    const refuseReadOnlyUnlessPlanner = (
      caller: BridgeCaller,
      what: string,
      ...columns: (CardColumn | undefined)[]
    ) => {
      if (!caller.readOnly) return;
      const planning = columns.every(
        (column) => column === undefined || column === "backlog" || column === "ready",
      );
      if (planning && workspaces.get(caller.workspaceId).planner) return;
      refuseReadOnly(caller, what);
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
      refuseReadOnlyUnlessPlanner(caller, "add cards", request.column);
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
      );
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
      refuseReadOnlyUnlessPlanner(
        caller,
        "change cards",
        request.column,
        request.column === undefined ? undefined : card.column,
      );
      refuseCoordinator(caller);
      const { blockedBy: ids, ...fields } = request;
      const blockedBy = blockers(caller, ids);
      const changed = await cards.update(
        card.id,
        { ...fields, ...(blockedBy ? { blockedBy } : {}) },
        author(caller),
      );
      return c.json({ card: changed });
    });

    host.routes.post("/cards/:id/start", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "start work");
      refuseCoordinator(caller);
      const request = parseJsonBody(BridgeStartCardRequest, await c.req.text(), "start request");
      const approval = cards.requestStart(caller, c.req.param("id"), request);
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
      );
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
      const request = parseJsonBody(StartLaneRequest, await c.req.text(), "lane");
      return c.json({ lane: await runs.startLane(caller, request) }, 201);
    });

    host.routes.post("/pipelines", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "start pipeline runs");
      const request = parseJsonBody(BridgeStartPipelineRequest, await c.req.text(), "pipeline run");
      const brief = await readBrief(caller, request.brief);
      const decline = request.review && (await declinedPr(caller));
      if (request.review && !decline)
        throw new ApiError(
          403,
          "review_not_allowed",
          "Only the chat of a declined PR can request review",
        );
      const run = await pipelines.start(caller.workspaceId, {
        ...(decline && request.review
          ? { review: { approvalId: decline.approvalId, tests: request.review.tests } }
          : {}),
        pipeline: request.pipeline ?? "default",
        brief,
        askingAgentId: caller.agentId,
        ...(request.name === undefined ? {} : { name: request.name }),
        ...(request.bugFix === undefined ? {} : { bugFix: request.bugFix }),
      });
      return c.json({ run }, 201);
    });

    host.routes.post("/pipelines/:id/recheck", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "recheck tests");
      const { failureId } = parseJsonBody(RecheckGateRequest, await c.req.text(), "gate recheck");
      return c.json({ run: await pipelines.recheck(c.req.param("id"), failureId, caller) });
    });

    host.routes.post("/pipelines/:id/cut", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "send cuts");
      const request = parseJsonBody(BridgeCutRunRequest, await c.req.text(), "cuts");
      const id = c.req.param("id");
      const passed = pipelines.runsOf(caller.workspaceId).find((run) => run.id === id);
      if (!passed)
        throw new ApiError(
          404,
          "run_not_found",
          `No pipeline run ${id} in this workspace. Start a new pipeline run with a brief.`,
        );
      if (passed.askingAgentId !== caller.agentId)
        throw new ApiError(403, "not_your_run", `Pipeline run ${id} was started by another chat`);
      const run = await pipelines.cut(id, request.cuts, caller.agentId);
      return c.json({ run }, 201);
    });

    host.routes.post("/lanes/revise", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "revise lanes");
      const request = parseJsonBody(ReviseLaneRequest, await c.req.text(), "lane revision");
      return c.json({ lane: await runs.reviseLane(caller, request) });
    });

    host.routes.post("/lanes/cut", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "send lane cuts");
      const request = parseJsonBody(CutLaneRequest, await c.req.text(), "lane cuts");
      return c.json({ lane: await runs.cutLane(caller, request) });
    });

    host.routes.post("/lanes/merge", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "merge lanes");
      const request = parseJsonBody(MergeLaneRequest, await c.req.text(), "lane merge");
      return c.json({ lane: await runs.mergeLane(caller, request) });
    });

    host.routes.post("/lanes/decline", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "decline lanes");
      const request = parseJsonBody(DeclineLaneRequest, await c.req.text(), "lane decline");
      return c.json({ lane: runs.declineLane(caller, request) });
    });

    host.routes.post("/coordinator/pr", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "open the run's PR");
      const request = parseJsonBody(OpenRunPrRequest, await c.req.text(), "run PR request");
      return c.json({ approval: await runs.requestPr(caller, request) }, 201);
    });

    host.routes.post("/workspace/pr", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "open the workspace's PR");
      const body = await c.req.text();
      if (delegated?.bound(caller.workspaceId)) {
        const inspection = parseJsonBody(PublicationInspection, body, "publication inspection");
        const call = projectCall(caller, c.req.header("idempotency-key"), body);
        return c.json({ pr: await delegated.publish(caller, inspection, "create", call) }, 201);
      }
      const request = parseJsonBody(OpenWorkspacePrRequest, body, "workspace PR request");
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
      refuseCoordinator(caller);
      const body = await c.req.text();
      if (delegated?.bound(caller.workspaceId)) {
        const inspection = parseJsonBody(PublicationInspection, body, "publication inspection");
        const call = projectCall(caller, c.req.header("idempotency-key"), body);
        return c.json({ pr: await delegated.publish(caller, inspection, "update", call) });
      }
      parseJsonBody(PushLineRequest, body, "push request");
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
      const request = parseJsonBody(AskCoordinatorRequest, await c.req.text(), "question");
      return c.json({ question: runs.askCoordinator(caller, request) }, 201);
    });

    host.routes.post("/coordinator/answers", async (c) => {
      const caller = bridgeCaller(c);
      refuseReadOnly(caller, "answer lanes");
      const request = parseJsonBody(AnswerLaneRequest, await c.req.text(), "answer");
      return c.json({ question: runs.answerLane(caller, request) });
    });

    // It only reads, so lane reviewers and side chats may call it.
    host.routes.get("/run-status/:id", (c) =>
      c.json({ status: runs.status(bridgeCaller(c), c.req.param("id")) }),
    );

    // Reviewers are read-only and report too, so this route does not refuse read-only callers.
    host.routes.post("/reports", async (c) => {
      const caller = bridgeCaller(c);
      const request = parseJsonBody(StageReport, await c.req.text(), "report");
      return c.json(await pipelines.report(caller, request));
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
    const requireWorker = (caller: BridgeCaller, role: "orchestrator" | "planner") => {
      const agent = agents.get(caller.agentId);
      const workspace = workspaces.get(caller.workspaceId);
      if (
        agent.workspaceId !== workspace.id ||
        agent.kind !== "worker" ||
        agent.role !== role ||
        !agent.active ||
        agents.isClosed(agent.id) ||
        workspace.state !== "active" ||
        workspace.planner !== (role === "planner") ||
        (role === "orchestrator" &&
          (caller.readOnly || runs.runOf(workspace.id) || runs.laneOf(workspace.id)))
      )
        throw new ApiError(403, "wrong_chat", `This requires an active ${role} chat outside a run`);
      return workspace;
    };
    const isParent = registerWorkspaceEvidence(host, requireWorker);
    projectQuestions.setWorkerCheck(requireWorker);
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
    host.routes.post("/assigned-inquiries", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      requireWorker(caller, "planner");
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(AssignedInquiry, body, "assignment inquiry");
      return c.json(await projectQuestions.inquire(caller, request, call), 201);
    });
    host.routes.post("/assigned-replies", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      requireWorker(caller, "orchestrator");
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(AssignedReply, body, "inquiry reply");
      const parent = isParent(caller, c.req.header("x-spore-evidence"));
      return c.json(await projectQuestions.reply(caller, request, call, parent));
    });
    const linkedCard = (workspaceId: string, cardId?: string) => {
      const linked = cards.forWorkspace(workspaceId);
      if (cardId && !linked.some((card) => card.id === cardId))
        throw new ApiError(404, "card_not_found", "That card is not linked to this workspace");
      if (!cardId && linked.length > 1)
        throw new ApiError(400, "card_required", "Select the relevant linked card with cardId");
      return cardId ?? linked[0]?.id;
    };
    host.routes.post("/project-questions", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      const workspace = requireWorker(caller, "orchestrator");
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(AskProjectAgentRequest, body, "project question");
      const replay = projectQuestions.replayAsk(call);
      if (replay) return c.json(replay, 201);
      linkedCard(workspace.id, request.cardId);
      const planner = await workspaces.planner(workspace.projectId);
      const agent = await agents.activeWorker(planner.id);
      // Either chat or the linked work can change while the planner is being created.
      requireWorker(caller, "orchestrator");
      requireWorker({ agentId: agent.id, workspaceId: planner.id }, "planner");
      const cardId = linkedCard(workspace.id, request.cardId);
      if (cardId) request.cardId = cardId;
      return c.json(await projectQuestions.ask(caller, agent.id, request, call), 201);
    });
    host.routes.post("/project-answers", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      requireWorker(caller, "planner");
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(AnswerProjectQuestionRequest, body, "project answer");
      return c.json(await projectQuestions.answer(caller, request, call));
    });
    host.routes.get("/supervision/coverage", async (c) => {
      const caller = bridgeCaller(c);
      requireWorker(caller, "orchestrator");
      parse(PlanCoverageRequest, c.req.query(), "plan coverage");
      c.header("Cache-Control", "no-store");
      return c.json(readCoverage ? await readCoverage(caller) : null);
    });
    host.routes.post("/supervision/feedback", async (c) => {
      const caller = bridgeCaller(c);
      requireWorker(caller, "orchestrator");
      const body = await c.req.text();
      const { key } = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(PublicationFeedbackReview, body, "PR feedback review");
      if (!reviewFeedback)
        throw new ApiError(422, "not_supported", "Supervision dispatch is disabled");
      await reviewFeedback(caller, request, key);
      return c.json(request);
    });
    host.routes.post("/supervision/results", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      requireWorker(caller, "orchestrator");
      const { key } = projectCall(caller, c.req.header("idempotency-key"), body);
      const { path } = parseJsonBody(SubmitNonCodeRequest, body, "non-code result");
      if (!submitResult)
        throw new ApiError(422, "not_supported", "Supervision dispatch is disabled");
      return c.json(await submitResult(caller, path, key), 201);
    });
    host.routes.post("/supervision/propose", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      const workspace = requireWorker(caller, "planner");
      const call = projectCall(caller, c.req.header("idempotency-key"), body);
      const request = parseJsonBody(ProposeSupervisionRequest, body, "supervision proposal");
      const project = await projects.get(workspace.projectId);
      return c.json(supervision.propose(project, call, request), 201);
    });
    host.routes.post("/supervision/review", async (c) => {
      const caller = bridgeCaller(c);
      const workspace = requireWorker(caller, "planner");
      const request = parseJsonBody(
        ReviewSupervisionRequest,
        await c.req.text(),
        "supervision review",
      );
      const project = await projects.get(workspace.projectId);
      return c.json(supervision.review(project, request));
    });

    host.routes.post("/supervision/request-approval", async (c) => {
      const caller = bridgeCaller(c);
      const body = await c.req.text();
      requireWorker(caller, "planner");
      const { key } = projectCall(caller, c.req.header("idempotency-key"), body);
      const { versionId } = parseJsonBody(SupervisionApprovalRequest, body, "supervision approval");
      if (!requestSupervision)
        throw new ApiError(422, "not_supported", "Supervision dispatch is disabled");
      return c.json(await requestSupervision(caller, versionId, key), 201);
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
      const request = parseJsonBody(AnswerStageRequest, await c.req.text(), "answer");
      return c.json({ question: pipelines.answerStage(caller, request) });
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
      return c.json({ run: await actions.start(workspace.id, request.action, "agent") }, 201);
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
