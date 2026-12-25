import { type AgentDialog, IMAGE_TYPES, type PromptImage } from "@pi-spore/shared";
import { Button, cn, Menu, MenuItem, Notice, Textarea, usePhone } from "@pi-spore/ui";
import { ArrowUp, Check, ChevronDown, ImagePlus, Square, X } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { readDraft, writeDraft } from "./drafts.js";

export interface SlashCommand {
  name: string;
  description?: string;
}

/** An image waiting in the composer: its data for the request, and an image data URL for the thumbnail. */
interface Attachment {
  id: number;
  name: string;
  url: string;
  image: PromptImage;
}

type AttachmentState = { items: Attachment[]; sending: boolean };
const emptyDraft: AttachmentState = { items: [], sending: false };

export type AttachmentDraft = {
  value: AttachmentState;
  update: (change: (current: AttachmentState) => AttachmentState) => void;
};

/** The send lock must survive a phone chat switch as long as the images it protects. */
export function useAttachmentDraft(chatId: string | undefined): AttachmentDraft {
  const [drafts, setDrafts] = useState<Record<string, AttachmentState>>({});
  return {
    value: (chatId && drafts[chatId]) || emptyDraft,
    update(change) {
      if (chatId) setDrafts((all) => ({ ...all, [chatId]: change(all[chatId] ?? emptyDraft) }));
    },
  };
}

const imageType = (type: string) => IMAGE_TYPES.find((allowed) => allowed === type);

/** A file's bytes as base64, without the `data:` prefix. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/** Where a message sent while the agent works goes. */
const MODES = [
  { value: "steer", label: "Steer", hint: "after this turn" },
  { value: "followUp", label: "Follow up", hint: "after the run" },
] as const;

function loadDraft(chatId: string): string {
  try {
    return readDraft(localStorage, chatId);
  } catch (caught) {
    console.error(`Could not read the draft of chat ${chatId}`, caught);
    return "";
  }
}

export function AbortButton({ onAbort }: { onAbort: () => void }) {
  return (
    <Button
      onClick={onAbort}
      title="Abort the current turn"
      className="pointer-events-auto ml-auto max-md:min-w-11 max-md:px-0 @max-lg:w-8 @max-lg:px-0"
    >
      <Square />
      <span className="max-md:sr-only @max-lg:sr-only">Abort</span>
    </Button>
  );
}

/**
 * The message box. Enter sends, Shift+Enter adds a line. Images come in by paste, drag and drop, or the image button
 * (PNG, JPEG, WebP, GIF); the server checks their size. While the agent works, a message goes in as a steer
 * (after the current turn) or a follow-up (after the run): the send button is then a split button whose arrow menu
 * picks the one, and its main part says which is chosen. Typing `/` lists slash commands. `controls` (model and
 * thinking) sit in the row under the text. A phone keeps one button row, so while the agent works Abort takes the
 * place of `controls` there.
 */
export function Composer({
  chatId,
  attachmentDraft,
  busy,
  hidden = false,
  disabled,
  loadCommands,
  controls,
  imageInput,
  onSend,
  onAbort,
}: {
  /** Keys the unsent text in browser storage. Images only live in memory. */
  chatId: string;
  attachmentDraft?: AttachmentDraft;
  busy: boolean;
  hidden?: boolean;
  disabled: boolean;
  loadCommands: () => Promise<SlashCommand[]>;
  controls?: ReactNode;
  /** Whether the chat's model takes images; undefined when unknown. */
  imageInput: boolean | undefined;
  onSend: (
    message: string,
    whileBusy: "steer" | "followUp",
    images: PromptImage[],
  ) => Promise<void>;
  onAbort: () => void;
}) {
  const phone = usePhone();
  const [text, setText] = useState(() => loadDraft(chatId));
  const [local, setLocal] = useState(emptyDraft);
  const { items: attachments, sending } = attachmentDraft?.value ?? local;
  const update = attachmentDraft?.update ?? setLocal;
  const setAttachments = (change: (items: Attachment[]) => Attachment[]) =>
    update((draft) => ({ ...draft, items: change(draft.items) }));
  const setSending = (value: boolean) => update((draft) => ({ ...draft, sending: value }));
  const [refused, setRefused] = useState<string | undefined>();
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  // Save on every change; an empty text (after a successful send) clears the draft. A failed send leaves it.
  useEffect(() => {
    try {
      writeDraft(localStorage, chatId, text);
    } catch (caught) {
      console.error(`Could not save the draft of chat ${chatId}`, caught);
    }
  }, [chatId, text]);

  const addFiles = (files: readonly File[]) => {
    const wrong = files.filter((file) => !imageType(file.type));
    setRefused(
      wrong.length > 0
        ? `Only PNG, JPEG, WebP, and GIF images can be sent: ${wrong.map((file) => file.name || file.type).join(", ")}`
        : undefined,
    );
    for (const file of files) {
      const mimeType = imageType(file.type);
      if (!mimeType) continue;
      readBase64(file)
        .then((data) => {
          const attachment = {
            name: file.name || "pasted image",
            url: `data:${mimeType};base64,${data}`,
            // TypeBox infers never for the mapped literal union in PromptImage.
            image: { mimeType: mimeType as PromptImage["mimeType"], data },
          };
          setAttachments((current) => [
            ...current,
            { ...attachment, id: (current.at(-1)?.id ?? -1) + 1 },
          ]);
        })
        .catch((caught: unknown) =>
          setRefused(caught instanceof Error ? caught.message : String(caught)),
        );
    }
  };

  const remove = (id: number) =>
    setAttachments((current) => current.filter((attachment) => attachment.id !== id));

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
    if (files.length === 0) return;
    // A copied web page may bring text with the image; then the text still goes in.
    if (!event.clipboardData.types.includes("text/plain")) event.preventDefault();
    addFiles(files);
  };

  const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (disabled || !hasFiles(event)) return;
    event.preventDefault();
    setDragging(true);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    setDragging(false);
    if (disabled || !hasFiles(event)) return;
    event.preventDefault();
    addFiles([...event.dataTransfer.files]);
  };
  const [whileBusy, setWhileBusy] = useState<"steer" | "followUp">("steer");
  const sendLabel = whileBusy === "steer" ? "Steer" : "Follow up";
  const [commands, setCommands] = useState<SlashCommand[] | undefined>();

  const showCommands = text.startsWith("/") && !text.includes(" ") && !text.includes("\n");
  const wantCommands = showCommands && commands === undefined;
  // Load the list once, the first time the user types "/".
  useEffect(() => {
    if (!wantCommands) return;
    let current = true;
    loadCommands()
      .then((loaded) => current && setCommands(loaded))
      .catch(() => current && setCommands([]));
    return () => {
      current = false;
    };
  }, [wantCommands, loadCommands]);
  const matches = showCommands
    ? (commands ?? []).filter((command) => `/${command.name}`.startsWith(text)).slice(0, 8)
    : [];

  const empty = text.trim() === "" && attachments.length === 0;
  const send = () => {
    if (empty || sending || disabled) return;
    setSending(true);
    const sent = attachments;
    onSend(
      text.trim(),
      whileBusy,
      sent.map((attachment) => attachment.image),
    )
      .then(() => {
        setText("");
        setAttachments((current) => current.filter((attachment) => !sent.includes(attachment)));
        setRefused(undefined);
      })
      .finally(() => setSending(false));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };

  return (
    <div inert={hidden} className={cn("relative", hidden ? "invisible" : "pointer-events-auto")}>
      {matches.length > 0 && (
        <ul className="absolute inset-x-0 bottom-full z-10 m-0 mb-1.5 list-none overflow-hidden rounded-xl border border-line bg-panel p-1">
          {matches.map((command) => (
            <li key={command.name}>
              <button
                type="button"
                onClick={() => setText(`/${command.name} `)}
                className="flex w-full cursor-pointer items-baseline gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-raised max-md:min-h-11"
              >
                <code className="text-accent-strong">/{command.name}</code>
                <span className="truncate text-muted">{command.description}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {(refused || (imageInput === false && attachments.length > 0)) && (
        <div className="mb-1.5 flex flex-col gap-1.5">
          {refused && <Notice tone="fail">{refused}</Notice>}
          {imageInput === false && attachments.length > 0 && (
            <Notice tone="warn">
              This chat's model does not take images. Pi sends a placeholder in their place. Pick
              another model to send them.
            </Notice>
          )}
        </div>
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a drop target only; the image button does the same by keyboard */}
      <div
        onDragOver={onDragOver}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn(
          "rounded-2xl border border-line bg-panel/90 shadow-lg backdrop-blur-md has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-accent-strong",
          dragging && "border-accent",
        )}
      >
        {attachments.length > 0 && (
          <ul
            className="m-0 flex list-none flex-wrap gap-2 px-3.5 pt-3 max-md:pt-2"
            aria-label="Images to send"
          >
            {attachments.map((attachment) => (
              <li key={attachment.id} className="relative">
                <img
                  src={attachment.url}
                  alt={attachment.name}
                  title={attachment.name}
                  className="block size-16 rounded-lg border border-line object-cover max-md:size-11"
                />
                <Button
                  variant="secondary"
                  size="icon-sm"
                  aria-label={`Remove image ${attachment.name}`}
                  onClick={() => remove(attachment.id)}
                  // On a phone a 44 px button would hide the small thumbnail, so the circle stays small and a
                  // transparent area around it takes the taps.
                  className="absolute -top-2 -right-2 size-5 rounded-full max-md:min-h-0 max-md:min-w-0 max-md:before:absolute max-md:before:-inset-3 max-md:before:content-[''] [&_svg]:size-3"
                >
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          aria-label="Message the agent"
          placeholder={busy ? "Steer or queue a follow-up…" : "Message the agent"}
          // Fewer rows on a phone leave more of the chat above the on-screen keyboard.
          rows={phone ? 2 : 3}
          disabled={disabled}
          className="block w-full resize-none border-0 bg-transparent px-3.5 pt-3 text-[15px] focus-visible:outline-none max-md:pt-2"
        />
        <div className="flex items-center gap-2 px-2.5 pb-2.5 md:flex-wrap @max-sm:gap-1 md:@max-xs:px-0.5">
          <input
            ref={picker}
            type="file"
            accept={IMAGE_TYPES.join(",")}
            multiple
            hidden
            onChange={(event) => {
              addFiles([...(event.target.files ?? [])]);
              event.target.value = "";
            }}
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label="Add images"
            title="Add images (or paste, or drop them here)"
            disabled={disabled}
            onClick={() => picker.current?.click()}
          >
            <ImagePlus />
          </Button>
          {(!busy || !phone) && controls && (
            <div className="min-w-0 flex-1 md:min-w-36">{controls}</div>
          )}
          {busy && !hidden && <AbortButton onAbort={onAbort} />}
          {busy ? (
            // Two buttons that read as one: the main part sends, the arrow picks when it goes in.
            <div className="flex shrink-0 md:@max-xs:ml-auto">
              <Button
                variant="primary"
                title={sendLabel}
                className="rounded-r-none max-md:px-4 md:@max-lg:px-1.5"
                onClick={send}
                disabled={disabled || sending || empty}
              >
                <ArrowUp />
                <span className="max-md:sr-only @max-lg:sr-only">{sendLabel}</span>
              </Button>
              <Menu
                align="end"
                trigger={
                  <Button
                    variant="primary"
                    aria-label="Choose when the message goes in"
                    // Never disabled: the choice can be made before there is any text.
                    className="rounded-l-none border-l border-l-on-accent/40 max-md:min-w-11 md:@max-lg:px-1.5"
                  >
                    <ChevronDown />
                  </Button>
                }
              >
                {MODES.map((mode) => (
                  <MenuItem key={mode.value} onSelect={() => setWhileBusy(mode.value)}>
                    {whileBusy === mode.value ? (
                      // The chosen one gets the check; the other keeps its space, so the text lines up.
                      <Check aria-hidden="true" className="size-3.5 shrink-0" />
                    ) : (
                      <span className="size-3.5 shrink-0" />
                    )}
                    <span className="flex flex-col">
                      {mode.label}
                      <span className="text-xs text-muted">{mode.hint}</span>
                    </span>
                  </MenuItem>
                ))}
              </Menu>
            </div>
          ) : (
            <Button
              variant="primary"
              className="ml-auto shrink-0 max-md:min-w-11 max-md:px-0"
              onClick={send}
              disabled={disabled || sending || empty}
            >
              <ArrowUp />
              <span className="max-md:sr-only">Send</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/** One extension dialog: confirm, select, or a text answer. */
export function DialogCard({
  dialog,
  onAnswer,
}: {
  dialog: AgentDialog;
  onAnswer: (answer: { value?: string; confirmed?: boolean; cancelled?: boolean }) => void;
}) {
  const [value, setValue] = useState(dialog.prefill ?? "");
  return (
    <section
      aria-label={dialog.title ?? "The agent asks"}
      className="flex flex-col gap-2.5 rounded-xl border border-warn/50 bg-panel p-4"
    >
      <div className="flex items-center gap-2 text-sm font-semibold text-warn">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-warn" />
        {dialog.title ?? "The agent asks"}
      </div>
      {dialog.message && (
        <p className="m-0 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap">{dialog.message}</p>
      )}
      {dialog.method === "confirm" && (
        <div className="flex gap-2">
          <Button variant="primary" onClick={() => onAnswer({ confirmed: true })}>
            Yes
          </Button>
          <Button onClick={() => onAnswer({ confirmed: false })}>No</Button>
        </div>
      )}
      {dialog.method === "select" && (
        <div className="flex flex-col gap-1.5">
          {(dialog.options ?? []).map((option, index) => (
            <button
              key={option}
              type="button"
              onClick={() => onAnswer({ value: option })}
              className="flex cursor-pointer items-baseline gap-2.5 rounded-lg border border-line bg-raised px-3 py-2 text-left text-sm text-fg hover:border-accent max-md:min-h-11"
            >
              <span className="font-mono text-xs text-muted">{index + 1}</span>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{option}</span>
            </button>
          ))}
          <div>
            <Button variant="ghost" onClick={() => onAnswer({ cancelled: true })}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {(dialog.method === "input" || dialog.method === "editor") && (
        <>
          <Textarea
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={dialog.placeholder}
            aria-label="Your answer"
            rows={dialog.method === "editor" ? 8 : 2}
            className={dialog.method === "editor" ? "font-mono" : undefined}
          />
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => onAnswer({ value })}>
              Answer
            </Button>
            <Button variant="ghost" onClick={() => onAnswer({ cancelled: true })}>
              Cancel
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
