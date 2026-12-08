import { useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "../cn.js";
import { Button } from "./button.js";
import { control, Textarea } from "./field.js";

// No rehype-raw: react-markdown skips raw HTML, so agent text cannot inject markup.
// The default URL transform stays on, so javascript: URLs are dropped.
const COMPONENTS: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
  // A Markdown image would make the browser fetch its URL as soon as the page shows it.
  // Show a plain link instead, so nothing loads on open (ADR 0061).
  img: ({ src, alt }) => {
    const url = typeof src === "string" ? src : "";
    return (
      <a href={url} target="_blank" rel="noreferrer">
        {alt || url || "image"}
      </a>
    );
  },
};

export function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={cn("md", className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
}

/** A Markdown text with a Preview / Edit toggle. Opens in Preview. */
export function MarkdownEditor({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <div className="flex flex-col gap-1 text-xs text-muted">
      <div className="flex items-center gap-1.5">
        <span className="mr-auto">{label}</span>
        <Button
          size="sm"
          variant={editing ? "ghost" : "secondary"}
          aria-pressed={!editing}
          onClick={() => setEditing(false)}
        >
          Preview
        </Button>
        <Button
          size="sm"
          variant={editing ? "secondary" : "ghost"}
          aria-pressed={editing}
          onClick={() => setEditing(true)}
        >
          Edit
        </Button>
      </div>
      {editing ? (
        <Textarea
          aria-label={label}
          rows={12}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <div className={cn(control, "px-2.5 py-2")}>
          {value.trim() === "" ? (
            <p className="m-0 text-muted">No description</p>
          ) : (
            <Markdown text={value} />
          )}
        </div>
      )}
    </div>
  );
}
