import { ApiError, type Exec } from "@pi-spore/module-api";
import {
  type PrCheck,
  type PrMergeable,
  type PrReview,
  PublicationInspection,
  type PullRequest,
  parse,
  stripAnsi,
} from "@pi-spore/shared";
import Type, { type Static, type TSchema } from "typebox";
import { RUN_CONCLUSIONS, readinessFields, STATUS_STATES } from "./readiness.js";

/** How to run `gh`. Tests point it at a fake. */
export interface GhCommand {
  command: string;
  args: readonly string[];
}

export interface PrView {
  pr: PullRequest;
  mergeOid: string | null;
}

const targetQuery = (
  assess?: number,
) => `query($owner:String!, $name:String!, $base:String!, $head:String!, $line:String!) {
  repository(owner:$owner, name:$name) {
    url
    base:ref(qualifiedName:$base) { name target { oid } }
    head:ref(qualifiedName:$head) { name target { oid } }
    pullRequests(first:1, headRefName:$line, states:[OPEN,CLOSED,MERGED]) {
      totalCount
      nodes {
        number url title body state baseRefName headRefName headRefOid headRepository { url }
        timelineItems(first:1, itemTypes:[CLOSED_EVENT,REOPENED_EVENT,BASE_REF_CHANGED_EVENT,HEAD_REF_FORCE_PUSHED_EVENT]) { totalCount }
        ${assess === undefined ? "" : readinessFields(assess)}
      }
    }
  }
}`;

const baseTarget = {
  url: Type.String(),
  base: Type.Object({
    name: Type.String(),
    target: Type.Object({ oid: PublicationInspection.properties.baseId }),
  }),
};
const BaseResponse = Type.Object({
  errors: Type.Optional(Type.Array(Type.Unknown(), { maxItems: 0 })),
  data: Type.Object({ repository: Type.Object(baseTarget) }),
});
const TargetResponse = Type.Object({
  errors: Type.Optional(Type.Array(Type.Unknown(), { maxItems: 0 })),
  data: Type.Object({
    repository: Type.Object({
      ...baseTarget,
      head: Type.Union([
        Type.Null(),
        Type.Object({ name: Type.String(), target: Type.Object({ oid: Type.String() }) }),
      ]),
      pullRequests: Type.Object({
        totalCount: Type.Integer({ minimum: 0 }),
        nodes: Type.Array(
          Type.Object({
            number: Type.Integer(),
            url: Type.String(),
            title: Type.String(),
            body: Type.String(),
            state: Type.String(),
            baseRefName: Type.String(),
            headRefName: Type.String(),
            headRefOid: Type.String(),
            headRepository: Type.Object({ url: Type.String() }),
            timelineItems: Type.Object({ totalCount: Type.Integer({ minimum: 0 }) }),
          }),
        ),
      }),
    }),
  }),
});

const PR_FIELDS = [
  "number",
  "url",
  "title",
  "state",
  "isDraft",
  "headRefName",
  "baseRefName",
  "headRefOid",
  "mergeCommit",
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
  mergeCommit: Type.Optional(
    Type.Union([
      Type.Null(),
      Type.Object({ oid: Type.String({ pattern: "^(?!0{40}$)[0-9a-f]{40}$" }) }),
    ]),
  ),
  reviewDecision: Type.String(),
  mergeable: Type.String(),
  statusCheckRollup: Type.Array(Type.Union([CheckRun, StatusContext])),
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
 * Query targets and PR history with GraphQL, view or create PRs (explicit repo for delegated publication),
 * read failed jobs and comments, and merge at an exact head from the merge route or approved watch.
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

  private queryTarget(cwd: string, repository: string, base: string, query: string, line?: string) {
    const [, owner, name] = repository.split("/");
    return this.ok(cwd, [
      "api",
      "--hostname",
      "github.com",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-f",
      `base=refs/heads/${base}`,
      ...(line ? ["-f", `head=refs/heads/${line}`, "-f", `line=${line}`] : []),
    ]);
  }

  async verifyBase(cwd: string, repository: string, base: string) {
    const output = await this.queryTarget(
      cwd,
      repository,
      base,
      `query($owner:String!, $name:String!, $base:String!) {
        repository(owner:$owner, name:$name) { url base:ref(qualifiedName:$base) { name target { oid } } }
      }`,
    );
    const target = this.json(BaseResponse, output, "GitHub base").data.repository;
    return target.url === `https://${repository}` && target.base.name === base;
  }

  async verifyTarget(
    cwd: string,
    proposal:
      | PublicationInspection
      | { repository: string; base: string; line: string; baseId: string; opening: true }
      | { repository: string; base: string; line: string; assess: true },
    prior?: string,
    number?: number,
  ) {
    const { repository, base, line } = proposal;
    const inspection = "assess" in proposal ? undefined : proposal;
    const invalid = () =>
      new ApiError(
        409,
        "publication_target",
        "Cannot verify the approved GitHub repository, base commit and branch history",
      );
    let target: Static<typeof TargetResponse>["data"]["repository"];
    try {
      const output = await this.queryTarget(
        cwd,
        repository,
        base,
        targetQuery(inspection ? undefined : number),
        line,
      );
      target = this.json(TargetResponse, output, "GitHub target").data.repository;
    } catch {
      throw invalid();
    }
    if (
      target.url !== `https://${repository}` ||
      target.base.name !== base ||
      (inspection && target.base.target.oid !== inspection.baseId)
    )
      throw invalid();
    const { nodes, totalCount } = target.pullRequests;
    const [pr] = nodes;
    const count = number === undefined ? 0 : 1;
    const merged = !inspection && pr?.state === "MERGED";
    if (
      (target.head && target.head.name !== line) ||
      (!merged && target.head?.target.oid !== prior) ||
      totalCount !== count ||
      nodes.length !== count ||
      (pr &&
        (pr.number !== number ||
          pr.url !== `${target.url}/pull/${number}` ||
          (inspection &&
            ("opening" in inspection ||
              pr.title !== inspection.title ||
              pr.body !== inspection.body ||
              pr.state !== "OPEN")) ||
          pr.baseRefName !== base ||
          pr.headRepository.url !== target.url ||
          pr.headRefName !== line ||
          pr.headRefOid !== prior ||
          pr.timelineItems.totalCount !== 0))
    )
      throw new ApiError(
        409,
        "publication_conflict",
        "The GitHub branch or pull request history conflicts with this publication",
      );
    return { pr, baseId: target.base.target.oid };
  }

  /** The PR of a number, URL, or branch; undefined when the branch has none. */
  async view(cwd: string, selector: string, repository?: string): Promise<PrView | undefined> {
    const result = await this.run(cwd, [
      "pr",
      "view",
      selector,
      "--json",
      PR_FIELDS,
      ...(repository ? [`--repo=${repository}`] : []),
    ]);
    if (result.code !== 0) {
      if (/no pull requests found/i.test(result.stderr)) return undefined;
      const message = result.stderr.trim() || `exit code ${result.code}`;
      throw new ApiError(422, "gh_failed", `gh pr view: ${message}`);
    }
    const pr = this.json(GhPullRequest, result.stdout, "gh pr view output");
    try {
      return {
        pr: toPullRequest(pr),
        mergeOid: pr.state === "MERGED" ? (pr.mergeCommit?.oid ?? null) : null,
      };
    } catch (error) {
      throw new ApiError(422, "gh_failed", (error as Error).message);
    }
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
      ...(request.repository ? [`--repo=${request.repository}`] : []),
      `--base=${request.base}`,
      `--head=${request.line}`,
      `--title=${request.title}`,
      `--body=${request.body}`,
      ...(request.draft ? ["--draft"] : []),
    ]);
    const url = output.trim().split("\n").at(-1) ?? "";
    const number = Number(/^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/([1-9]\d*)$/.exec(url)?.[1]);
    if (
      request.repository &&
      (output.trim() !== url || url !== `https://${request.repository}/pull/${number}`)
    )
      throw new ApiError(422, "gh_failed", "Cannot confirm publication identity");
    if (!Number.isSafeInteger(number))
      throw new ApiError(422, "gh_failed", `gh pr create did not print a PR URL: ${output.trim()}`);
    return { number, url };
  }

  /** Merges with a merge commit if the PR head is still `headId`; the branch stays. */
  async merge(
    cwd: string,
    number: number,
    headId: string,
    delegated?: { repository: string; submit(): void },
  ): Promise<void> {
    const args = ["pr", "merge", String(number), "--merge", "--match-head-commit", headId];
    if (delegated) {
      args.push(`--repo=${delegated.repository}`);
      delegated.submit();
    }
    await this.ok(cwd, args);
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
