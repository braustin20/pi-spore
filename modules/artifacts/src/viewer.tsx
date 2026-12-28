import { ApiRequestError, useApi } from "@pi-spore/module-api";
import { Button, Dialog, Notice, Spinner } from "@pi-spore/ui";
import { ArrowLeft, Download, ShieldCheck, X } from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

type Kind = "markdown" | "image" | "html" | "text";

export function kindOf(name: string): Kind {
  const lower = name.toLowerCase();
  if (/\.(md|markdown)$/.test(lower)) return "markdown";
  if (/\.(png|jpe?g|webp|gif)$/.test(lower)) return "image";
  if (/\.html?$/.test(lower)) return "html";
  return "text";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

type Loaded =
  | { state: "loading" }
  | { state: "failed"; error: string }
  | { state: "ready"; blob: Blob; content: string };

// File errors can contain the absolute path on the server.
function fileError(error: unknown) {
  if (error instanceof ApiRequestError) {
    if (error.status === 404) return "No such artifact or file. It may have moved or been deleted.";
    if (error.status === 413) return "This file is too large. The artifact limit is 10 MiB.";
    if (error.status === 403) return "Access blocked. The file must stay inside its folder.";
    if (error.status === 415) return "This file cannot be previewed.";
  }
  return "Could not load this file. Close and reopen it to try again.";
}

function useFile(source: string, kind: Kind): Loaded {
  const api = useApi();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  useEffect(() => {
    let url: string | undefined;
    let current = true;
    setLoaded({ state: "loading" });
    api
      .getBlob(source)
      .then(async (blob) => {
        if (!current) return;
        if (kind === "image") url = URL.createObjectURL(blob);
        const content = url ?? (await blob.text());
        if (current) setLoaded({ state: "ready", blob, content });
      })
      .catch((error: unknown) => {
        if (current) setLoaded({ state: "failed", error: fileError(error) });
      });
    return () => {
      current = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, source, kind]);
  return loaded;
}

/** Images in a viewed file never load: a remote one would tell its site the user read the file. */
const MARKDOWN_COMPONENTS: Components = {
  img: ({ src, alt }) => {
    const url = typeof src === "string" ? src : "";
    return <a href={url}>{alt || url}</a>;
  },
};

// srcdoc doesn't inherit the file response's CSP. Allow self-contained styles and images only.
const policy = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">`;

function FileContent({
  loaded,
  name,
  thumbnail = false,
}: {
  loaded: Loaded;
  name: string;
  thumbnail?: boolean;
}) {
  if (loaded.state === "loading") {
    return (
      <div className="flex justify-center p-6" role="status" aria-label="Loading">
        <Spinner />
      </div>
    );
  }
  if (loaded.state === "failed") {
    return (
      <Notice tone="fail" className="m-3">
        {loaded.error}
      </Notice>
    );
  }
  switch (kindOf(name)) {
    case "image":
      return (
        <img
          src={loaded.content}
          alt={name}
          className={thumbnail ? "h-full w-full object-cover" : "mx-auto max-w-full rounded-lg"}
        />
      );
    case "markdown":
      return (
        <div className="md p-3">
          <Markdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS}>
            {loaded.content}
          </Markdown>
        </div>
      );
    case "html":
      return (
        <iframe
          sandbox=""
          srcDoc={policy + loaded.content}
          title={name}
          inert={thumbnail}
          // biome-ignore lint/nursery/noTailwindRawColors: a page written for a white browser canvas, whatever the theme
          className="block h-full w-full border-0 bg-white"
        />
      );
    default:
      return (
        <pre className="m-0 p-3 font-mono text-xs [overflow-wrap:anywhere] whitespace-pre-wrap text-fg">
          {loaded.content}
        </pre>
      );
  }
}

export function ArtifactView({ source, name }: { source: string; name: string }) {
  const kind = kindOf(name);
  const loaded = useFile(source, kind);
  return (
    <div className={kind === "html" ? "h-full min-h-96" : kind === "image" ? "p-3" : undefined}>
      <FileContent name={name} loaded={loaded} />
    </div>
  );
}

function Thumbnail({ source, name }: { source: string; name: string }) {
  const loaded = useFile(source, kindOf(name));
  if (loaded.state !== "ready")
    return (
      <span className="m-auto text-xs text-muted">
        {loaded.state === "failed" ? "Preview unavailable" : "Loading…"}
      </span>
    );
  return <FileContent name={name} loaded={loaded} thumbnail />;
}

export function ArtifactThumbnail({ source, name }: { source: string; name: string }) {
  const box = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    if (box.current) observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  return (
    <span
      ref={box}
      aria-hidden="true"
      className="pointer-events-none flex aspect-[3.78] overflow-hidden bg-raised"
    >
      {visible && <Thumbnail source={source} name={name} />}
    </span>
  );
}

function download(blob: Blob, name: string) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob.slice(0, blob.size, "application/octet-stream"));
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Preview({
  source,
  name,
  scope,
  back,
}: {
  source: string;
  name: string;
  scope: string;
  back: string;
}) {
  const kind = kindOf(name);
  const loaded = useFile(source, kind);
  const html = kind === "html" && loaded.state === "ready";
  return (
    <>
      <div className="flex shrink-0 items-center gap-2">
        <Dialog.Title title={name} className="m-0 min-w-0 flex-1 truncate text-base font-semibold">
          {name}
        </Dialog.Title>
        <Dialog.Close asChild>
          <Button variant="ghost" size="icon-sm" aria-label="Close">
            <X />
          </Button>
        </Dialog.Close>
      </div>
      <Dialog.Description className="m-0 mt-1 mb-4 text-xs text-muted">
        {scope} artifact{loaded.state === "ready" && ` · ${formatBytes(loaded.blob.size)}`}
      </Dialog.Description>
      <div
        className={
          html
            ? "h-[min(390px,80vw)] min-h-24 overflow-hidden rounded-xl"
            : "min-h-0 overflow-auto overscroll-contain border-y border-line text-sm"
        }
      >
        <FileContent loaded={loaded} name={name} />
      </div>
      {html && (
        <span className="mt-3.5 flex items-center gap-1.5 text-xs text-muted">
          <ShieldCheck className="size-3.5" />
          Static preview · Scripts off
        </span>
      )}
      <div className="mt-5 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <Dialog.Close asChild>
          <Button size="sm" className="h-10 max-sm:px-2">
            <ArrowLeft className="max-[350px]:hidden" />
            {back}
          </Button>
        </Dialog.Close>
        {loaded.state === "ready" && (
          <Button
            size="sm"
            variant="primary"
            className="h-10 rounded-lg max-sm:px-2"
            onClick={() => download(loaded.blob, name)}
          >
            <Download />
            Download original
          </Button>
        )}
      </div>
    </>
  );
}

export function ArtifactDialog({
  children,
  source,
  name,
  scope,
  back = "Back to chat",
}: {
  children: ReactElement;
  source: string;
  name: string;
  scope: string;
  back?: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Dialog.Root>
      <Dialog.Trigger ref={trigger} asChild>
        {children}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-x-0 top-[var(--app-top,0px)] z-50 flex h-[var(--app-height,100dvh)] items-center justify-center bg-bg/70 p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur-sm">
          <Dialog.Content
            className="flex max-h-full w-full max-w-[610px] flex-col overflow-auto overscroll-contain rounded-2xl border border-line bg-panel p-5 shadow-xl max-md:p-4"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              trigger.current?.focus({ preventScroll: true });
            }}
          >
            <Preview source={source} name={name} scope={scope} back={back} />
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
