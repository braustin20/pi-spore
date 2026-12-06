import {
  choicesOf,
  fieldsOf,
  isNumeric,
  isSchema,
  itemSchemaOf,
  type JsonSchema,
  nullableOf,
  recordValueSchemaOf,
} from "./schema.js";

/** A number field's text that is not a number yet. */
export class NumberDraft {
  constructor(readonly text: string) {}
}

/** A record's rows while they are edited: in their own order, and with names that may repeat. */
export class RecordDraft {
  constructor(readonly rows: readonly (readonly [string, unknown])[]) {}
}

/** A value with a name typed in its Add field that was not added yet, so Save must not drop it unseen. */
export class AddingDraft {
  constructor(
    readonly value: unknown,
    readonly adding: string,
  ) {}
}

/** The value a form draft stands for, or an error that says what to fix before it can be sent. */
export function finishDraft(value: unknown): unknown {
  if (value instanceof NumberDraft) throw new Error("Enter a number");
  if (value instanceof AddingDraft) {
    if (value.adding.trim() !== "") throw new Error(`Add ${value.adding.trim()}, or clear it`);
    return finishDraft(value.value);
  }
  if (value instanceof RecordDraft) {
    const names = new Set(value.rows.map(([name]) => name));
    if (names.size !== value.rows.length) throw new Error("Each name must be different");
    return Object.fromEntries(value.rows.map(([name, entry]) => [name, finishDraft(entry)]));
  }
  if (Array.isArray(value)) return value.map(finishDraft);
  if (isSchema(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]) => [name, finishDraft(entry)]),
    );
  }
  return value;
}

/** Why JSON text cannot go back to its form: a form would read a value of the wrong shape as empty, and Save would
 * then send that. */
export function formShapeError(schema: JsonSchema, value: unknown): string | undefined {
  const object = fieldsOf(schema).length > 0 || recordValueSchemaOf(schema) !== undefined;
  if (object && !isSchema(value)) return "The form needs a JSON object here";
  if (schema.type === "array" && !Array.isArray(value)) return "The form needs a JSON list here";
  return undefined;
}

/** A new value of this schema for the user to fill in. */
export function blankOf(schema: JsonSchema): unknown {
  const choices = choicesOf(schema);
  if (choices) return choices[0]?.value;
  if (schema.type === "boolean") return false;
  if (isNumeric(schema)) return new NumberDraft("");
  if (schema.type === "string") return "";
  if (nullableOf(schema)) return null;
  const item = itemSchemaOf(schema);
  if (schema.type === "array" && item) {
    const length = typeof schema.minItems === "number" ? schema.minItems : 0;
    return Array.from({ length }, () => blankOf(item));
  }
  const fields = fieldsOf(schema);
  if (fields.length === 0 && !recordValueSchemaOf(schema)) return undefined;
  return Object.fromEntries(
    fields.filter((field) => field.required).map((field) => [field.name, blankOf(field.schema)]),
  );
}
