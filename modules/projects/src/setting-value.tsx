import { Chip } from "@pi-spore/ui";
import { Fragment, type ReactNode } from "react";
import { useThinkingSupport } from "./models.js";
import {
  choicesOf,
  fieldsOf,
  isFraction,
  isSchema,
  itemSchemaOf,
  type JsonSchema,
  recordValueSchemaOf,
  titleOf,
  unitOf,
} from "./schema.js";
import { tiersValue } from "./tiers-editor.js";

const wrap = "[overflow-wrap:anywhere]";

const BYTE_UNITS = [
  ["GiB", 1024 ** 3],
  ["MiB", 1024 ** 2],
  ["KiB", 1024],
] as const;

function formatNumber(name: string, schema: JsonSchema, value: number): string {
  const unit = unitOf(name);
  if (unit === "bytes") {
    const whole = BYTE_UNITS.find(([, size]) => value >= size && value % size === 0);
    return whole ? `${value / whole[1]} ${whole[0]}` : `${value} bytes`;
  }
  // No rounding: 0.004 must not read as 0%, nor 0.999 as 100%. The precision drops float noise like 7.000000000000001.
  const shown = isFraction(schema)
    ? `${value} (${Number((value * 100).toPrecision(12))}%)`
    : String(value);
  if (!unit) return shown;
  return `${shown} ${value === 1 ? unit.slice(0, -1) : unit}`;
}

const None = () => <span className="text-muted">None</span>;

/** Quotes a string whose whitespace would not show, such as a trailing space that makes an allowed login differ. */
const visible = (text: string): string =>
  text === "" || text.trim() !== text || /\s{2}|[^\S ]/.test(text) ? JSON.stringify(text) : text;

interface Row {
  key: string;
  label: ReactNode;
  /** The name a unit comes from. */
  name: string;
  schema: JsonSchema;
  value: unknown;
}

function Rows({ rows }: { rows: Row[] }) {
  return (
    // The value column keeps its min-content, so long labels wrap instead of pushing values out of the cell.
    <dl className="m-0 grid grid-cols-[auto_minmax(min-content,1fr)] gap-x-3 gap-y-1">
      {rows.map(({ key, label, name, schema, value }) => {
        // A nested object or list of objects goes under its label, where it has the full width.
        const below = isSchema(value) || (Array.isArray(value) && value.some(isSchema));
        return (
          <Fragment key={key}>
            <dt className={`text-muted ${wrap} ${below ? "col-span-2" : ""}`}>{label}</dt>
            <dd className={`m-0 min-w-0 ${below ? "col-span-2" : ""}`}>
              <SettingValue name={name} schema={schema} value={value} />
            </dd>
          </Fragment>
        );
      })}
    </dl>
  );
}

function ObjectValue({ schema, value }: { schema: JsonSchema; value: JsonSchema }) {
  const fields = fieldsOf(schema).filter((field) => Object.hasOwn(value, field.name));
  const declared = new Set(fields.map((field) => field.name));
  const rows: Row[] = fields.map((field) => ({
    key: field.name,
    label: titleOf(field.schema) ?? field.name,
    name: field.name,
    schema: field.schema,
    value: value[field.name],
  }));
  for (const name of Object.keys(value)) {
    if (!declared.has(name))
      rows.push({ key: name, label: name, name, schema: {}, value: value[name] });
  }
  const support = useThinkingSupport(fields, value);
  return (
    <>
      <Rows rows={rows} />
      {support?.warning}
    </>
  );
}

/**
 * A value shown for reading, picked by its schema, else by its own type. `name` is the key or field name, and
 * `defaultValue` the setting's built-in value.
 */
export function SettingValue({
  name,
  schema,
  value,
  defaultValue,
}: {
  name: string;
  schema: JsonSchema;
  value: unknown;
  defaultValue?: unknown;
}) {
  if (value === null || value === undefined) return <None />;
  const choice = choicesOf(schema)?.find((candidate) => candidate.value === value);
  if (choice) return <span>{choice.title ?? String(value)}</span>;
  if (typeof value === "boolean") return <span>{value ? "On" : "Off"}</span>;
  if (typeof value === "number") return <span>{formatNumber(name, schema, value)}</span>;
  if (typeof value === "string") {
    return <code className={`whitespace-pre-wrap ${wrap}`}>{visible(value)}</code>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <None />;
    if (value.every((item) => typeof item === "string")) {
      return (
        <span className="flex flex-wrap gap-1">
          {value.map((item, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a read-only list that never reorders
            <Chip key={index} mono className={`whitespace-pre-wrap ${wrap}`}>
              {visible(item)}
            </Chip>
          ))}
        </span>
      );
    }
    if (value.every(isSchema)) {
      const item = itemSchemaOf(schema) ?? {};
      return (
        <div className="flex flex-col gap-2">
          {value.map((entry, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a read-only list that never reorders
            <div key={index} className="rounded-md border border-line px-2 py-1.5">
              <ObjectValue schema={item} value={entry} />
            </div>
          ))}
        </div>
      );
    }
  } else if (isSchema(value)) {
    const tiers = tiersValue(schema, value, defaultValue);
    if (tiers) return tiers;
    const entrySchema = recordValueSchemaOf(schema);
    if (!entrySchema) return <ObjectValue schema={schema} value={value} />;
    const keys = Object.keys(value).sort();
    if (keys.length === 0) return <None />;
    return (
      <Rows
        rows={keys.map((key) => ({
          key,
          label: <code className="text-fg">{key}</code>,
          name,
          schema: entrySchema,
          value: value[key],
        }))}
      />
    );
  }
  return (
    <pre className={`m-0 font-mono text-xs whitespace-pre-wrap ${wrap}`}>
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
