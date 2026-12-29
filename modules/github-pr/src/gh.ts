import { ApiError, type Exec } from "@pi-spore/module-api";
import {
  ChangeComparison,
  type PrCheck,
  type PrCheckState,
  type PrMergeable,
  type PrReview,
  type PullRequest,
  parse,
  stripAnsi,
} from "@pi-spore/shared";
import Type, { type Static, type TSchema } from "typebox";

/** How to run `gh`. Tests point it at a fake. */
export interface GhCommand {
  command: string;
  args: readonly string[];
}

const PR_FIELDS = [
  "number",
  "url",
  "title",
  "state",
  "isDraft",
  "headRefName",
  "baseRefName",
  "headRefOid",
  "reviewDecision",
  "mergeable",
  "statusCheckRollup",
].join(",");

/** A text field gh may leave out, send as null, or send empty. All three mean "none". */
const MaybeText = Type.Optional(Type.Union([Type.String(), Type.Null()]));
const text = (value: string | null | undefined) => (value ? value : undefined);

const CheckRun = Type.Object({
  __typename: Type.Literal("CheckRun"),
  name: Type.String(),
  status: Type.String(),
  conclusion: Type.String(),
  detailsUrl: MaybeText,
  workflowName: MaybeText,
});

const StatusContext = Type.Object({
  __typename: Type.Literal("StatusContext"),
  context: Type.String(),
  state: Type.String(),
  targetUrl: MaybeText,
});

/** `gh pr view --json` with PR_FIELDS. Other fields gh may add are ignored. */
const GhPullRequest = Type.Object({
  number: Type.Integer(),
  url: Type.String(),
  title: Type.String(),
  state: Type.Union([Type.Literal("OPEN"), Type.Literal("CLOSED"), Type.Literal("MERGED")]),
  isDraft: Type.Boolean(),
  headRefName: Type.String(),
  baseRefName: Type.String(),
  headRefOid: Type.String(),
  reviewDecision: Type.String(),
  mergeable: Type.String(),
  statusCheckRollup: Type.Array(Type.Union([CheckRun, StatusContext])),
});

const ConflictPr = Type.Object({
  number: Type.Integer(),
  url: Type.String(),
  state: Type.Literal("OPEN"),
  isCrossRepository: Type.Literal(false),
  baseRefName: Type.String(),
  headRefName: Type.String(),
  headRefOid: ChangeComparison.properties.from,
});

const TaskPr = Type.Object({
  ...GhPullRequest.properties,
  url: Type.String({ pattern: "^https://[^/\\s]+/[^/\\s]+/[^/\\s]+/pull/[1-9]\\d*$" }),
  isCrossRepository: Type.Literal(false),
  headRefOid: ChangeComparison.properties.from,
  baseRefOid: ChangeComparison.properties.from,
  body: Type.String(),
});

const ConflictRef = Type.Object({
  url: Type.String(),
  ref: Type.String(),
  object: Type.Object({ type: Type.Literal("commit"), sha: ChangeComparison.properties.from }),
});

const GhUser = Type.Union([
  Type.Null(),
  Type.Object({ login: Type.String(), type: Type.String() }),
]);

/** One page item of the REST comment and review lists, as far as pi-spore reads it. */
const GhComment = Type.Object({
  id: Type.Integer(),
  user: GhUser,
  body: Type.Union([Type.String(), Type.Null()]),
  html_url: Type.String(),
  path: Type.Optional(Type.String()),
  line: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  original_line: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
});

/** `gh api --paginate --slurp` wraps each page's array in an outer array. */
const GhPages = Type.Array(Type.Array(GhComment));

/** A review bot's comment, review, or line comment on the PR (they go to the worker). */
export interface BotComment {
  /** Unique across kinds, such as `review_comment:42`. */
  key: string;
  author: string;
  body: string;
  url: string;
  path?: string;
  line?: number;
}

const RUN_CONCLUSIONS: Record<string, PrCheckState> = {
  SUCCESS: "pass",
  FAILURE: "fail",
  TIMED_OUT: "fail",
  STARTUP_FAILURE: "fail",
  ACTION_REQUIRED: "fail",
  CANCELLED: "cancelled",
  SKIPPED: "skipped",
  NEUTRAL: "neutral",
  STALE: "neutral",
};

const STATUS_STATES: Record<string, PrCheckState> = {
  SUCCESS: "pass",
  FAILURE: "fail",
  ERROR: "fail",
  PENDING: "pending",
  EXPECTED: "pending",
};

const REVIEWS: Record<string, PrReview> = {
  "": "none",
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  REVIEW_REQUIRED: "review_required",
};

const MERGEABLE: Record<string, PrMergeable> = {
  MERGEABLE: "mergeable",
  CONFLICTING: "conflicting",
  UNKNOWN: "unknown",
};

/** Maps a value gh sent through a table; a value pi-spore does not know is an error, not a guess. */
function lookup<T>(table: Record<string, T>, value: string, what: string): T {
  const found = table[value];
  if (found === undefined) throw new Error(`gh sent an unknown ${what}: "${value}"`);
  return found;
}

function toPullRequest(pr: Static<typeof GhPullRequest>): PullRequest {
  const checks: PrCheck[] = pr.statusCheckRollup.map((check) => {
    if (check.__typename === "CheckRun") {
      const workflow = text(check.workflowName);
      const url = text(check.detailsUrl);
      return {
        name: check.name,
        ...(workflow ? { workflow } : {}),
        state:
          check.status === "COMPLETED"
            ? lookup(RUN_CONCLUSIONS, check.conclusion, "check conclusion")
            : "pending",
        ...(url ? { url } : {}),
      };
    }
    const url = text(check.targetUrl);
    return {
      name: check.context,
      state: lookup(STATUS_STATES, check.state, "status state"),
      ...(url ? { url } : {}),
    };
  });
  return {
    number: pr.number,
    url: pr.url,
    title: pr.title,
    state: pr.state === "OPEN" ? "open" : pr.state === "MERGED" ? "merged" : "closed",
    draft: pr.isDraft,
    line: pr.headRefName,
    base: pr.baseRefName,
    headId: pr.headRefOid,
    review: lookup(REVIEWS, pr.reviewDecision, "review decision"),
    mergeable: lookup(MERGEABLE, pr.mergeable, "mergeable state"),
    checks,
  };
}

/** The GitHub Actions job behind a check's link, for its log. */
export function jobIdOf(url: string | undefined): string | undefined {
  return url ? /\/actions\/runs\/\d+\/job\/(\d+)/.exec(url)?.[1] : undefined;
}

/** The end of a log, at most `lines` lines and `bytes` characters. */
export function tail(text: string, lines: number, chars: number): string {
  const kept = stripAnsi(text).trimEnd().split("\n").slice(-lines).join("\n");
  return kept.length > chars ? kept.slice(kept.length - chars) : kept;
}

/**
 * View or create PRs, read failed jobs and comments, and merge at an exact head from the merge route or approved watch.
 * Nothing here closes, enables auto-merge, deletes a branch, or pushes.
 */
export class Gh {
  constructor(
    private readonly exec: Exec,
    private readonly gh: GhCommand,
  ) {}

  private async run(cwd: string, args: readonly string[], timeoutMs = 60_000) {
    try {
      return await this.exec(this.gh.command, [...this.gh.args, ...args], {
        cwd,
        timeoutMs,
        env: {
          GH_PROMPT_DISABLED: "1",
          GH_NO_UPDATE_NOTIFIER: "1",
          NO_COLOR: "1",
          GH_PAGER: "cat",
        },
      });
    } catch (error) {
      throw new ApiError(
        422,
        "gh_failed",
        `gh ${args[0]} ${args[1] ?? ""}: ${(error as Error).message}`,
      );
    }
  }

  private async ok(cwd: string, args: readonly string[]): Promise<string> {
    const result = await this.run(cwd, args);
    if (result.code !== 0) {
      const message = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
      throw new ApiError(422, "gh_failed", `gh ${args.slice(0, 2).join(" ")}: ${message}`);
    }
    return result.stdout;
  }

  /** Reads gh's JSON output and checks it; either failing is a 422 that names the command. */
  private json<const S extends TSchema>(schema: S, text: string, what: string): Static<S> {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new ApiError(422, "gh_failed", `${what} is not JSON: ${text.slice(0, 200)}`);
    }
    try {
      return parse(schema, value, what);
    } catch (error) {
      throw new ApiError(422, "gh_failed", (error as Error).message);
    }
  }

  /** The PR of a number, URL, or branch; undefined when the branch has none. */
  async view(cwd: string, selector: string): Promise<PullRequest | undefined> {
    const result = await this.run(cwd, ["pr", "view", selector, "--json", PR_FIELDS]);
    if (result.code !== 0) {
      if (/no pull requests found/i.test(result.stderr)) return undefined;
      const message = result.stderr.trim() || `exit code ${result.code}`;
      throw new ApiError(422, "gh_failed", `gh pr view: ${message}`);
    }
    const pr = this.json(GhPullRequest, result.stdout, "gh pr view output");
    try {
      return toPullRequest(pr);
    } catch (error) {
      throw new ApiError(422, "gh_failed", (error as Error).message);
    }
  }

  async verifyRepository(cwd: string, repository: string) {
    const output = await this.ok(cwd, [
      "repo",
      "view",
      `github.com/${repository}`,
      "--json",
      "nameWithOwner,url",
    ]);
    const repo = this.json(
      Type.Object({ nameWithOwner: Type.String(), url: Type.String() }),
      output,
      "GitHub repository",
    );
    if (repo.nameWithOwner !== repository || repo.url !== `https://github.com/${repository}`)
      throw new ApiError(409, "repository_changed", "GitHub repository changed");
  }

  async taskNumbers(cwd: string, repository: string, line: string) {
    const output = await this.ok(cwd, [
      "pr",
      "list",
      `--repo=github.com/${repository}`,
      `--head=${line}`,
      "--state=all",
      "--limit=2",
      "--json",
      "number",
    ]);
    return this.json(
      Type.Array(Type.Object({ number: Type.Integer({ minimum: 1 }) })),
      output,
      "GitHub branch PRs",
    );
  }

  async taskView(cwd: string, repository: string, number: number) {
    const fields = Object.keys(TaskPr.properties).join(",");
    const output = await this.ok(cwd, [
      "pr",
      "view",
      String(number),
      `--repo=github.com/${repository}`,
      "--json",
      fields,
    ]);
    const pr = this.json(TaskPr, output, "GitHub task PR");
    if (
      pr.statusCheckRollup.some(
        (c) =>
          c.__typename === "CheckRun" &&
          !["COMPLETED", "IN_PROGRESS", "PENDING", "QUEUED", "REQUESTED", "WAITING"].includes(
            c.status,
          ),
      )
    )
      throw new ApiError(409, "unknown_check", "Unexpected task PR check status");
    return { pr: toPullRequest(pr), body: pr.body, baseOid: pr.baseRefOid };
  }

  async reviewState(cwd: string, repository: string, pr: PullRequest, baseOid: string) {
    const [owner, name] = repository.split("/");
    const query = `query($owner:String!, $name:String!, $number:Int!) {
      repository(owner:$owner,name:$name) { pullRequest(number:$number) {
        url headRefOid baseRefOid mergeStateStatus autoMergeRequest { enabledAt }
        timelineItems(first:1,itemTypes:[CLOSED_EVENT,REOPENED_EVENT]) { totalCount }
        reviewThreads(first:100) { nodes { isResolved } pageInfo { hasNextPage } }
        commits(last:1) { nodes { commit { oid statusCheckRollup { contexts(first:1) { totalCount } } } } }
      } }
    }`;
    const output = await this.ok(cwd, [
      "api",
      "graphql",
      "--hostname",
      "github.com",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${pr.number}`,
    ]);
    const count = Type.Object({ totalCount: Type.Integer({ minimum: 0 }) });
    const result = this.json(
      Type.Object({
        errors: Type.Optional(Type.Array(Type.Unknown(), { maxItems: 0 })),
        data: Type.Object({
          repository: Type.Object({
            pullRequest: Type.Object({
              url: Type.Literal(pr.url),
              headRefOid: Type.Literal(pr.headId),
              baseRefOid: Type.Literal(baseOid),
              mergeStateStatus: Type.String(),
              autoMergeRequest: Type.Null(),
              timelineItems: count,
              reviewThreads: Type.Object({
                nodes: Type.Array(Type.Object({ isResolved: Type.Boolean() })),
                pageInfo: Type.Object({ hasNextPage: Type.Literal(false) }),
              }),
              commits: Type.Object({
                nodes: Type.Tuple([
                  Type.Object({
                    commit: Type.Object({
                      oid: Type.Literal(pr.headId),
                      statusCheckRollup: Type.Union([
                        Type.Null(),
                        Type.Object({ contexts: count }),
                      ]),
                    }),
                  }),
                ]),
              }),
            }),
          }),
        }),
      }),
      output,
      "Task PR reviews",
    ).data.repository.pullRequest;
    if (result.timelineItems.totalCount) return "PR was closed or reopened";
    if (result.reviewThreads.nodes.some((thread) => !thread.isResolved))
      return "Unresolved review threads";
    if (
      (result.commits.nodes[0].commit.statusCheckRollup?.contexts.totalCount ?? 0) !==
      pr.checks.length
    )
      return "Incomplete check results";
    if (result.mergeStateStatus === "UNKNOWN") return "calculating";
    const pending = pr.checks.some((c) => c.state === "pending");
    if (result.mergeStateStatus === "UNSTABLE" && pending) return;
    if (result.mergeStateStatus === "BLOCKED" && (pr.review === "review_required" || pending))
      return;
    if (result.mergeStateStatus !== "CLEAN") return "GitHub has not confirmed clean mergeability";
  }

  private async conflictJson<const S extends TSchema>(cwd: string, args: string[], schema: S) {
    const what = `gh ${args[0]} conflict evidence`;
    try {
      return this.json(schema, await this.ok(cwd, args), what);
    } catch {
      throw new ApiError(422, "gh_failed", `Cannot verify ${what}`);
    }
  }

  async conflictPr(cwd: string, number: number) {
    const fields = Object.keys(ConflictPr.properties).join(",");
    return this.conflictJson(cwd, ["pr", "view", String(number), "--json", fields], ConflictPr);
  }

  async conflictBase(cwd: string, pr: Static<typeof ConflictPr>) {
    const [, host, owner, repo, number] =
      /^https:\/\/([a-z0-9.-]+)\/([\w-]+)\/([\w.-]+)\/pull\/(\d+)$/.exec(pr.url) ?? [];
    const parts = pr.baseRefName.split("/");
    if (
      !host ||
      host.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) ||
      repo === "." ||
      repo === ".." ||
      number !== String(pr.number) ||
      !pr.baseRefName.isWellFormed() ||
      parts.some((part) => !part || part.startsWith(".") || part.includes("\\"))
    )
      throw new ApiError(422, "gh_failed", "Cannot identify the PR repository and base");

    const root = `repos/${owner}/${repo}/git`;
    const branch = `heads/${parts.map(encodeURIComponent).join("/")}`;
    const ref = await this.conflictJson(
      cwd,
      ["api", "--method=GET", `--hostname=${host}`, `${root}/ref/${branch}`],
      ConflictRef,
    );
    const api = host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
    if (ref.url !== `${api}/${root}/refs/${branch}` || ref.ref !== `refs/heads/${pr.baseRefName}`)
      throw new ApiError(422, "gh_failed", "GitHub returned a different repository or ref");
    return ref.object.sha;
  }

  /** `--flag=value` keeps a title or body that starts with `-` a value. */
  async create(
    cwd: string,
    request: {
      line: string;
      base: string;
      title: string;
      body: string;
      draft: boolean;
      repository?: string;
    },
  ) {
    const output = await this.ok(cwd, [
      "pr",
      "create",
      ...(request.repository ? [`--repo=github.com/${request.repository}`] : []),
      `--base=${request.base}`,
      `--head=${request.line}`,
      `--title=${request.title}`,
      `--body=${request.body}`,
      ...(request.draft ? ["--draft"] : []),
    ]);
    const url = output.trim().split("\n").at(-1) ?? "";
    const number = Number(/^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/([1-9]\d*)$/.exec(url)?.[1]);
    if (!Number.isSafeInteger(number))
      throw new ApiError(422, "gh_failed", `gh pr create did not print a PR URL: ${output.trim()}`);
    return { number, url };
  }

  /** Merges with a merge commit if the PR head is still `headId`; the branch stays. */
  async merge(cwd: string, number: number, headId: string, repository?: string): Promise<void> {
    await this.ok(cwd, [
      "pr",
      "merge",
      String(number),
      "--merge",
      "--match-head-commit",
      headId,
      ...(repository ? [`--repo=github.com/${repository}`] : []),
    ]);
  }

  /** The failed steps' log of a job, or the reason it could not be read. */
  async failedLog(cwd: string, jobId: string): Promise<{ log?: string; error?: string }> {
    const result = await this.run(cwd, ["run", "view", "--job", jobId, "--log-failed"], 120_000);
    if (result.code !== 0) return { error: result.stderr.trim() || `exit code ${result.code}` };
    return { log: result.stdout };
  }

  /** Comments, reviews, and line comments on the PR by accounts GitHub marks as bots. */
  async botComments(cwd: string, number: number): Promise<BotComment[]> {
    const lists = [
      ["comment", `repos/{owner}/{repo}/issues/${number}/comments`],
      ["review", `repos/{owner}/{repo}/pulls/${number}/reviews`],
      ["review_comment", `repos/{owner}/{repo}/pulls/${number}/comments`],
    ] as const;
    const found: BotComment[] = [];
    for (const [kind, path] of lists) {
      const output = await this.ok(cwd, ["api", "--method=GET", "--paginate", "--slurp", path]);
      const pages = this.json(GhPages, output, `gh api ${kind}s output`);
      for (const item of pages.flat()) {
        const body = item.body?.trim() ?? "";
        if (item.user?.type !== "Bot" || body === "") continue;
        const line = item.line ?? item.original_line ?? undefined;
        found.push({
          key: `${kind}:${item.id}`,
          author: item.user.login,
          body,
          url: item.html_url,
          ...(item.path ? { path: item.path } : {}),
          ...(line ? { line } : {}),
        });
      }
    }
    return found;
  }
}
