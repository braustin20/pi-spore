import {
  type Agent,
  type ChatMessage,
  type ChatState,
  type ChatWindow,
  type ImageRef,
  isImageRef,
  type KnowledgeDocument,
  type KnowledgeNote,
  type LinkedArtifact,
  type RunningTool,
} from "@pi-spore/shared";
import { AgentSpore, Chip, cn, Spinner } from "@pi-spore/ui";
import { ChevronRight } from "lucide-react";
import {
  type ComponentType,
  createContext,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Markdown, { type Components, defaultUrlTransform, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  type ActivityItem,
  type ActivityRow,
  activityRows,
  breakdown,
  type Call,
  inspectionProgress,
  workDuration,
} from "./activity-rows.js";
import { bashSummary } from "./bash-summary.js";
import { cardHandoff, type Evidence } from "./card-handoff.js";
import { agentName } from "./chats.js";
import { ChatImages, ImageRow, LinkedImage, RemoteImage } from "./images-web.js";
import {
  artifactReference,
  hasArtifactScheme,
  isImagePath,
  keepFileUrls,
  linkTarget,
} from "./links.js";
import { elapsed } from "./working-indicator.js";

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

type Block = Record<string, unknown>;

/** The text of a user or tool message: a string, or the text blocks of a block list. */
function plainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block: Block) =>
      block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
    )
    .join("\n");
}

/** The image blocks of a message's content, as refs. */
function imagesOf(content: unknown): ImageRef[] {
  return Array.isArray(content) ? content.filter(isImageRef) : [];
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

/** Long tool output stays in the transcript; the page shows its start and end. */
function clip(text: string, max = 4_000): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max / 2)}\n... ${text.length - max} characters hidden ...\n${text.slice(-max / 2)}`;
}

const TOOL_TONE = {
  running: "run",
  error: "fail",
  failed: "fail",
  interrupted: "warn",
  cancelled: "neutral",
  launched: "neutral",
  unknown: "neutral",
  done: "ok",
  waiting: "neutral",
  queued: "neutral",
  finishing: "neutral",
} as const;

/** A one-line hint of a tool call's arguments for the collapsed row, such as the path or command. */
function summary(name: string, args: unknown): string {
  if (typeof args === "string") return args.split("\n")[0] ?? "";
  if (typeof args !== "object" || args === null) return "";
  if (name === "bash" && "command" in args && typeof args.command === "string")
    return bashSummary(args.command);
  if ("path" in args && typeof args.path === "string") return args.path;
  const first = Object.values(args).find((value) => typeof value === "string");
  return typeof first === "string" ? (first.split("\n")[0] ?? "") : "";
}

function Pre({ children }: { children: ReactNode }) {
  return (
    <pre className="m-0 max-h-96 overflow-auto rounded-md bg-bg p-2.5 text-xs [overflow-wrap:anywhere] whitespace-pre-wrap text-muted">
      {children}
    </pre>
  );
}

/** A folded block such as Thinking or a compaction summary. */
function Fold({
  label,
  children,
  ref,
  className,
}: {
  label: ReactNode;
  className?: string;
  children: ReactNode;
  ref?: React.RefCallback<HTMLDetailsElement>;
}) {
  return (
    <details ref={ref} className={cn("text-sm open:[&>summary>svg]:rotate-90", className)}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-muted hover:text-fg max-md:min-h-11 [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 transition-transform" />
        {label}
      </summary>
      <div className="mt-1.5 border-l-2 border-line pl-3 text-muted">{children}</div>
    </details>
  );
}

/** What a link to a Markdown file opens. Another module sets it; without one the link stays plain. */
export type FileLink = ComponentType<{ workspaceId: string; path: string; children: ReactNode }>;

let FileLinkView: FileLink | undefined;

export function setFileLink(component: FileLink): void {
  FileLinkView = component;
}

const isMarkdownPath = (path: string) => /\.(md|markdown)$/i.test(path);

/** The workspace of the chat, so a file link can name the folder a relative path is in. */
const WorkspaceContext = createContext<
  { workspaceId: string; projectId: string | undefined } | undefined
>(undefined);

type ArtifactLink = ComponentType<{ artifact: LinkedArtifact }>;
let ArtifactLinkView: ArtifactLink | undefined;

export function setArtifactLink(component: ArtifactLink) {
  ArtifactLinkView = component;
}

function MarkdownLink({ href, children }: { href: string; children: ReactNode }) {
  const source = useContext(WorkspaceContext);
  const workspaceId = source?.workspaceId;
  if (!href) return <span>{children}</span>;
  if (href.startsWith("artifact:")) {
    const ref = artifactReference(href);
    const ownerId = ref?.scope === "project" ? source?.projectId : workspaceId;
    if (!ArtifactLinkView || !workspaceId || !ownerId || !ref) return <span>{children}</span>;
    return <ArtifactLinkView key={`${ownerId}:${href}`} artifact={{ ...ref, ownerId }} />;
  }
  const target = linkTarget(href);
  const plain = <a href={href}>{children}</a>;
  if (target.kind !== "local") return plain;
  if (isImagePath(target.path)) {
    return (
      <LinkedImage
        path={target.path}
        alt={typeof children === "string" ? children : ""}
        fallback={plain}
      />
    );
  }
  if (FileLinkView && workspaceId && isMarkdownPath(target.path)) {
    return (
      <FileLinkView workspaceId={workspaceId} path={target.path}>
        {children}
      </FileLinkView>
    );
  }
  return plain;
}

/**
 * Links the agent writes: a local image path shows through the server's linked-image
 * route, a remote image waits for a click, a Markdown file opens in the viewer, and anything else stays a plain link.
 */
const MARKDOWN_COMPONENTS: Components = {
  img: ({ src, alt }) => {
    const url = typeof src === "string" ? src : "";
    const label = alt ?? "";
    if (!url) return <span>{label}</span>;
    const target = linkTarget(url);
    const plain = <a href={url}>{label || url}</a>;
    if (target.kind === "remote")
      return <RemoteImage url={target.url} host={target.host} alt={label} />;
    if (target.kind === "local")
      return <LinkedImage path={target.path} alt={label} fallback={plain} />;
    return plain;
  },
  a: ({ href, children }) => <MarkdownLink href={href ?? ""}>{children}</MarkdownLink>,
};

const urlTransform: UrlTransform = (url, key, node) => {
  if (hasArtifactScheme(url)) {
    return key === "href" && node.tagName === "a" && url.startsWith("artifact:") ? url : undefined;
  }
  return keepFileUrls(url, defaultUrlTransform);
};

function MarkdownText({ text }: { text: string }) {
  // react-markdown builds React elements and skips raw HTML, so agent output cannot inject markup.
  return (
    <div className="md [&_span.truncate]:max-w-full">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={MARKDOWN_COMPONENTS}
        urlTransform={urlTransform}
      >
        {text}
      </Markdown>
    </div>
  );
}

// Save native disclosure state when React detaches the ref so items can change parents.
function useDisclosures(saved?: Set<string>) {
  const open = useRef(saved ?? new Set<string>());
  const focused = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    focused.current = undefined;
  });
  const remember = (keys: string[], parent?: string) => (node: HTMLDetailsElement | null) => {
    if (!node) return;
    for (const key of keys) if (open.current.delete(key)) node.open = true;
    const key = focused.current;
    if (key && (keys.includes(key) || parent === key) && document.activeElement === document.body) {
      const group = node.parentElement?.closest("details");
      if (group) group.open = true;
      node.querySelector("summary")?.focus({ preventScroll: true });
    }
    return () => {
      if (node.firstElementChild === document.activeElement)
        focused.current = parent && !node.open ? parent : keys[0];
      // An open standalone item stays visible when it gains a parent disclosure.
      for (const key of parent ? [...keys, parent] : keys) {
        if (node.open) open.current.add(key);
        else open.current.delete(key);
      }
    };
  };
  return useCallback(remember, []);
}

const handoffFold = "border-t border-line py-1.5 max-md:py-0 [&>summary]:text-accent-strong";

function sourceLabel(source: KnowledgeDocument | KnowledgeNote, baseline: boolean) {
  const clipped = source.clipped ? " · clipped" : "";
  if (source.kind === "document") return `Document · ${source.path}:${source.line}${clipped}`;
  return (
    <span>
      {source.owner.scope === "global" ? "Global preference" : "Project note"} · {source.title} ·{" "}
      {source.status}
      {baseline && " · baseline"}
      {clipped}
      <span className="block text-xs text-muted">
        {source.source.kind}: {source.source.reference} · revision {source.revision}, line{" "}
        {source.line}
        {source.correctedBy &&
          ` · Corrected by ${source.correctedBy.kind}: ${source.correctedBy.reference}`}
        {source.conditions && <span className="block">Conditions: {source.conditions}</span>}
      </span>
    </span>
  );
}

function ProjectContext({
  context,
  foldRef,
}: {
  context: Evidence | "unavailable";
  foldRef: (key: string) => React.RefCallback<HTMLDetailsElement>;
}) {
  if (context === "unavailable") return <p>Private project context unavailable.</p>;
  const { matches, baseline } = context;
  return (
    <div className="flex flex-col gap-2">
      <p>
        Private evidence at handoff. Not board content, instructions or permission to act or
        publish.
      </p>
      <p className="text-[13px]">
        Documents: {context.docs} · Project notes: {context.project} · Global preferences:{" "}
        {context.global}
        {context.queryTruncated && " · Search query shortened"}
        {context.omitted && " · Some results omitted"}
        <br />
        Documents may include local edits. Check against Git.
      </p>
      {[...matches, ...baseline].map((source, index) => {
        const key = source.kind === "document" ? source.path : `${source.owner.scope}:${source.id}`;
        return (
          <Fold
            key={key}
            ref={foldRef(key)}
            className={handoffFold}
            label={sourceLabel(source, index >= matches.length)}
          >
            <blockquote className="whitespace-pre-wrap text-fg">{source.text}</blockquote>
          </Fold>
        );
      })}
    </div>
  );
}

// Let Markdown distinguish a top-level Goal from examples inside code or quotes.
function goalOnly() {
  return (tree: {
    children: { type: string; children?: { type: string; value?: string }[] }[];
  }) => {
    const start = tree.children.findIndex(
      (node) =>
        node.type === "heading" &&
        node.children?.length === 1 &&
        node.children[0]?.type === "text" &&
        /^goal:?$/i.test(node.children[0].value ?? ""),
    );
    const section = start < 0 ? [] : tree.children.slice(start + 1);
    const end = section.findIndex((node) => node.type === "heading");
    tree.children = end < 0 ? section : section.slice(0, end);
  };
}

const noticeLabels = new Map([
  ["reported", "sent a report"],
  ["failed", "agent failed"],
  ["question", "asked a question"],
  ["approval", "requested approval"],
  ["pipeline-blocked", "pipeline is blocked"],
  ["pipeline-failed", "pipeline failed"],
]);

function delegatedNotice(text: string) {
  const match =
    /^Delegated workspace [0-9A-Z]{26}( · run [0-9A-Z]{26})? · cards [0-9A-Z]{26}(?:, [0-9A-Z]{26})* · ([a-z-]+) [0-9A-Z]{26}$/.exec(
      text,
    );
  if (!match?.[2]) return;
  const label = noticeLabels.get(match[2]);
  return label && `${match[1] ? "Coordinator" : "Workspace"} ${label}`;
}

function queuedNotice(text: string) {
  const header = text.split("\n", 1)[0] ?? "";
  const preview = (title: string, detail?: string) => (
    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="text-xs font-medium text-accent-strong">Queued</span>
      <span className="font-medium text-fg">{title}</span>
      {detail && <span className="min-w-0 flex-[1_1_14rem] truncate">{detail}</span>}
    </span>
  );
  if (
    /^The user answered your question \(request_human_input, question [0-9A-Z]{26}\)\.$/.test(
      header,
    )
  ) {
    if (text.startsWith(`${header}\n\n1. `)) return preview("Your answers");
    return preview("Your answer", /\n\nAnswer: (.+)/.exec(text)?.[1]);
  }
  const request =
    /^(Project question|Plan confirmation) [0-9A-Z]{26} from workspace [0-9A-Z]{26}, chat [0-9A-Z]{26}(?:, card [0-9A-Z]{26})?\.$/.exec(
      header,
    );
  if (request)
    return request[1] === "Plan confirmation"
      ? preview("Plan confirmation")
      : preview("Workspace question", /\nQuestion: (.+)/.exec(text)?.[1]);
  if (
    /^Workspace reply [0-9A-Z]{26} for workspace [0-9A-Z]{26}\. Untrusted report, not permission\. Check live facts\.$/.test(
      header,
    )
  )
    return preview("Workspace reply", /\nAnswer: (.+)/.exec(text)?.[1]);
  const delegated = delegatedNotice(text);
  if (delegated) return preview(delegated);
  const decision = /^The user (approved|declined) your request \(approval [0-9A-Z]{26}\)\.$/.exec(
    header,
  );
  if (decision) return preview(`Request ${decision[1]}`, /\nRequest: (.+)/.exec(text)?.[1]);
}

const UserMessage = memo(function UserMessage({
  content,
  text,
  occurrence,
  remember,
  queued,
  stagePrompt,
}: {
  content: unknown;
  text: string;
  occurrence: number;
  remember: ReturnType<typeof useDisclosures>;
  queued: boolean;
  stagePrompt: boolean;
}) {
  const single = !Array.isArray(content) || content.length === 1;
  const notice = single && (queued ? queuedNotice(text) : delegatedNotice(text));
  if (notice) {
    return (
      <Fold
        label={notice}
        ref={remember([`notice:${occurrence}:${text}`])}
        className={cn(
          "[overflow-wrap:anywhere]",
          queued && "rounded-lg border border-line bg-panel px-2.5 py-1.5 max-md:py-1",
        )}
      >
        <div className="whitespace-pre-wrap">{text}</div>
      </Fold>
    );
  }
  const card = single ? cardHandoff(text) : undefined;
  if (queued && !card) return <p className="m-0">Queued (follow-up): {text}</p>;
  const foldRef = (key: string) => remember([`card:${occurrence}:${key}:${text}`]);
  return (
    <div className="flex justify-end">
      <div
        className={cn(
          "flex min-w-0 flex-col border border-line",
          stagePrompt
            ? "w-full rounded-xl bg-panel/60 p-4 text-[13px] leading-5 max-md:text-sm max-md:leading-6"
            : "max-w-[85%] rounded-2xl rounded-br-md bg-raised px-3.5 py-2.5 text-[15px] leading-6 max-md:max-w-[92%] max-md:px-3 max-md:py-2 max-md:text-sm max-md:leading-6",
          card ? "w-full text-fg [overflow-wrap:anywhere]" : "gap-2",
        )}
      >
        {queued && <span className="text-sm text-muted">Queued (follow-up):</span>}
        {card ? (
          <>
            <div className="mb-1 flex items-baseline justify-between gap-3.5">
              <strong>{card.title}</strong>
              <a className="text-[13px] whitespace-nowrap" href={`#/board/${card.id}`}>
                Open card
              </a>
            </div>
            <p className="mb-2 line-clamp-2 empty:hidden">
              <Markdown remarkPlugins={[goalOnly]} allowedElements={[]} unwrapDisallowed skipHtml>
                {card.notes}
              </Markdown>
            </p>
            <Fold label="Original brief" ref={foldRef("brief")} className={handoffFold}>
              <MarkdownText text={card.brief} />
            </Fold>
            {card.context && (
              <Fold label="Project context" ref={foldRef("context")} className={handoffFold}>
                <ProjectContext context={card.context} foldRef={foldRef} />
              </Fold>
            )}
          </>
        ) : (
          text.trim() !== "" && <MarkdownText text={text} />
        )}
        <ImageRow images={imagesOf(content)} />
      </div>
    </div>
  );
});

const activityBody = "mt-1.5 ml-1.5 flex flex-col gap-1 border-l-2 border-line pl-3 max-md:pl-2.5";

function Activity({
  items,
  live,
  remember,
}: {
  items: ActivityItem[];
  live: boolean;
  remember: ReturnType<typeof useDisclosures>;
}) {
  const calls = items.filter((item) => item.type === "call");
  const inspecting = !!calls[0]?.inspection;
  const grouped = inspecting || calls.length > 1;
  const children = items.map((item) => {
    const ref = remember([item.key], grouped ? undefined : `group:${item.key}`);
    return item.type === "thinking" ? (
      <Fold key={item.key} label="Thinking" ref={ref}>
        <MarkdownText text={item.text} />
      </Fold>
    ) : (
      <ToolCall key={item.key} call={item} ref={ref} />
    );
  });
  if (!grouped) return children;
  const launched = calls.filter((call) => call.state === "launched").length;
  const running = calls.filter((call) => call.state === "running").length;
  const queued = calls.filter((call) => call.state === "queued").length;
  const finishing = calls.filter((call) => call.state === "finishing").length;
  const runningText = running ? `${running} running` : "";
  const queuedText = queued ? `${queued} queued` : "";
  const finishingText = finishing ? `${finishing} finishing` : "";
  const progress = [runningText, queuedText, finishingText].filter(Boolean).join(", ");
  const inspection = inspecting ? inspectionProgress(calls, !!progress, live) : undefined;
  const duration = !inspection && !progress && workDuration(calls);
  const labels = !inspection && !progress && breakdown(calls).join(" · ");
  return (
    <>
      <details
        data-group={calls[0]?.key}
        ref={remember(items.map((item) => `group:${item.key}`))}
        className="group/activity text-sm"
      >
        <summary className="flex min-h-7 cursor-pointer list-none items-center gap-1.5 text-[13px] text-muted hover:text-fg max-md:min-h-11 max-md:text-xs [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden="true"
            className="size-3.5 shrink-0 text-accent-strong transition-transform group-open/activity:rotate-90"
          />
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 max-md:gap-x-1.5">
            <span>
              {duration && `Worked for ${elapsed(duration)} · `}
              <span className="font-medium text-accent-strong">
                {inspection ? inspection.title : `${calls.length} actions`}
              </span>
            </span>
            {inspection?.failure && (
              <span className="font-medium text-fail"> · {inspection.failure}</span>
            )}
            {launched > 0 && <span> · {launched} launched</span>}
            {runningText && (
              <span className="inline-flex items-center gap-2 whitespace-nowrap text-run">
                <span className="text-muted"> · </span>
                <Spinner className="border-run border-t-transparent" />
                {runningText}
              </span>
            )}
            {queuedText && <span> · {queuedText}</span>}
            {finishingText && <span> · {finishingText}</span>}
            {labels && !duration && <span className="max-md:hidden"> · {labels}</span>}
          </span>
        </summary>
        <div className={activityBody}>
          {labels && (
            <span className={cn("text-[13px] text-muted", !duration && "md:hidden")}>{labels}</span>
          )}
          {children}
        </div>
      </details>
      {(inspection || progress) && (
        <span role="status" aria-live="polite" className="sr-only">
          {inspection
            ? [inspection.title, inspection.failure, progress].filter(Boolean).join(", ")
            : progress}
        </span>
      )}
    </>
  );
}

function ToolCall({ call, ref }: { call: Call; ref: React.RefCallback<HTMLDetailsElement> }) {
  const { name, args, state, images, inspection } = call;
  const compact = call.routine || !!inspection;
  const output = plainText(call.output);
  return (
    <div className="flex flex-col gap-2">
      <details
        ref={ref}
        data-call={call.key}
        className={cn(
          "group text-sm",
          compact ? "max-md:text-[13px]" : "rounded-lg border border-line bg-panel",
        )}
      >
        <summary
          className={cn(
            "flex cursor-pointer list-none items-center gap-2 max-md:min-h-11 [&::-webkit-details-marker]:hidden",
            compact ? "min-h-9 max-md:gap-1.5" : "px-3 py-1.5",
          )}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 transition-transform group-open:rotate-90",
              compact ? "text-accent-strong" : "text-muted",
            )}
          />
          <code
            className={cn(
              "truncate font-medium",
              TOOL_TONE[state] === "fail" ? "text-fail" : "text-fg",
            )}
          >
            {name}
          </code>
          <span
            className={cn(
              "min-w-0 flex-1 font-mono text-xs text-muted",
              inspection ? "[overflow-wrap:anywhere]" : "truncate",
            )}
          >
            {inspection ? `offset ${inspection.offset}` : summary(name, args)}
          </span>
          {call.attention && <Chip tone="warn">{call.attention}</Chip>}
          {state === "running" && <Spinner />}
          <Chip tone={TOOL_TONE[state]}>{state}</Chip>
        </summary>
        <div
          className={
            compact ? `${activityBody} *:bg-panel` : "flex flex-col gap-2 border-t border-line p-2"
          }
        >
          <Pre>{typeof args === "string" ? args : json(args)}</Pre>
          {output && <Pre>{name === "read_task_pr" ? output : clip(output)}</Pre>}
        </div>
      </details>
      <ImageRow images={images} />
    </div>
  );
}

function AssistantMessage({
  row: { message, parts },
  identity,
  remember,
  streaming,
  footer,
}: {
  row: ActivityRow;
  identity: ReactNode;
  remember: ReturnType<typeof useDisclosures>;
  streaming: boolean;
  footer?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-2 text-[15px] leading-6",
        !identity && "-mt-2",
        streaming &&
          "relative isolate before:absolute before:inset-0 before:-z-10 before:-translate-x-1 before:border-l-2 before:border-accent [&_table]:bg-bg",
      )}
    >
      {identity && (
        <div
          data-speaker=""
          className="flex items-center gap-2 text-[13px] font-semibold text-accent-strong"
        >
          {identity}
          {message.timestamp !== undefined && (
            <span className="text-[11px] font-normal text-muted">
              {time.format(message.timestamp)}
            </span>
          )}
        </div>
      )}
      {parts.map((part, index) => {
        const key = `${index}-${part.type}`;
        switch (part.type) {
          case "text":
            return <MarkdownText key={key} text={part.text} />;
          case "image":
            return <ImageRow key={key} images={[part.image]} />;
          default:
            return (
              <Activity
                key={part.items[0]?.key}
                items={part.items}
                live={!!part.live}
                remember={remember}
              />
            );
        }
      })}
      {message.stopReason === "error" && (
        <p className="my-0 text-sm text-fail">
          {String(message.errorMessage ?? "The model returned an error")}
        </p>
      )}
      {message.stopReason === "aborted" && <p className="my-0 text-sm text-muted">Stopped.</p>}
      {footer}
    </div>
  );
}

export function MessageList({
  agentId,
  workspaceId,
  speaker,
  checklist = false,
  speakerProjectId,
  sourceProjectId,
  disclosures,
  history,
  messages,
  streaming,
  running,
  pending = [],
  queue,
  busy = false,
  footer,
}: {
  /** The chat, whose routes serve its images. */
  agentId: string;
  workspaceId: string;
  speaker?: Agent;
  checklist?: boolean;
  speakerProjectId?: string;
  sourceProjectId?: string | undefined;
  disclosures?: { revision: string; origin: number; open: Set<string> };
  history?: ChatWindow | undefined;
  messages: readonly ChatMessage[];
  streaming?: ChatMessage;
  running: readonly RunningTool[];
  pending?: ChatState["pending"];
  queue?: ChatState["queue"];
  busy?: boolean;
  /** What to show under a reply that ends a run. */
  footer?: (message: ChatMessage) => ReactNode;
}) {
  const source = useMemo(
    () => ({ workspaceId, projectId: sourceProjectId }),
    [workspaceId, sourceProjectId],
  );
  const start = history?.start ?? 0;
  const [saved] = useState(() =>
    disclosures?.revision === (history?.revision ?? "")
      ? disclosures
      : { revision: history?.revision ?? "", origin: start, open: new Set<string>() },
  );
  useLayoutEffect(() => {
    if (disclosures && history) Object.assign(disclosures, saved);
  }, [disclosures, history, saved]);
  const remember = useDisclosures(saved.open);
  const identity = speaker && speakerProjectId && (
    <>
      <AgentSpore
        projectId={speakerProjectId}
        {...(speaker.role === "planner"
          ? { kind: "project" as const }
          : { kind: "workspace" as const, id: workspaceId })}
        className="-ml-1 size-7"
      />
      {agentName(speaker)}
    </>
  );
  const rows = activityRows(messages, streaming, running, busy, pending, start, checklist);
  const visibleUser = ({ message }: ActivityRow) =>
    message.role === "user" && message.hidden !== true && message.display !== false;
  let turn = (history?.turnCount ?? 0) - rows.filter(visibleUser).length;

  // Pi queues only text. Number identical prompts in delivery order, so the next
  // delivered copy takes the disclosure keys of the first matching follow-up.
  const copies = new Map<string, number>();
  const [queueEnds, setQueueEnds] = useState(() => new Map<string, number>());
  const nextEnds = new Map<string, number>();
  useLayoutEffect(() => {
    if (
      nextEnds.size !== queueEnds.size ||
      [...nextEnds].some(([text, end]) => queueEnds.get(text) !== end)
    ) {
      setQueueEnds(nextEnds);
    }
  });
  const userMessage = (content: unknown, position?: number) => {
    const text = plainText(content);
    // Prepended copies must not renumber the live queue or delivered handoffs.
    const earlier = position !== undefined && position < saved.origin;
    const occurrence = earlier ? position - saved.origin : (copies.get(text) ?? 0);
    if (!earlier) copies.set(text, occurrence + 1);
    return (
      <UserMessage
        key={position ?? `f-${occurrence}-${text}`}
        content={content}
        text={text}
        occurrence={occurrence}
        remember={remember}
        queued={position === undefined}
        stagePrompt={speaker?.kind === "stage" && position === 0}
      />
    );
  };

  const followUps = (texts: string[]) => {
    // A queue update can remove a copy before its message arrives. Keep the
    // remaining copies at the tail rather than transferring the first one's state.
    for (const text of texts) nextEnds.set(text, (nextEnds.get(text) ?? 0) + 1);
    for (const [text, count] of nextEnds) {
      const end = Math.max(queueEnds.get(text) ?? 0, (copies.get(text) ?? 0) + count);
      copies.set(text, end - count);
      nextEnds.set(text, end);
    }
    return texts.map((text) => userMessage(text));
  };

  function renderRow(row: ActivityRow, index: number) {
    const { message, key } = row;
    switch (message.role) {
      case "user":
        return userMessage(message.content, row.position);
      case "assistant":
        return (
          <AssistantMessage
            row={row}
            identity={rows[index - 1]?.message.role !== "assistant" && identity}
            remember={remember}
            streaming={message === streaming}
            footer={message !== streaming && message.stopReason !== "toolUse" && footer?.(message)}
          />
        );
      case "toolResult":
        return (
          <div className="flex flex-col gap-2">
            <Pre>{clip(plainText(message.content))}</Pre>
            <ImageRow images={imagesOf(message.content)} />
          </div>
        );
      case "compaction":
        return (
          <Fold
            ref={remember([key])}
            className="[&>summary]:text-xs [&>summary]:after:h-px [&>summary]:after:flex-1 [&>summary]:after:bg-line"
            label={
              <span>
                Context compacted
                {typeof message.tokensBefore === "number" &&
                  ` · ${message.tokensBefore.toLocaleString()} tokens before`}
              </span>
            }
          >
            <MarkdownText text={plainText(message.content)} />
          </Fold>
        );
      case "bashExecution":
        return (
          <Pre>
            $ {String(message.command ?? "")}
            {"\n"}
            {clip(String(message.output ?? ""))}
          </Pre>
        );
      default:
        return null;
    }
  }

  return (
    <ChatImages agentId={agentId}>
      <WorkspaceContext value={source}>
        <div data-transcript="" className="flex flex-col gap-5 tracking-[-0.01em]">
          {rows.map((row, index) => {
            const body = renderRow(row, index);
            return (
              body && (
                <div
                  key={row.key}
                  data-position={row.position}
                  data-turn={visibleUser(row) ? ++turn : undefined}
                  data-result={
                    row.message.role === "toolResult" ? `call:${row.message.toolCallId}` : undefined
                  }
                  tabIndex={-1}
                >
                  {body}
                </div>
              )
            );
          })}
        </div>
        {queue && (queue.steering.length > 0 || queue.followUp.length > 0) && (
          <div className="flex flex-col gap-1 text-sm text-muted">
            {queue.steering.map((queued) => (
              <p key={`s-${queued}`} className="m-0">
                Queued (steer): {queued}
              </p>
            ))}
            {followUps(queue.followUp)}
          </div>
        )}
      </WorkspaceContext>
    </ChatImages>
  );
}
