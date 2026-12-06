import { Button, HelpTip, Input } from "@pi-spore/ui";
import { type ReactElement, useRef } from "react";
import { blankOf, RecordDraft } from "./draft.js";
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
  nullableOf,
  recordValueSchemaOf,
  titleOf,
} from "./schema.js";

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

/** Focuses the first control of the row an Add just made. */
function useFocusAdded() {
  const pending = useRef(false);
  return {
    added: () => {
      pending.current = true;
    },
    ref: (element: HTMLElement | null) => {
      if (!element || !pending.current) return;
      pending.current = false;
      element.querySelector<HTMLElement>("input, select, button")?.focus();
    },
  };
}

function ObjectEditor(props: EditorProps) {
  const { schema, value, onChange } = props;
  const object = isSchema(value) ? value : {};
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {fieldsOf(schema).map(({ name, schema: field, required }) => {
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
                schema: field,
                value: object[name],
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
  const focus = useFocusAdded();
  const canRemove = items.length > (typeof schema.minItems === "number" ? schema.minItems : 0);
  const canAdd = typeof schema.maxItems !== "number" || items.length < schema.maxItems;
  const first =
    Array.isArray(defaultValue) && defaultValue.length > 0 ? defaultValue[0] : blankOf(item);
  const move = (from: number, to: number) =>
    onChange(items.with(from, items[to]).with(to, items[from]));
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
            onClick={() => onChange(items.toSpliced(index, 1))}
          >
            Remove
          </Button>
        );
        const ref = index === items.length - 1 ? focus.ref : undefined;
        if (!blocks) {
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: items have no identity but their place
            <div key={index} ref={ref} className="flex min-w-0 flex-wrap items-center gap-2">
              {editor}
              {remove}
            </div>
          );
        }
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: items have no identity but their place
            key={index}
            ref={ref}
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
            {editor}
          </div>
        );
      })}
      {canAdd && (
        <Button
          aria-label={`Add ${inside(props, "item")}`}
          className="self-start"
          onClick={() => {
            focus.added();
            onChange([...items, items.length > 0 ? items[items.length - 1] : first]);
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
  const rows =
    value instanceof RecordDraft
      ? value.rows
      : isSchema(value)
        ? Object.keys(value)
            .sort()
            .map((key) => [key, value[key]] as const)
        : [];
  const set = (next: RecordDraft["rows"]) => onChange(new RecordDraft(next));
  const focus = useFocusAdded();
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {rows.length === 0 && <None />}
      {rows.map(([key, current], index) => {
        const label = inside(props, `entry ${index + 1}`);
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: a key being renamed must keep its row
            key={index}
            ref={index === rows.length - 1 ? focus.ref : undefined}
            // On a phone the name wraps above its value, so a line marks where each row ends.
            className="flex min-w-0 flex-wrap items-center gap-2 max-md:border-b max-md:border-line max-md:pb-2"
          >
            <Input
              value={key}
              onChange={(event) => set(rows.with(index, [event.target.value, current]))}
              placeholder="Name"
              aria-label={`Name of ${label}`}
              className="min-w-32 flex-1 font-mono"
            />
            {valueEditor({
              name,
              schema: entry,
              value: current,
              onChange: (next) => set(rows.with(index, [key, next])),
              label: `Value of ${label}`,
              nested: true,
            })}
            <Button aria-label={`Remove ${label}`} onClick={() => set(rows.toSpliced(index, 1))}>
              Remove
            </Button>
          </div>
        );
      })}
      <Button
        aria-label={`Add ${inside(props, "entry")}`}
        className="self-start"
        onClick={() => {
          focus.added();
          set([...rows, ["", blankOf(entry)]]);
        }}
      >
        Add
      </Button>
    </div>
  );
}
