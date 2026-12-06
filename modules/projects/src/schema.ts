/** A JSON Schema node, as a setting entry carries it. */
export type JsonSchema = Readonly<Record<string, unknown>>;

export const isSchema = (value: unknown): value is JsonSchema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export const titleOf = (schema: JsonSchema): string | undefined => text(schema.title);

export const descriptionOf = (schema: JsonSchema): string | undefined => text(schema.description);

export interface Choice {
  value: unknown;
  title: string | undefined;
  description: string | undefined;
}

/** The literals of an `anyOf` whose every branch is a `const`, or undefined for any other schema. */
export function choicesOf(schema: JsonSchema): Choice[] | undefined {
  const branches = schema.anyOf;
  if (!Array.isArray(branches) || branches.length === 0) return undefined;
  if (!branches.every((branch) => isSchema(branch) && "const" in branch)) return undefined;
  return (branches as JsonSchema[]).map((branch) => ({
    value: branch.const,
    title: titleOf(branch),
    description: descriptionOf(branch),
  }));
}

/** The other branch of an `anyOf` of `null` and one schema, as in an optional path. */
export function nullableOf(schema: JsonSchema): JsonSchema | undefined {
  const branches = schema.anyOf;
  if (!Array.isArray(branches) || branches.length !== 2) return undefined;
  const rest = branches.filter((branch) => !(isSchema(branch) && branch.type === "null"));
  return rest.length === 1 && isSchema(rest[0]) ? rest[0] : undefined;
}

export const isNumeric = (schema: JsonSchema): boolean =>
  schema.type === "integer" || schema.type === "number";

/** A `provider/id` string. */
export const isModel = (schema: JsonSchema): boolean =>
  schema.type === "string" && schema.format === "model";

export interface Field {
  name: string;
  schema: JsonSchema;
  required: boolean;
}

/** The declared fields of an object schema, in schema order. */
export function fieldsOf(schema: JsonSchema): Field[] {
  const properties = schema.properties;
  if (!isSchema(properties)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(properties)
    .filter((entry): entry is [string, JsonSchema] => isSchema(entry[1]))
    .map(([name, field]) => ({ name, schema: field, required: required.includes(name) }));
}

export const itemSchemaOf = (schema: JsonSchema): JsonSchema | undefined =>
  isSchema(schema.items) ? schema.items : undefined;

/** The schema of every value of a record: `additionalProperties`, or its one `patternProperties` entry. */
export function recordValueSchemaOf(schema: JsonSchema): JsonSchema | undefined {
  if (isSchema(schema.additionalProperties)) return schema.additionalProperties;
  const patterns = isSchema(schema.patternProperties)
    ? Object.values(schema.patternProperties)
    : [];
  return patterns.length === 1 && isSchema(patterns[0]) ? patterns[0] : undefined;
}

/** The choices of every value of a record keyed by `provider/id`, as in the tier list, or undefined for any other schema. */
export function modelChoiceRecordOf(schema: JsonSchema): Choice[] | undefined {
  const names = schema.propertyNames;
  if (!isSchema(names) || names.format !== "model") return undefined;
  const entry = recordValueSchemaOf(schema);
  return entry && choicesOf(entry);
}

/** A share from 0 to 1, with 0 itself allowed or not. */
export const isFraction = (schema: JsonSchema): boolean =>
  (schema.minimum === 0 || schema.exclusiveMinimum === 0) && schema.maximum === 1;

export type Unit = "seconds" | "minutes" | "hours" | "days" | "bytes";

/** The unit a key's last segment names, as in `usageMaxAgeMinutes` or `retention.days`. */
export function unitOf(key: string): Unit | undefined {
  const last = key.slice(key.lastIndexOf(".") + 1);
  for (const unit of ["seconds", "minutes", "hours", "days", "bytes"] as const) {
    if (last === unit || last.endsWith(unit.charAt(0).toUpperCase() + unit.slice(1))) return unit;
  }
  return undefined;
}
