import { type ChatMessage, type ImageRef, isImageRef, type RunningTool } from "@pi-spore/shared";
import { Chip, cn, Spinner } from "@pi-spore/ui";
import { ChevronRight } from "lucide-react";
import { type ComponentType, createContext, type ReactNode, useContext, useRef } from "react";
import Markdown, { type Components, defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { type ActivityRow, activityRows, breakdown, type Call } from "./activity-rows.js";
import { bashSummary } from "./bash-summary.js";
import { ChatImages, ImageRow, LinkedImage, RemoteImage } from "./images-web.js";
import { isImagePath, keepFileUrls, linkTarget } from "./links.js";

type Block = Record<string, unknown>;

/** The text of a user or tool message: a string, or the text blocks of a block list. */
function plainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block: Block) =>
      block.type === "text" && typeof block.text === "string" ? [block.text] : [],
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
} as const;

/** A one-line hint of a tool call's arguments for the collapsed row, such as the path or command. */
function summary(name: string, args: unknown): string {
  if (typeof args === "string") return args.split("\n")[0] ?? "";
  if (typeof args !== "object" || args === null) return "";
  if (name === "bash" && "command" in args && typeof args.command === "string")
    return bashSummary(args.command);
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
function Fold({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group text-sm">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-muted hover:text-fg [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 transition-transform group-open:rotate-90"
        />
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
const WorkspaceContext = createContext<string | undefined>(undefined);

function MarkdownLink({ href, children }: { href: string; children: ReactNode }) {
  const workspaceId = useContext(WorkspaceContext);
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
    const target = linkTarget(url);
    const label = alt ?? "";
    const plain = <a href={url}>{label || url}</a>;
    if (target.kind === "remote")
      return <RemoteImage url={target.url} host={target.host} alt={label} />;
    if (target.kind === "local")
      return <LinkedImage path={target.path} alt={label} fallback={plain} />;
    return plain;
  },
  a: ({ href, children }) => <MarkdownLink href={href ?? ""}>{children}</MarkdownLink>,
};

const urlTransform = (url: string) => keepFileUrls(url, defaultUrlTransform);

function MarkdownText({ text }: { text: string }) {
  // react-markdown builds React elements and skips raw HTML, so agent output cannot inject markup.
  return (
    <div className="md">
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

// A call can move under a group or back out of one. Save native disclosure state
// when React detaches the ref and restore it under the new parent by call ID.
function useDisclosures() {
  const open = useRef(new Set<string>());
  return (keys: string[], parent?: string) => (node: HTMLDetailsElement | null) => {
    if (!node) return;
    if (!node.open && keys.some((key) => open.current.has(key))) node.open = true;
    return () => {
      // An open single call stays visible when it gains a parent disclosure.
      for (const key of parent ? [...keys, parent] : keys) {
        if (node.open) open.current.add(key);
        else open.current.delete(key);
      }
    };
  };
}

function Activity({
  calls,
  remember,
}: {
  calls: Call[];
  remember: ReturnType<typeof useDisclosures>;
}) {
  const grouped = calls.length > 1;
  const items = calls.map((call) => (
    <ToolCall
      key={call.key}
      call={call}
      ref={remember([call.key], grouped ? undefined : `group:${call.key}`)}
    />
  ));
  if (!grouped) return items;
  const running = calls.filter((call) => call.state === "running").length;
  const queued = calls.filter((call) => call.state === "queued").length;
  const runningText = running ? `${running} running` : "";
  const queuedText = queued ? `${queued} queued` : "";
  const progress = [runningText, queuedText].filter(Boolean).join(", ");
  return (
    <>
      <details
        ref={remember(calls.map((call) => `group:${call.key}`))}
        className="group/activity text-sm"
      >
        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 text-muted max-md:min-h-11 max-md:text-[13px] [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden="true"
            className="size-3.5 shrink-0 text-accent-strong transition-transform group-open/activity:rotate-90"
          />
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 max-md:gap-x-1.5">
            <span className={cn("font-medium", progress ? "text-accent-strong" : "text-fg")}>
              {calls.length} actions
            </span>
            {runningText && (
              <span className="inline-flex items-center gap-2 text-run">
                <span className="text-muted"> · </span>
                <Spinner className="border-run border-t-transparent" />
                {runningText}
              </span>
            )}
            {queuedText && <span> · {queuedText}</span>}
            {!progress && breakdown(calls).map((label) => <span key={label}> · {label}</span>)}
          </span>
        </summary>
        <div className="ml-1.5 flex flex-col gap-2 border-l-2 border-line pl-3">{items}</div>
      </details>
      {progress && (
        <span role="status" aria-live="polite" className="sr-only">
          {progress}
        </span>
      )}
    </>
  );
}

function ToolCall({ call, ref }: { call: Call; ref: React.RefCallback<HTMLDetailsElement> }) {
  const { name, args, state, images } = call;
  const output = plainText(call.output);
  return (
    <div className="flex flex-col gap-2">
      <details ref={ref} className="group rounded-lg border border-line bg-panel text-sm">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-1.5 max-md:min-h-11 [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted transition-transform group-open:rotate-90"
          />
          <code
            className={cn("font-medium", TOOL_TONE[state] === "fail" ? "text-fail" : "text-fg")}
          >
            {name}
          </code>
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted">
            {summary(name, args)}
          </span>
          {state === "running" && <Spinner />}
          <Chip tone={TOOL_TONE[state]}>{state}</Chip>
        </summary>
        <div className="flex flex-col gap-2 border-t border-line p-2">
          <Pre>{typeof args === "string" ? args : json(args)}</Pre>
          {output && <Pre>{clip(output)}</Pre>}
        </div>
      </details>
      <ImageRow images={images} />
    </div>
  );
}

function AssistantMessage({
  row: { message, parts },
  remember,
  streaming,
  footer,
}: {
  row: ActivityRow;
  remember: ReturnType<typeof useDisclosures>;
  streaming: boolean;
  footer?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 text-[15px] leading-relaxed",
        streaming && "border-l-2 border-accent pl-3",
      )}
    >
      {parts.map((part, index) => {
        const key = `${index}-${part.type}`;
        switch (part.type) {
          case "text":
            return <MarkdownText key={key} text={part.text} />;
          case "thinking":
            return (
              <Fold key={key} label="Thinking">
                <MarkdownText text={part.text} />
              </Fold>
            );
          case "image":
            return <ImageRow key={key} images={[part.image]} />;
          default:
            return <Activity key={part.calls[0]?.key} calls={part.calls} remember={remember} />;
        }
      })}
      {message.stopReason === "error" && (
        <p className="m-0 text-sm text-fail">
          {String(message.errorMessage ?? "The model returned an error")}
        </p>
      )}
      {message.stopReason === "aborted" && <p className="m-0 text-sm text-muted">Stopped.</p>}
      {footer}
    </div>
  );
}

export function MessageList({
  agentId,
  workspaceId,
  messages,
  streaming,
  running,
  busy = false,
  footer,
}: {
  /** The chat, whose routes serve its images. */
  agentId: string;
  workspaceId: string;
  messages: readonly ChatMessage[];
  streaming?: ChatMessage;
  running: readonly RunningTool[];
  busy?: boolean;
  /** What to show under a reply that ends a run. */
  footer?: (message: ChatMessage) => ReactNode;
}) {
  const remember = useDisclosures();
  const rows = activityRows(messages, streaming, running, busy);

  return (
    <ChatImages agentId={agentId}>
      <WorkspaceContext value={workspaceId}>
        <div className="flex flex-col gap-5">
          {rows.map((row) => {
            const { message, key } = row;
            switch (message.role) {
              case "user": {
                const text = plainText(message.content);
                return (
                  <div
                    key={key}
                    className="flex max-w-[85%] min-w-0 flex-col gap-2 self-end max-md:max-w-[92%] rounded-xl border border-line bg-raised px-3.5 py-2 text-[15px]"
                  >
                    {text.trim() !== "" && <MarkdownText text={text} />}
                    <ImageRow images={imagesOf(message.content)} />
                  </div>
                );
              }
              case "assistant":
                return (
                  <AssistantMessage
                    key={key}
                    row={row}
                    remember={remember}
                    streaming={message === streaming}
                    footer={
                      message !== streaming && message.stopReason !== "toolUse" && footer?.(message)
                    }
                  />
                );
              case "toolResult":
                return (
                  <div key={key} className="flex flex-col gap-2">
                    <Pre>{clip(plainText(message.content))}</Pre>
                    <ImageRow images={imagesOf(message.content)} />
                  </div>
                );
              case "compaction":
                return (
                  <Fold key={key} label="Context compacted">
                    <MarkdownText text={plainText(message.content)} />
                  </Fold>
                );
              case "bashExecution":
                return (
                  <Pre key={key}>
                    $ {String(message.command ?? "")}
                    {"\n"}
                    {clip(String(message.output ?? ""))}
                  </Pre>
                );
              default:
                return null;
            }
          })}
        </div>
      </WorkspaceContext>
    </ChatImages>
  );
}
