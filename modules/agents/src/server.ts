import { homedir } from "node:os";
import { join } from "node:path";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import { removeInside } from "@pi-spore/module-api/node";
import { loadSettings } from "@pi-spore/router";
import {
  type Agent,
  type AgentModel,
  type AgentRole,
  type ChatKind,
  CreateAgentRequest,
  CreateChatRequest,
  DialogAnswer,
  imageHeaders,
  orderChats,
  PromptRequest,
  parseJsonBody,
  RefreshModelServerRequest,
  RenameChatRequest,
  SetModelRequest,
  SetRoleModelRequest,
  SetThinkingRequest,
  TrustedModelServer,
  type Workspace,
} from "@pi-spore/shared";
import { chatEvidence } from "./chat-evidence.js";
import {
  type AgentChange,
  type Agents,
  AgentsKey,
  type DeliveryAdmission,
  DeliveryAdmissionKey,
  type DeliveryContextHook,
  type LaunchContext,
  type LaunchHook,
  type ModelCall,
  type UserPromptHook,
} from "./contract.js";
import {
  DELIVERIES_JOB_MIGRATION,
  DELIVERIES_MIGRATION,
  DELIVERIES_OPTIONS_MIGRATION,
  DELIVERY_JOB,
  Deliveries,
  DeliveryHeld,
} from "./deliveries.js";
import { checkPromptImages, readLinkedImage, servableType } from "./images.js";
import {
  agentEnv,
  findSubagentsRoot,
  readRoleDefaults,
  resolveResourceArgs,
  SPORE_EXTENSIONS,
  SPORE_SKILLS,
} from "./launch.js";
import { AgentManager, type AgentRecord, type ManagerOptions } from "./manager.js";
import { ModelCatalog } from "./model-catalog.js";
import { answerQuestion, clarify } from "./question.js";
import { FALLBACK_ROLES, listRoleModels, writeRoleModel } from "./role-models.js";
import type { PiCommand } from "./rpc.js";
import { declareAgentSettings } from "./settings.js";

export * from "./contract.js";
export { pendingDeliveryHeaders } from "./deliveries.js";
export type { AgentEvent } from "./manager.js";

const MIGRATIONS = [
  `CREATE TABLE agents_agents (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    role TEXT NOT NULL,
    session_file TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (workspace_id, role)
  )`,
  "ALTER TABLE agents_agents ADD COLUMN waiting_since INTEGER",
  DELIVERIES_MIGRATION,
  // Many chats per workspace. SQLite cannot drop the UNIQUE constraint, so the table is rebuilt. Each
  // existing worker becomes its workspace's active worker chat.
  `CREATE TABLE agents_agents_v2 (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    active INTEGER NOT NULL,
    title TEXT,
    forked_from TEXT,
    session_file TEXT,
    created_at INTEGER NOT NULL,
    waiting_since INTEGER
  );
  INSERT INTO agents_agents_v2 (id, workspace_id, role, kind, active, session_file, created_at, waiting_since)
    SELECT id, workspace_id, role, 'worker', 1, session_file, created_at, waiting_since FROM agents_agents;
  DROP TABLE agents_agents;
  ALTER TABLE agents_agents_v2 RENAME TO agents_agents;
  CREATE UNIQUE INDEX agents_one_active_worker ON agents_agents (workspace_id)
    WHERE kind = 'worker' AND active = 1;`,
  // A closed chat leaves the chat bar. Its row and session file stay, so ids held elsewhere stay valid.
  "ALTER TABLE agents_agents ADD COLUMN closed INTEGER NOT NULL DEFAULT 0",
  // The role of a workspace chat is `orchestrator`; `worker` is a subagent role now. `kind` keeps its values.
  "UPDATE agents_agents SET role = 'orchestrator'",
  // The model a new chat starts on, `provider/id`. NULL: the role's default.
  "ALTER TABLE agents_agents ADD COLUMN model TEXT",
  // Retention counts a closed chat from the day it was closed.
  "ALTER TABLE agents_agents ADD COLUMN closed_at INTEGER",
  // A delivery's job on the runner.
  DELIVERIES_JOB_MIGRATION,
  // A delivery that keeps its prompt's images and steer choice.
  DELIVERIES_OPTIONS_MIGRATION,
  // A thinking level picked before the first message, kept for the next new session.
  "ALTER TABLE agents_agents ADD COLUMN thinking TEXT",
  "ALTER TABLE agents_agents ADD COLUMN model_endpoint TEXT",
];

interface Row {
  id: string;
  workspace_id: string;
  role: AgentRole;
  kind: ChatKind;
  active: number;
  title: string | null;
  forked_from: string | null;
  session_file: string | null;
  created_at: number;
  waiting_since: number | null;
  closed: number;
  model: string | null;
  model_endpoint: string | null;
  thinking: string | null;
}

const toRecord = (row: Row): AgentRecord => ({
  id: row.id,
  workspaceId: row.workspace_id,
  role: row.role,
  kind: row.kind,
  active: row.active === 1,
  title: row.title,
  forkedFrom: row.forked_from,
  sessionFile: row.session_file,
  createdAt: row.created_at,
  waitingSince: row.waiting_since,
  closed: row.closed === 1,
  model: row.model,
  modelEndpoint: row.model_endpoint,
  thinking: row.thinking,
});

export interface AgentsModuleOptions {
  pi?: PiCommand;
  /** Pi's agent folder, `~/.pi/agent` unless `PI_CODING_AGENT_DIR` says otherwise. */
  agentDir?: string;
  /** pi-subagents' built-in agent files. Found in the installed package unless set; tests set it. */
  builtinAgentsDir?: string;
  /** Package sources agents do not load. */
  excludeExtensions?: readonly string[];
  maxLive?: number;
  idleStopMs?: number;
  startTimeoutMs?: number;
  /** How long the model list stays cached, in ms. */
  modelsCacheMs?: number;
  /** Replaces the resolution of the user's Pi setup; tests use it to keep the real one out. */
  resourceArgs?: ManagerOptions["resourceArgs"];
  roleDefaults?: ManagerOptions["roleDefaults"];
  baseEnv?: Readonly<Record<string, string | undefined>>;
  /** Largest image a message may carry, and largest linked image file the chat shows, decoded. */
  maxImageBytes?: number;
  maxImagesPerMessage?: number;
  /** Image bytes kept in memory for pages; older ones are read from session files again. */
  imageCacheBytes?: number;
}

const MIB = 1024 * 1024;
const REF = /^[0-9a-f]{64}$/;

/**
 * Each model with its router tier from settings.json, read per answer because the settings can change. A model
 * without a tier is normal here. A bad settings.json leaves the models without tiers and names the error.
 */
async function withTiers(
  home: string,
  catalog: ModelCatalog,
  models: readonly AgentModel[],
): Promise<{ models: AgentModel[]; tierError?: string }> {
  try {
    const { tiers } = await loadSettings(home);
    return {
      models: catalog.project(models).map((model) => {
        const tier = tiers[`${model.provider}/${model.id}`];
        return tier ? { ...model, tier } : model;
      }),
    };
  } catch (error) {
    return { models: catalog.project(models), tierError: (error as Error).message };
  }
}

/** Limits come from the settings (`agents.*`, read at startup); options override them, for tests. */
export function createAgentsModule(
  options: AgentsModuleOptions = {},
): ServerModule & { manager(): AgentManager } {
  let manager: AgentManager | undefined;
  return {
    id: "agents",
    requires: ["projects", "workspaces"],
    core: true,
    manager() {
      if (!manager) throw new Error("The agents module is not set up");
      return manager;
    },
    async setup(host) {
      host.store.migrate("agents", MIGRATIONS);
      const keys = declareAgentSettings(host.settings);
      const resolved = await host.settings.resolve();
      // The table has no updated_at, so chats closed before the migration count from now.
      host.store.run(
        "UPDATE agents_agents SET closed_at = ? WHERE closed = 1 AND closed_at IS NULL",
        host.now(),
      );
      const workspaces = host.use(WorkspacesKey);
      const projects = host.use(ProjectsKey);
      const agentDir =
        options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
      const exclude = options.excludeExtensions ?? ["npm:pi-lens"];
      const listeners: ((agentId: string, change: AgentChange) => void)[] = [];
      const chatDeleteListeners: ((agentId: string) => void)[] = [];
      const workerChangeListeners: ((agent: Agent) => void)[] = [];
      const modelCallListeners: ((call: ModelCall) => void)[] = [];
      const workspaceWorkingListeners: ((workspaceId: string) => void)[] = [];
      const launchHooks: LaunchHook[] = [];
      const promptHooks: ((agent: Agent) => string | undefined)[] = [];
      const userPromptHooks: UserPromptHook[] = [];
      /** What each workspace works for, such as a running pipeline run. In memory only, like a chat's. */
      const workspaceWorking = new Map<string, string>();
      /**
       * Labels a workspace as working, then tells the pages once with the whole map, so one that missed an event
       * still shows the truth. Does nothing when the label is unchanged.
       */
      const setWorkspaceWorking = (workspaceId: string, label: string | undefined): void => {
        if (label === undefined) {
          if (!workspaceWorking.delete(workspaceId)) return;
        } else if (workspaceWorking.get(workspaceId) === label) {
          return;
        } else {
          workspaceWorking.set(workspaceId, label);
        }
        host.events.publish("agents:working", {
          type: "working",
          workspaces: Object.fromEntries(workspaceWorking),
        });
        for (const listener of workspaceWorkingListeners) listener(workspaceId);
      };

      const resourceArgs =
        options.resourceArgs ??
        ((cwd: string) =>
          resolveResourceArgs(cwd, agentDir, exclude, SPORE_EXTENSIONS, SPORE_SKILLS));

      const baseRoleDefaults =
        options.roleDefaults ?? ((role: string) => readRoleDefaults(agentDir, role));

      const catalog = new ModelCatalog(host.home.root, host.now);
      const pi = options.pi ?? { command: "pi", args: [] };
      const agents = new AgentManager({
        catalog,
        saveEndpoint: (id, endpoint) => {
          host.store.run("UPDATE agents_agents SET model_endpoint = ? WHERE id = ?", endpoint, id);
        },
        pi,
        events: host.events,
        log: host.log,
        sessionsDir: host.home.sessions,
        resourceArgs,
        // A planner or run coordinator without its own override runs on the orchestrator's model.
        roleDefaults: async (role) => {
          const own = await baseRoleDefaults(role);
          return FALLBACK_ROLES.has(role) && Object.keys(own).length === 0
            ? baseRoleDefaults("orchestrator")
            : own;
        },
        env: async (agent, workspace) => {
          const extra: Record<string, string> = {
            PI_SPORE_HOME: host.home.root,
            PI_SPORE_AGENT_ID: agent.id,
            PI_SPORE_WORKSPACE_ID: workspace.id,
            // spore-bridge gives side chats, planner chats, and stage agents their own rules.
            PI_SPORE_CHAT_KIND: agent.role === "planner" ? "planner" : agent.kind,
            // pi-subagents refuses helpers deeper than this.
            PI_SUBAGENT_MAX_DEPTH: String(resolved.get(keys.maxSubagentDepth).value),
          };
          if (agent.kind === "stage") extra.PI_SPORE_STAGE_ROLE = agent.role;
          // Unity worktrees tell unity-mcp which editor is theirs.
          const project = await projects.get(workspace.projectId);
          if (project.traits.some((trait) => trait.id === "unity"))
            extra.PI_SPORE_UNITY_PROJECT = workspace.path;
          return agentEnv(options.baseEnv ?? process.env, extra);
        },
        launchContext: (agent, workspace) => {
          const merged: LaunchContext & { env: Record<string, string> } = { env: {} };
          for (const hook of launchHooks) {
            const context = hook(agent, workspace);
            Object.assign(merged.env, context?.env);
            if (context?.tools) {
              if (merged.tools)
                throw new Error(`Two launch hooks give tools for agent ${agent.id}`);
              merged.tools = context.tools;
            }
            if (context?.role) {
              if (merged.role)
                throw new Error(`Two launch hooks give a role for agent ${agent.id}`);
              merged.role = context.role;
            }
          }
          return merged;
        },
        url: host.url,
        tokens: host.agentTokens,
        now: host.now,
        workspace: (id) => workspaces.get(id),
        saveSessionFile: (agentId, file) => {
          host.store.run("UPDATE agents_agents SET session_file = ? WHERE id = ?", file, agentId);
        },
        // A pick before the first message survives the process, so the next new session starts on it.
        saveModel: (agentId, model) => {
          host.store.run("UPDATE agents_agents SET model = ? WHERE id = ?", model, agentId);
        },
        saveThinking: (agentId, level) => {
          host.store.run("UPDATE agents_agents SET thinking = ? WHERE id = ?", level, agentId);
        },
        saveWaiting: (agentId, since) => {
          host.store.run("UPDATE agents_agents SET waiting_since = ? WHERE id = ?", since, agentId);
        },
        saveTitle: (agentId, title) => {
          host.store.run("UPDATE agents_agents SET title = ? WHERE id = ?", title, agentId);
        },
        deliveryError: (agentId) => queue.failure(agentId),
        onChange: (agentId, change) => {
          // The activity text and the child runs are not on the agent view, so the list has nothing new to send.
          if (change !== "activity" && change !== "children")
            host.events.publish(
              "agents:list",
              agents.isClosed(agentId)
                ? { type: "removed", id: agentId }
                : { type: "agent", agent: agents.view(agentId) },
            );
          for (const listener of listeners) listener(agentId, change);
          if (change === "status" && agents.view(agentId).status === "idle")
            host.jobs.wake(DELIVERY_JOB, agentId);
        },
        onModelCall: (call) => {
          for (const listener of modelCallListeners) {
            try {
              listener(call);
            } catch {
              // Not the thrown text: it may quote the call's error message, which can echo prompt or tool text.
              host.log.error("An onModelCall listener failed", { agent: call.agentId });
            }
          }
        },
        maxLive: options.maxLive ?? resolved.get(keys.maxLive).value,
        idleStopMs: options.idleStopMs ?? resolved.get(keys.idleStopMinutes).value * 60_000,
        startTimeoutMs: options.startTimeoutMs ?? 30_000,
        modelsCacheMs: options.modelsCacheMs ?? 60_000,
        probe: async () => {
          const env = agentEnv(options.baseEnv ?? process.env, { PI_SPORE_HOME: host.home.root });
          delete env.PI_SPORE_URL;
          delete env.PI_SPORE_TOKEN;
          return {
            cwd: host.home.root,
            env,
            args: [...(await resourceArgs(host.home.root)), "--no-session"],
          };
        },
        imageCacheBytes: options.imageCacheBytes ?? 64 * MIB,
      });
      const imageLimits = {
        maxBytes: options.maxImageBytes ?? resolved.get(keys.maxImageBytes).value,
        maxCount: options.maxImagesPerMessage ?? resolved.get(keys.maxImagesPerMessage).value,
      };
      manager = agents;
      const checkModelSelection = (ref: string) => {
        catalog.selection(ref);
      };
      projects.registerModels(() => agents.availableModels(), checkModelSelection);
      for (const row of host.store.all<Row>("SELECT * FROM agents_agents"))
        agents.track(toRecord(row));

      let prepareContext: DeliveryContextHook = async () => {
        throw new Error("No delivery context hook registered with setDeliveryContext");
      };
      let admission: DeliveryAdmission | undefined;
      const sending = new Map<string, boolean>();
      const queue = new Deliveries({
        store: host.store,
        jobs: host.jobs,
        log: host.log,
        now: host.now,
        newId: host.newId,
        workspaceOf: (agentId) => workspaces.get(agents.view(agentId).workspaceId),
        canRun: (agentId) => agents.view(agentId).active,
        send: async (deliveryId, agentId, message, options) => {
          sending.set(agentId, !!options?.assigned);
          try {
            const preparing = admission?.prepare(
              agents.view(agentId),
              deliveryId,
              !!options?.assigned,
            );
            const check = preparing && (await preparing);
            if (check === false || (options?.assigned && !check)) throw new DeliveryHeld();
            const recheck =
              check &&
              (() => {
                if (!check() || queue.pendingAgent(deliveryId) !== agentId)
                  throw new DeliveryHeld();
              });
            recheck?.();
            const context = options?.context;
            const { commit } = await agents.prompt(
              agentId,
              message,
              options?.whileBusy ?? "followUp",
              options?.images,
              context && ((workspace) => prepareContext(workspace, context)),
              recheck,
              options?.assigned,
            );
            return commit;
          } finally {
            sending.delete(agentId);
          }
        },
        changed: (agentId) => agents.deliveryChanged(agentId),
        queued: (agentId, deliveryId, assigned) => {
          agents.seen(agentId);
          admission?.queued(agents.view(agentId), deliveryId, assigned);
        },
      });
      host.provide(DeliveryAdmissionKey, (gate) => {
        if (admission) throw new Error("Delivery admission already registered");
        admission = gate;
        return {
          onSettled: (listener) =>
            host.jobs.onChange(({ kind, state }) => {
              if (kind === DELIVERY_JOB && state !== "running") listener();
            }),
          state: (id, assignedOnly) => ({
            busy:
              (assignedOnly ? sending.get(id) === true : sending.has(id)) ||
              agents.busy(id, assignedOnly),
            pending: queue
              .pendingRows(id, assignedOnly ? "assigned" : undefined)
              .map((row) => row.id),
          }),
          pendingStages: (workspaceId) =>
            host.store.all<{ agentId: string; deliveryId: string }>(
              `SELECT a.id AS agentId, d.id AS deliveryId FROM agents_agents a
               JOIN agents_deliveries d ON d.agent_id = a.id
               WHERE a.workspace_id = ? AND a.kind = 'stage' AND d.state = 'pending'`,
              workspaceId,
            ),
          wake: (id) => host.jobs.wake(DELIVERY_JOB, id),
        };
      });
      workspaces.afterResume((workspace) => {
        const rows = host.store.all<Row>(
          "SELECT * FROM agents_agents WHERE workspace_id = ?",
          workspace.id,
        );
        for (const row of rows) host.jobs.wake(DELIVERY_JOB, row.id);
      });

      // Parking stops agents; archiving removes the worktree, so its agent must stop first.
      workspaces.beforeLeaveActive(async (workspace) => {
        const rows = host.store.all<Row>(
          "SELECT * FROM agents_agents WHERE workspace_id = ?",
          workspace.id,
        );
        await Promise.all(rows.map((row) => agents.stop(row.id)));
      });

      host.events.onSubscribe("agent:", (topic) => agents.snapshot(topic.slice("agent:".length)));
      host.events.onSubscribe("agents:list", () => [
        {
          type: "snapshot",
          agents: host.store
            .all<Row>("SELECT * FROM agents_agents WHERE closed = 0")
            .map((row) => agents.view(row.id)),
        },
      ]);
      host.events.onSubscribe("agents:working", () => [
        { type: "working", workspaces: Object.fromEntries(workspaceWorking) },
      ]);

      /** Chat changes of one workspace run one at a time, so it never has two active worker chats. */
      const serial = new Map<string, Promise<unknown>>();
      const inOrder = <T>(workspaceId: string, task: () => Promise<T>): Promise<T> => {
        const next = (serial.get(workspaceId) ?? Promise.resolve()).then(task, task);
        serial.set(
          workspaceId,
          next.catch(() => undefined),
        );
        return next;
      };

      const activeWorker = (workspaceId: string): Row | undefined =>
        host.store.get<Row>(
          "SELECT * FROM agents_agents WHERE workspace_id = ? AND kind = 'worker' AND active = 1",
          workspaceId,
        );

      const insert = (row: Row): Agent => {
        host.store.run(
          `INSERT INTO agents_agents (id, workspace_id, role, kind, active, title, forked_from, session_file, created_at, model, model_endpoint)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          row.id,
          row.workspace_id,
          row.role,
          row.kind,
          row.active,
          row.title,
          row.forked_from,
          row.created_at,
          row.model,
          row.model_endpoint,
        );
        agents.track(toRecord(row));
        const agent = agents.view(row.id);
        host.events.publish("agents:list", { type: "agent", agent });
        return agent;
      };

      /** The chat change already happened, so a listener that throws is logged and does not fail the route. */
      const workerChanged = (agent: Agent) => {
        for (const listener of workerChangeListeners) {
          try {
            listener(agent);
          } catch (error) {
            host.log.error("An afterWorkerChange listener failed", {
              agent: agent.id,
              error: String(error),
            });
          }
        }
      };

      /** A worker chat of the project's planner workspace is a read-only planner. */
      const workerRole = (workspace: Workspace) => ({
        role: workspace.planner ? ("planner" as const) : ("orchestrator" as const),
        title: null,
      });

      const newRow = (
        workspaceId: string,
        kind: Row["kind"],
        forkedFrom: Row | null,
        model: string | null,
        { role, title }: { role: AgentRole; title: string | null } = {
          role: "orchestrator",
          title: null,
        },
      ): Row => ({
        id: host.newId(),
        workspace_id: workspaceId,
        role,
        kind,
        active: 1,
        title,
        forked_from: forkedFrom?.id ?? null,
        session_file: null,
        created_at: host.now(),
        waiting_since: null,
        closed: 0,
        model,
        model_endpoint: forkedFrom?.model_endpoint ?? catalog.selection(model)?.endpoint ?? null,
        thinking: null,
      });

      const insertWorker = (workspace: Workspace, model?: string) => {
        requireNotArchived(workspace);
        const agent = insert(
          newRow(workspace.id, "worker", null, model ?? null, workerRole(workspace)),
        );
        workerChanged(agent);
        return agent;
      };

      /**
       * The workspace's active worker chat; the first call for a workspace creates it. `model` applies only to a
       * chat created here: an existing chat keeps its own.
       */
      const ensureWorker = (
        workspaceId: string,
        model?: string,
      ): Promise<{ agent: Agent; created: boolean }> => {
        const workspace = workspaces.get(workspaceId);
        return inOrder(workspace.id, async () => {
          const existing = activeWorker(workspace.id);
          if (existing) return { agent: agents.view(existing.id), created: false };
          return { agent: insertWorker(workspace, model), created: true };
        });
      };

      const api: Agents = {
        deliver: (agentId, message, context) => {
          agents.view(agentId);
          return queue.add(
            agentId,
            message,
            context && { context, whileBusy: "followUp", images: [] },
          );
        },
        deliverAssigned: (agentId, message) =>
          queue.add(agentId, message, { assigned: true, whileBusy: "followUp", images: [] }),
        deliveryPending: (id) => !!queue.pendingAgent(id),
        deliveryState: (id) => queue.deliveryState(id),
        cancelDelivery: (id) => queue.cancel(id),
        dropNotices: (agentId) => queue.drop(agentId, true),
        setDeliveryContext: (prepare) => {
          prepareContext = prepare;
        },
        createStage: (workspaceId, stage) => {
          const workspace = workspaces.get(workspaceId);
          return insert(
            newRow(workspace.id, "stage", null, stage.model ?? null, {
              role: stage.role,
              title: stage.title,
            }),
          );
        },
        roleDefaults: (role) => agents.roleDefaults(role),
        availableModels: (callerAgentId) => agents.availableModels(callerAgentId),
        checkModelSelection,
        refreshModelServer: async (name) => structuredClone(await catalog.refresh(name, true)),
        clarify: (agentId, message, recheck) =>
          agents.withQuestionSlot(async () => {
            recheck();
            const agent = agents.view(agentId);
            if (agent.kind !== "worker" || agent.role !== "orchestrator" || !agent.active)
              throw new Error("Expected an active orchestrator");
            const env = agentEnv(options.baseEnv ?? process.env, {
              PI_SPORE_HOME: host.home.root,
              PI_SPORE_AGENT_ID: agentId,
              PI_SPORE_WORKSPACE_ID: agent.workspaceId,
            });
            delete env.PI_SPORE_TOKEN;
            delete env.PI_SPORE_URL;
            return clarify(pi, host.home.root, env, message, recheck);
          }, false),
        answerProjectQuestion: (checkAccess, dispatch) =>
          agents.withQuestionSlot(async () => {
            await checkAccess();
            return answerQuestion(
              {
                pi,
                agentDir,
                home: host.home.root,
                catalog,
                defaults: await agents.roleDefaults("planner"),
                env: options.baseEnv ?? process.env,
              },
              dispatch,
            );
          }),
        modelsUsed: (agentId) => agents.modelsUsed(agentId),
        handoff: (agentId) => agents.handoff(agentId),
        // A delivery that waits with no error starts a new run, such as the continue message of a pipeline Retry, so
        // the last run's failure no longer counts. A refused one keeps its error.
        turnError: async (agentId) => {
          if (queue.hasPending(agentId) && queue.failure(agentId) === undefined) return undefined;
          return agents.turnError(agentId);
        },
        // The pending row covers the idle of a process that starts before its prompt is sent; the manager's
        // `unstarted` covers the gap from Pi taking the prompt until its `agent_start`. The check before the read keeps a
        // short turn that runs while the session file is read from looking like the old one that ended.
        endedRun: async (agentId) =>
          !queue.hasPending(agentId) &&
          (await agents.endedRun(agentId)) &&
          !queue.hasPending(agentId),
        rename: (agentId, title) => agents.rename(agentId, title),
        activeWorker: async (workspaceId, options) =>
          (await ensureWorker(workspaceId, options?.model)).agent,
        createFirstWorker(workspaceId, model) {
          if (api.inWorkspace(workspaceId).length)
            throw new ApiError(409, "workspace_in_use", "The workspace already has a chat");
          return insertWorker(workspaces.get(workspaceId), model);
        },
        get: (agentId) => agents.view(agentId),
        liveState: (agentId) => agents.liveState(agentId),
        setWorkingFor: (agentId, source, label) => agents.setWorkingFor(agentId, source, label),
        setWorkspaceWorkingFor: setWorkspaceWorking,
        workspacesWorkingFor: () => new Map(workspaceWorking),
        onWorkspaceWorkingFor: (listener) => {
          workspaceWorkingListeners.push(listener);
        },
        chatEvidence: chatEvidence(host.store, host.home.sessions),
        isClosed: (agentId) => agents.isClosed(agentId),
        inWorkspace: (workspaceId) =>
          host.store
            .all<Row>(
              "SELECT * FROM agents_agents WHERE workspace_id = ? ORDER BY created_at, id",
              workspaceId,
            )
            .map((row) => agents.view(row.id)),
        sessionRoles: (workspaceId) =>
          host.store
            .all<Row>(
              "SELECT * FROM agents_agents WHERE workspace_id = ? AND session_file IS NOT NULL ORDER BY created_at, id",
              workspaceId,
            )
            .map((row) => ({
              sessionFile: row.session_file as string,
              role: row.role,
              agentId: row.id,
              kind: row.kind,
            })),
        stop: async (agentId) => {
          agents.view(agentId);
          await agents.stop(agentId);
        },
        dropDeliveries: (agentId) => queue.drop(agentId),
        moveDeliveries: (fromAgentId, toAgentId) => queue.move(fromAgentId, toAgentId),
        attention: () => agents.attention(),
        onChange: (listener) => {
          listeners.push(listener);
        },
        afterWorkerChange: (listener) => {
          workerChangeListeners.push(listener);
        },
        onModelCall: (listener) => {
          modelCallListeners.push(listener);
        },
        beforeDeleteChat: (listener) => {
          chatDeleteListeners.push(listener);
        },
        addLaunchContext: (hook) => {
          launchHooks.push(hook);
        },
        addPromptHook: (hook) => {
          promptHooks.push(hook);
        },
        addUserPromptHook: (hook) => {
          userPromptHooks.push(hook);
        },
      };
      host.provide(AgentsKey, api);

      // Deliveries go first: a send already running for a forgotten chat only fails on its next read.
      const dropChat = async (row: Row) => {
        queue.cancelJobs(row.id);
        host.store.run("DELETE FROM agents_deliveries WHERE agent_id = ?", row.id);
        host.store.run("DELETE FROM agents_agents WHERE id = ?", row.id);
        await agents.forget(row.id);
      };

      workspaces.onRetention(async (cutoff) => {
        // An open fork that has not started reads its parent's session on its first start.
        const old = host.store.all<Row>(
          `SELECT * FROM agents_agents AS parent WHERE closed = 1 AND closed_at < ?
             AND NOT EXISTS (SELECT 1 FROM agents_agents AS fork
               WHERE fork.forked_from = parent.id AND fork.closed = 0 AND fork.session_file IS NULL)`,
          cutoff,
        );
        let count = 0;
        for (const row of old) {
          try {
            for (const listener of chatDeleteListeners) listener(row.id);
            if (row.session_file) await removeInside(host.home.sessions, row.session_file);
            await dropChat(row);
            count++;
          } catch (error) {
            host.log.error("Retention could not delete a closed chat", {
              agent: row.id,
              error: String(error),
            });
          }
        }
        if (count > 0) host.log.info("Retention deleted closed chats", { count });
      });

      workspaces.beforeDeleteWorkspace(async (workspace) => {
        setWorkspaceWorking(workspace.id, undefined);
        const rows = host.store.all<Row>(
          "SELECT * FROM agents_agents WHERE workspace_id = ?",
          workspace.id,
        );
        for (const row of rows) await dropChat(row);
        await removeInside(host.home.sessions, join(host.home.sessions, workspace.id));
      });

      // Retention deletes an archived workspace's chats, so a new row would race it.
      const requireNotArchived = (workspace: Workspace) => {
        if (workspace.state === "archived") {
          throw new ApiError(
            409,
            "workspace_archived",
            "The workspace is archived; it cannot start a new chat",
          );
        }
      };

      const requireActive = (workspace: Workspace) => {
        if (workspace.state !== "active") {
          throw new ApiError(
            409,
            "workspace_not_active",
            `The workspace is ${workspace.state}; resume it first`,
          );
        }
      };

      /**
       * Turns the workspace's active worker chat into read-only history and stops it. A run in progress
       * is not cut off: the user stops or aborts it first.
       */
      const retireWorker = async (workspaceId: string): Promise<void> => {
        const current = activeWorker(workspaceId);
        if (!current) return;
        const { status } = agents.view(current.id);
        if (status === "busy" || status === "starting" || status === "waiting") {
          throw new ApiError(
            409,
            "worker_busy",
            "The orchestrator chat is working. Abort or stop it first, then switch chats.",
          );
        }
        host.store.run("UPDATE agents_agents SET active = 0 WHERE id = ?", current.id);
        await agents.setActive(current.id, false);
      };

      host.routes.get("/", (c) => {
        const workspaceId = c.req.query("workspaceId");
        const rows = workspaceId
          ? host.store.all<Row>(
              "SELECT * FROM agents_agents WHERE workspace_id = ? AND closed = 0",
              workspaceId,
            )
          : host.store.all<Row>("SELECT * FROM agents_agents WHERE closed = 0");
        return c.json({ agents: orderChats(rows.map((row) => agents.view(row.id))) });
      });

      /** The workspace's active worker chat; the first call for a workspace creates it. */
      host.routes.post("/", async (c) => {
        const request = parseJsonBody(
          CreateAgentRequest,
          await c.req.text(),
          "create agent request",
        );
        const { agent, created } = await ensureWorker(request.workspaceId, request.model);
        return c.json({ agent }, created ? 201 : 200);
      });

      /**
       * Starts a chat. A worker chat replaces the active one, which stops and stays readable. A side chat
       * starts empty, or with `fork` from a copy of the active worker chat's context.
       */
      host.routes.post("/chats", async (c) => {
        const request = parseJsonBody(CreateChatRequest, await c.req.text(), "create chat request");
        const workspace = workspaces.get(request.workspaceId);
        if (request.fork && request.kind !== "side")
          throw new ApiError(400, "bad_request", "Only a side chat can start from a fork");
        if (request.kind === "side" && workspace.planner)
          throw new ApiError(
            409,
            "planner_no_side_chats",
            "The planner workspace has no side chats; start a new planner chat instead",
          );
        requireActive(workspace);
        return inOrder(workspace.id, async () => {
          if (request.kind === "worker") {
            const row = newRow(
              workspace.id,
              "worker",
              null,
              request.model ?? null,
              workerRole(workspace),
            );
            await retireWorker(workspace.id);
            const agent = insert(row);
            workerChanged(agent);
            return c.json({ agent }, 201);
          }
          const worker = request.fork ? activeWorker(workspace.id) : null;
          if (request.fork && !worker?.session_file) {
            throw new ApiError(
              409,
              "nothing_to_fork",
              "The orchestrator chat has no messages yet, so there is no context to copy",
            );
          }
          return c.json({ agent: insert(newRow(workspace.id, "side", worker ?? null, null)) }, 201);
        });
      });

      /** Makes an older worker chat the active one. The current one stops first. */
      host.routes.post("/:id/activate", async (c) => {
        const target = agents.view(c.req.param("id"));
        if (target.kind !== "worker")
          throw new ApiError(
            409,
            "not_a_worker_chat",
            "Only an orchestrator chat can be made active",
          );
        if (agents.isClosed(target.id))
          throw new ApiError(409, "chat_closed", "This chat is closed");
        requireActive(workspaces.get(target.workspaceId));
        return inOrder(target.workspaceId, async () => {
          if (!agents.view(target.id).active) {
            await retireWorker(target.workspaceId);
            host.store.run("UPDATE agents_agents SET active = 1 WHERE id = ?", target.id);
            await agents.setActive(target.id, true);
            // Answers that came while it was inactive.
            host.jobs.wake(DELIVERY_JOB, target.id);
            workerChanged(agents.view(target.id));
          }
          return c.json({ agent: agents.view(target.id) });
        });
      });

      /**
       * Closes a chat for good. A chat that is working is not cut off: the user aborts or stops it first.
       * Closing the active worker chat leaves the workspace without one, so the page's next "get the worker" call
       * starts a fresh chat.
       */
      host.routes.post("/:id/close", async (c) => {
        const id = c.req.param("id");
        const target = agents.view(id);
        return inOrder(target.workspaceId, async () => {
          if (agents.isClosed(id)) return c.json({ ok: true });
          const { status } = agents.view(id);
          if (status === "busy" || status === "starting" || status === "waiting") {
            throw new ApiError(
              409,
              "chat_busy",
              "The chat is working. Abort or stop it first, then close it.",
            );
          }
          host.store.run(
            "UPDATE agents_agents SET active = 0, closed = 1, closed_at = ? WHERE id = ?",
            host.now(),
            id,
          );
          await agents.close(id);
          return c.json({ ok: true });
        });
      });

      host.routes.post("/:id/title", async (c) => {
        const request = parseJsonBody(RenameChatRequest, await c.req.text(), "rename request");
        const id = c.req.param("id");
        const title = request.title.replace(/\s+/g, " ").trim();
        if (!title) throw new ApiError(400, "bad_request", "A chat title needs some text");
        agents.rename(id, title);
        return c.json({ agent: agents.view(id) });
      });

      // Before "/:id", or "models" is read as an agent id.
      host.routes.get("/models", async (c) =>
        c.json(await withTiers(host.home.root, catalog, await agents.availableModels())),
      );

      host.routes.get("/model-servers", (c) => c.json(catalog.list()));
      host.routes.post("/model-servers", async (c) => {
        const config = parseJsonBody(
          TrustedModelServer,
          await c.req.text(),
          "trusted model server",
        );
        const models = await agents.probeModels(config.name).catch((error) => {
          if (error instanceof ApiError && error.status === 409) throw error;
          throw new ApiError(502, "models_unavailable", "Cannot check Pi provider names");
        });
        return c.json(await catalog.add(config, models), 201);
      });
      host.routes.delete("/model-servers/:name", (c) =>
        c.json(catalog.remove(c.req.param("name"))),
      );
      host.routes.post("/model-servers/:name/refresh", async (c) => {
        const { force } = parseJsonBody(
          RefreshModelServerRequest,
          await c.req.text(),
          "model refresh",
        );
        return c.json(await catalog.refresh(c.req.param("name"), force));
      });

      // Default models of the roles and subagent types, in Pi's own settings file. Before "/:id" too.
      const roleModels = async () => ({
        roles: await listRoleModels(
          agentDir,
          options.builtinAgentsDir ??
            (await findSubagentsRoot(agentDir).then((root) => root && join(root, "agents"))),
        ),
      });
      host.routes.get("/role-models", async (c) => c.json(await roleModels()));
      host.routes.put("/role-models/:role", async (c) => {
        const request = parseJsonBody(
          SetRoleModelRequest,
          await c.req.text(),
          "role model change (send only model, unset: true, or thinking: a level or null)",
        );
        const role = c.req.param("role");
        const entry = (await roleModels()).roles.find((entry) => entry.name === role);
        if (!entry) throw new ApiError(404, "unknown_role", `Unknown role: ${role}`);
        // Probe before joining the write queue unless the role gains a model while waiting.
        const needsModels =
          "model" in request || ("thinking" in request && request.thinking && entry.model?.trim());
        const models = needsModels ? await agents.availableModels() : undefined;
        await writeRoleModel(agentDir, role, request, async () =>
          models ? catalog.project(models) : agents.availableModels(),
        );
        return c.json(await roleModels());
      });

      host.routes.get("/:id", (c) => c.json({ agent: agents.view(c.req.param("id")) }));

      host.routes.post("/:id/prompt", async (c) => {
        const request = parseJsonBody(PromptRequest, await c.req.text(), "prompt");
        const images = checkPromptImages(request.images ?? [], imageLimits);
        if (request.message.trim() === "" && images.length === 0)
          throw new ApiError(400, "empty_prompt", "A message needs text or an image");
        const agent = agents.view(c.req.param("id"));
        // Start hooks immediately to revoke stale consent, but don't overtake a planner's file read.
        const preparing = Promise.allSettled(
          userPromptHooks.map((hook) => hook(agent, request.message)),
        );
        const results =
          agent.role === "planner"
            ? await inOrder(agent.workspaceId, () => preparing)
            : await preparing;
        const prepared = results.map((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
        // The hooks mark what they add as taken, so it commits with the delivery row (see `addPromptHook`). A prompt
        // also waits in the queue behind rows already there, so it cannot overtake them.
        const delivered = host.store.transaction(() => {
          // Pi runs a slash command without a model turn, so comments added to it would be lost.
          const extras = request.message.trim().startsWith("/")
            ? []
            : [
                ...prepared.flatMap((commit) => commit?.() ?? []),
                ...promptHooks.flatMap((hook) => hook(agent) ?? []),
              ];
          if (extras.length === 0 && !queue.hasPending(agent.id) && !admission?.durable(agent))
            return false;
          queue.add(agent.id, [request.message.trim(), ...extras].filter(Boolean).join("\n\n"), {
            whileBusy: request.whileBusy ?? "steer",
            images,
          });
          return true;
        });
        if (delivered) return c.json({ disposition: "queued" });
        const { disposition } = await agents.prompt(
          c.req.param("id"),
          request.message,
          request.whileBusy,
          images,
        );
        return c.json({ disposition });
      });

      /** An image block of the chat, by the ref that replaced its data in events and snapshots. */
      host.routes.get("/:id/images/:ref", async (c) => {
        const ref = c.req.param("ref");
        if (!REF.test(ref)) throw new ApiError(400, "bad_ref", "An image ref is 64 hex digits");
        const image = await agents.image(c.req.param("id"), ref);
        if (!image) throw new ApiError(404, "image_not_found", "This chat has no such image");
        // A ref names its bytes, so they never change.
        return c.body(
          new Uint8Array(image.bytes),
          200,
          imageHeaders(servableType(image.mimeType), "private, max-age=31536000, immutable"),
        );
      });

      /**
       * An image file the agent linked in a message: a path absolute or relative to the workspace folder, served only
       * from inside that folder or the workspace's artifacts folder.
       */
      host.routes.get("/:id/linked-image", async (c) => {
        const path = c.req.query("path");
        if (!path) throw new ApiError(400, "bad_path", "Give the image path as ?path=");
        const workspace = workspaces.get(agents.view(c.req.param("id")).workspaceId);
        const image = await readLinkedImage(
          path,
          workspace.path,
          [workspace.path, join(host.home.artifacts, "workspaces", workspace.id)],
          imageLimits.maxBytes,
        );
        // The agent may rewrite the file under the same name.
        return c.body(new Uint8Array(image.bytes), 200, imageHeaders(image.mimeType, "no-store"));
      });

      /** The user saw the agent's last reply, so Home stops showing it as waiting. */
      host.routes.post("/:id/seen", (c) => {
        agents.seen(c.req.param("id"));
        return c.json({ ok: true });
      });

      host.routes.post("/:id/abort", async (c) => {
        await agents.abort(c.req.param("id"));
        return c.json({ ok: true });
      });

      host.routes.post("/:id/stop", async (c) => {
        await agents.stop(c.req.param("id"));
        return c.json({ agent: agents.view(c.req.param("id")) });
      });

      host.routes.post("/:id/model", async (c) => {
        const request = parseJsonBody(SetModelRequest, await c.req.text(), "model request");
        const id = c.req.param("id");
        const model = await agents.setModel(id, request.provider, request.modelId);
        for (const listener of listeners) listener(id, "model");
        return c.json({ model });
      });

      host.routes.post("/:id/thinking", async (c) => {
        const request = parseJsonBody(SetThinkingRequest, await c.req.text(), "thinking request");
        await agents.setThinking(c.req.param("id"), request.level);
        return c.json({ ok: true });
      });

      host.routes.post("/:id/compact", async (c) => {
        await agents.compact(c.req.param("id"));
        return c.json({ ok: true });
      });

      host.routes.post("/:id/dialog", async (c) => {
        const answer = parseJsonBody(DialogAnswer, await c.req.text(), "dialog answer");
        if (
          answer.value === undefined &&
          answer.confirmed === undefined &&
          answer.cancelled !== true
        ) {
          throw new ApiError(400, "empty_answer", "Answer with value, confirmed, or cancelled");
        }
        agents.answerDialog(c.req.param("id"), answer);
        return c.json({ ok: true });
      });

      /** What a helper run did, asked of the agent's process. `?child=` picks one step. */
      host.routes.get("/:id/children/:runId/transcript", async (c) =>
        c.json({
          transcript: await agents.childTranscript(
            c.req.param("id"),
            c.req.param("runId"),
            c.req.query("child"),
          ),
        }),
      );

      host.routes.get("/:id/models", async (c) => {
        const list = await agents.models(c.req.param("id"));
        return c.json({ ...list, ...(await withTiers(host.home.root, catalog, list.models)) });
      });

      host.routes.get("/:id/commands", async (c) =>
        c.json({ commands: await agents.commands(c.req.param("id")) }),
      );
    },
  };
}

export const agentsModule = createAgentsModule();
