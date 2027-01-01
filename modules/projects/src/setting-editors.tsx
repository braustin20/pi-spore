import { Button, HelpTip, Input } from "@pi-spore/ui";
import { type ReactElement, useRef } from "react";
import { blankOf, RecordDraft } from "./draft.js";
import { useThinkingSupport } from "./models.js";
import {
  BooleanEditor,
  ChoiceEditor,
  ModelEditor,
  NullableStringEditor,
  NumberEditor,
  StringEditor,
} from "./scalar-editors.js";
import {
  choicesOf,
  descriptionOf,
  fieldsOf,
  isModel,
  isNumeric,
  isSchema,
  itemSchemaOf,
  type JsonSchema,
  modelChoiceRecordOf,
  nullableOf,
  recordValueSchemaOf,
  titleOf,
} from "./schema.js";
import { TiersEditor } from "./tiers-editor.js";

export interface EditorProps {
  /** The key or field name; a unit comes from it. */
  name: string;
  schema: JsonSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  /** The control's accessible name. */
  label: string;
  /** Inside another editor, so the names of inner controls end with this one's label. */
  nested?: boolean;
  /** The setting's built-in value, the source of a list's first item. */
  defaultValue?: unknown;
  allowed?: readonly string[] | undefined;
}

type Editor = (props: EditorProps) => ReactElement;

/** The editor for a value of this schema, or undefined when no form fits it or any value inside it. */
function editorOf(schema: JsonSchema): Editor | undefined {
  if (schema.type === "boolean") return BooleanEditor;
  if (isNumeric(schema)) return NumberEditor;
  if (choicesOf(schema)) return ChoiceEditor;
  if (isModel(schema)) return ModelEditor;
  if (schema.type === "string") return StringEditor;
  if (nullableOf(schema)?.type === "string") return NullableStringEditor;
  const fields = fieldsOf(schema);
  if (fields.length > 0) {
    return fields.every((field) => editorOf(field.schema)) ? ObjectEditor : undefined;
  }
  if (modelChoiceRecordOf(schema)) return TiersEditor;
  const entry = recordValueSchemaOf(schema);
  if (entry) return editorOf(entry) && RecordEditor;
  const item = itemSchemaOf(schema);
  if (schema.type === "array" && item && editorOf(item)) return ListEditor;
  return undefined;
}

/**
 * The control for a value of this schema, or undefined when no control fits it yet, so the caller edits JSON. Call it
 * as a function, not as a component, to see that answer.
 */
export function valueEditor(props: EditorProps): ReactElement | undefined {
  const Editor = editorOf(props.schema);
  return Editor && <Editor {...props} />;
}

/** The name of an inner control: `item 2`, or `item 2 of Rungs of item 1` deeper down. */
const inside = ({ nested, label }: EditorProps, name: string) =>
  nested ? `${name} of ${label}` : name;

const None = () => <span className="text-sm text-muted">None</span>;

const swapped = <T,>(list: readonly T[], a: number, b: number): T[] =>
  list.with(a, list[b] as T).with(b, list[a] as T);

/**
 * React keys that follow each row through moves and removals, so a control's own state, such as the model field's
 * Custom mode, stays with its row; and focus for the row an Add makes.
 */
function useRows(length: number) {
  const keys = useRef<number[]>([]);
  const made = useRef(0);
  const focusNext = useRef(false);
  while (keys.current.length < length) keys.current.push(made.current++);
  keys.current.length = length;
  return {
    keys: keys.current,
    removed: (index: number) => {
      keys.current = keys.current.toSpliced(index, 1);
    },
    swapped: (a: number, b: number) => {
      keys.current = swapped(keys.current, a, b);
    },
    added: () => {
      focusNext.current = true;
    },
    /** The ref for the part of the new row whose first control takes the focus. */
    focus: (element: HTMLElement | null) => {
      if (!element || !focusNext.current) return;
      focusNext.current = false;
      element.querySelector<HTMLElement>("input, select, button")?.focus();
    },
  };
}

function ObjectEditor(props: EditorProps) {
  const { schema, value, onChange } = props;
  const object = isSchema(value) ? value : {};
  const fields = fieldsOf(schema);
  const support = useThinkingSupport(fields, object);
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {fields.map(({ name, schema: field, required }) => {
        const title = titleOf(field) ?? name;
        const label = inside(props, title);
        const has = Object.hasOwn(object, name);
        return (
          <div key={name} className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="flex min-w-32 items-center gap-1 text-sm">
              <span className="[overflow-wrap:anywhere]">{title}</span>
              <HelpTip label={title}>
                {descriptionOf(field) ?? <span className="text-muted">No description yet</span>}
              </HelpTip>
            </span>
            {has || required ? (
              valueEditor({
                name,
                schema:
                  name === "model" &&
                  (object.runtime === "codex" || object.runtime === "antigravity")
                    ? { ...field, format: undefined }
                    : field,
                value: object[name],
                allowed: name === "thinking" ? support?.levels : undefined,
                onChange: (next) => onChange({ ...object, [name]: next }),
                label,
                nested: true,
              })
            ) : (
              <span className="text-sm text-muted">Not set</span>
            )}
            {!required &&
              (has ? (
                <Button
                  aria-label={`Clear ${label}`}
                  onClick={() =>
                    onChange(Object.fromEntries(Object.entries(object).filter(([k]) => k !== name)))
                  }
                >
                  Clear
                </Button>
              ) : (
                <Button
                  aria-label={`Set ${label}`}
                  onClick={() => onChange({ ...object, [name]: blankOf(field) })}
                >
                  Set
                </Button>
              ))}
            {name === "thinking" && support?.warning}
          </div>
        );
      })}
    </div>
  );
}

/** Scalars one per row; objects and records in blocks that can move, since order can matter. */
function ListEditor(props: EditorProps) {
  const { name, schema, value, onChange, defaultValue } = props;
  const item = itemSchemaOf(schema) ?? {};
  const blocks = fieldsOf(item).length > 0 || recordValueSchemaOf(item) !== undefined;
  const items = Array.isArray(value) ? value : [];
  const rows = useRows(items.length);
  const canRemove = items.length > (typeof schema.minItems === "number" ? schema.minItems : 0);
  const canAdd = typeof schema.maxItems !== "number" || items.length < schema.maxItems;
  // Only an object is worth copying; a new scalar row starts empty.
  const added = !blocks
    ? blankOf(item)
    : items.length > 0
      ? items[items.length - 1]
      : Array.isArray(defaultValue) && defaultValue.length > 0
        ? defaultValue[0]
        : blankOf(item);
  const move = (from: number, to: number) => {
    rows.swapped(from, to);
    onChange(swapped(items, from, to));
  };
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {items.length === 0 && <None />}
      {items.map((current, index) => {
        const label = inside(props, `item ${index + 1}`);
        const editor = valueEditor({
          name,
          schema: item,
          value: current,
          onChange: (next) => onChange(items.with(index, next)),
          label,
          nested: true,
        });
        const remove = canRemove && (
          <Button
            aria-label={`Remove ${label}`}
            onClick={() => {
              rows.removed(index);
              onChange(items.toSpliced(index, 1));
            }}
          >
            Remove
          </Button>
        );
        const ref = index === items.length - 1 ? rows.focus : undefined;
        if (!blocks) {
          return (
            <div
              key={rows.keys[index]}
              ref={ref}
              className="flex min-w-0 flex-wrap items-center gap-2"
            >
              {editor}
              {remove}
            </div>
          );
        }
        return (
          <div
            key={rows.keys[index]}
            className="flex min-w-0 flex-col gap-2 rounded-md border border-line p-2"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-auto text-sm font-medium">Item {index + 1}</span>
              <Button
                aria-label={`Move up ${label}`}
                disabled={index === 0}
                onClick={() => move(index, index - 1)}
              >
                Move up
              </Button>
              <Button
                aria-label={`Move down ${label}`}
                disabled={index === items.length - 1}
                onClick={() => move(index, index + 1)}
              >
                Move down
              </Button>
              {remove}
            </div>
            <div ref={ref} className="min-w-0">
              {editor}
            </div>
          </div>
        );
      })}
      {canAdd && (
        <Button
          aria-label={`Add ${inside(props, "item")}`}
          className="self-start"
          onClick={() => {
            rows.added();
            onChange([...items, added]);
          }}
        >
          Add
        </Button>
      )}
    </div>
  );
}

function RecordEditor(props: EditorProps) {
  const { name, schema, value, onChange } = props;
  const entry = recordValueSchemaOf(schema) ?? {};
  // Sorted once, as the value shows; after that a renamed row keeps its place.
  const entries =
    value instanceof RecordDraft
      ? value.rows
      : isSchema(value)
        ? Object.keys(value)
            .sort()
            .map((key) => [key, value[key]] as const)
        : [];
  const set = (next: RecordDraft["rows"]) => onChange(new RecordDraft(next));
  const rows = useRows(entries.length);
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {entries.length === 0 && <None />}
      {entries.map(([key, current], index) => {
        const label = inside(props, `entry ${index + 1}`);
        return (
          <div
            key={rows.keys[index]}
            ref={index === entries.length - 1 ? rows.focus : undefined}
            // On a phone the name wraps above its value, so a line marks where each row ends.
            className="flex min-w-0 flex-wrap items-center gap-2 max-md:border-b max-md:border-line max-md:pb-2"
          >
            <Input
              value={key}
              onChange={(event) => set(entries.with(index, [event.target.value, current]))}
              placeholder="Name"
              aria-label={`Name of ${label}`}
              className="min-w-32 flex-1 font-mono"
            />
            {valueEditor({
              name,
              schema: entry,
              value: current,
              onChange: (next) => set(entries.with(index, [key, next])),
              label: `Value of ${label}`,
              nested: true,
            })}
            <Button
              aria-label={`Remove ${label}`}
              onClick={() => {
                rows.removed(index);
                set(entries.toSpliced(index, 1));
              }}
            >
              Remove
            </Button>
          </div>
        );
      })}
      <Button
        aria-label={`Add ${inside(props, "entry")}`}
        className="self-start"
        onClick={() => {
          rows.added();
          set([...entries, ["", blankOf(entry)]]);
        }}
      >
        Add
      </Button>
    </div>
  );
}
