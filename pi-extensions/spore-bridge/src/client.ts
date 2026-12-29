import Type, { type Static, type TSchema } from "typebox";
import { Check, Errors } from "typebox/value";

/** The roles of a pipeline's stage agents. `PI_SPORE_STAGE_ROLE` holds one of them. */
const STAGE_ROLES = ["worker", "reviewer", "adversarial-reviewer"] as const;
export type StageRole = (typeof STAGE_ROLES)[number];

/** `PI_SPORE_RUN_ROLE`: the coordinator of a run, or an agent in one of its lanes. */
const RUN_ROLES = ["coordinator", "lane"] as const;

/** How the extension finds the server: set by pi-spore on every agent process. */
export interface BridgeEnv {
  url: string;
  token: string;
  /** The server owns foreground cleanup when prompt cancellation also revokes the token. */
  serverCancelsForeground?: true;
  /** The pi-spore server's own pid, so the bash guard can refuse to stop it. */
  serverPid: number;
  /**
   * `side`: a read-only side chat. `planner`: a chat that plans one project as kanban cards. `stage`: a pipeline
   * stage agent. Each gets its own rules.
   */
  chatKind: "worker" | "side" | "planner" | "stage";
  /** Set exactly when `chatKind` is `stage`. */
  stageRole?: StageRole;
  /** Set in a run's chats: the coordinator, or an agent in one of its lanes. */
  runRole?: (typeof RUN_ROLES)[number];
  /** Set exactly when `runRole` is: the run's id. */
  runId?: string;
  /**
   * Set in a helper that pi-subagents started from this chat. Its background runner sets `PI_SUBAGENT_CHILD=1`; a
   * foreground child gets `PI_SUBAGENT_EXTENSION_BINDINGS` while it loads. This flag limits the extension's
   * tools and prompt guidance. Bridge requests with the inherited token authenticate as the parent chat.
   */
  helper?: true;
}

/**
 * Reads `PI_SPORE_URL`, `PI_SPORE_TOKEN`, `PI_SPORE_SERVER_PID`, `PI_SPORE_CHAT_KIND`, for a stage
 * `PI_SPORE_STAGE_ROLE`, and in a run `PI_SPORE_RUN_ROLE` and `PI_SPORE_RUN_ID`, or names what is missing or wrong.
 */
export function bridgeEnv(env: Readonly<Record<string, string | undefined>>): BridgeEnv {
  const url = env.PI_SPORE_URL;
  const token = env.PI_SPORE_TOKEN;
  if (!url)
    throw new Error("spore-bridge runs only inside pi-spore agents: PI_SPORE_URL is not set");
  if (!token)
    throw new Error("spore-bridge runs only inside pi-spore agents: PI_SPORE_TOKEN is not set");
  const serverPid = Number(env.PI_SPORE_SERVER_PID);
  if (!/^[1-9][0-9]*$/.test(env.PI_SPORE_SERVER_PID ?? "") || !Number.isSafeInteger(serverPid))
    throw new Error(
      `spore-bridge: PI_SPORE_SERVER_PID must be a positive integer, not "${env.PI_SPORE_SERVER_PID ?? ""}"`,
    );
  const kind = env.PI_SPORE_CHAT_KIND ?? "worker";
  const runRole = RUN_ROLES.find((candidate) => candidate === env.PI_SPORE_RUN_ROLE);
  if (env.PI_SPORE_RUN_ROLE !== undefined && !runRole)
    throw new Error(
      `spore-bridge: PI_SPORE_RUN_ROLE must be ${RUN_ROLES.join(" or ")}, not "${env.PI_SPORE_RUN_ROLE}"`,
    );
  const runId = env.PI_SPORE_RUN_ID;
  if (runRole && !runId)
    throw new Error(
      `spore-bridge: PI_SPORE_RUN_ROLE is ${runRole}, but PI_SPORE_RUN_ID is not set`,
    );
  const helper = env.PI_SUBAGENT_CHILD === "1" || env.PI_SUBAGENT_EXTENSION_BINDINGS !== undefined;
  const base = {
    url: url.replace(/\/+$/, ""),
    token,
    serverPid,
    ...(runRole && runId ? { runRole, runId } : {}),
    ...(helper ? { helper: true as const } : {}),
  };
  if (kind === "worker" || kind === "side" || kind === "planner")
    return { ...base, chatKind: kind };
  if (kind !== "stage")
    throw new Error(
      `spore-bridge: PI_SPORE_CHAT_KIND must be worker, side, planner, or stage, not "${kind}"`,
    );
  const role = STAGE_ROLES.find((candidate) => candidate === env.PI_SPORE_STAGE_ROLE);
  if (!role)
    throw new Error(
      `spore-bridge: PI_SPORE_STAGE_ROLE must be ${STAGE_ROLES.join(", ")} for a stage, not "${env.PI_SPORE_STAGE_ROLE ?? ""}"`,
    );
  return { ...base, chatKind: kind, stageRole: role };
}

export const RunStatus = Type.Union([
  Type.Literal("queued"),
  Type.Literal("running"),
  Type.Literal("succeeded"),
  Type.Literal("failed"),
  Type.Literal("cancelled"),
  Type.Literal("interrupted"),
]);

export const Run = Type.Object({
  id: Type.String(),
  action: Type.String(),
  status: RunStatus,
  logPath: Type.String(),
  exitCode: Type.Optional(Type.Integer()),
  signal: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});
export type Run = Static<typeof Run>;

export const RunAnswer = Type.Object({ run: Run });
export const LogAnswer = Type.Object({
  run: Run,
  text: Type.String(),
  truncated: Type.Boolean(),
});
export const QuestionAnswer = Type.Object({ question: Type.Object({ id: Type.String() }) });

const ErrorBody = Type.Object({
  error: Type.Object({ code: Type.String(), message: Type.String() }),
});

/** An error the model should read: what failed and what the server said. */
export class BridgeError extends Error {
  override name = "BridgeError";
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Calls the bridge routes (`/api/bridge/...`) with the agent's token. */
export class BridgeClient {
  constructor(
    private readonly env: BridgeEnv,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get serverCancelsForeground() {
    return this.env.serverCancelsForeground;
  }

  /**
   * GET, or POST with a JSON body. A POST with `receipt` sends it as the Idempotency-Key, so a replayed tool call
   * gets the first answer.
   */
  async call<const S extends TSchema>(
    schema: S,
    path: string,
    options: { body?: unknown; receipt?: string; signal?: AbortSignal; evidenceKey?: string } = {},
  ): Promise<Static<S>> {
    const post = options.body !== undefined;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.env.url}/api/bridge/${path}`, {
        method: post ? "POST" : "GET",
        redirect: "error",
        headers: {
          authorization: `Bearer ${this.env.token}`,
          ...(post ? { "content-type": "application/json" } : {}),
          ...(options.receipt ? { "idempotency-key": options.receipt } : {}),
          ...(options.evidenceKey ? { "x-spore-evidence": options.evidenceKey } : {}),
        },
        ...(post ? { body: JSON.stringify(options.body) } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new BridgeError(
        `The pi-spore server at ${this.env.url} did not answer: ${(error as Error).message}`,
      );
    }
    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      throw new BridgeError(`pi-spore sent a non-JSON answer (${response.status}) to ${path}`);
    }
    if (!response.ok) {
      const error = Check(ErrorBody, body) ? body.error : undefined;
      const detail = error ? `${error.message} (${error.code})` : text;
      throw new BridgeError(`pi-spore refused ${path}: ${detail}`, error?.code);
    }
    if (!Check(schema, body)) {
      const why = Errors(schema, body)
        .slice(0, 3)
        .map((error) => `${error.instancePath || "/"}: ${error.message}`)
        .join("; ");
      throw new BridgeError(`pi-spore sent an unexpected answer to ${path}: ${why}`);
    }
    return body;
  }
}
