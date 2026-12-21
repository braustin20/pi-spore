import { Button, Chip, HelpTip } from "@pi-spore/ui";
import { type ReactNode, useState } from "react";
import { AddingDraft } from "./draft.js";
import { useModels, useUnavailableModel } from "./models.js";
import { ChoiceEditor, ModelEditor } from "./scalar-editors.js";
import {
  type Choice,
  isSchema,
  type JsonSchema,
  modelChoiceRecordOf,
  recordValueSchemaOf,
} from "./schema.js";
import type { EditorProps } from "./setting-editors.js";

// The router's pattern for a model name. Only a new name is checked: an older file may hold names that fail it.
const MODEL_REF = /^[^/\s]+\/\S+$/;

const wrap = "min-w-0 flex-1 basis-48 font-mono text-sm [overflow-wrap:anywhere]";

const titleIn = (choices: Choice[], value: unknown) => {
  const choice = choices.find((candidate) => candidate.value === value);
  return choice?.title ?? JSON.stringify(value);
};

/** Built-in models the list leaves out. */
const removedFrom = (tiers: JsonSchema, builtIn: JsonSchema) =>
  Object.keys(builtIn).filter((model) => !Object.hasOwn(tiers, model));

function Origin({
  model,
  tier,
  builtIn,
  choices,
}: {
  model: string;
  tier: unknown;
  builtIn: JsonSchema;
  choices: Choice[];
}) {
  if (!Object.hasOwn(builtIn, model)) return <Chip tone="accent">yours</Chip>;
  if (builtIn[model] === tier) return <Chip>built-in</Chip>;
  return (
    <Chip tone="accent" title={`built-in: ${titleIn(choices, builtIn[model])}`}>
      changed
    </Chip>
  );
}

/** The models grouped by tier, strongest first, each with its origin and whether Pi lists it. */
function TierGroups({
  choices,
  tiers,
  builtIn,
  controls,
}: {
  choices: Choice[];
  tiers: JsonSchema;
  builtIn: JsonSchema;
  controls?: (model: string) => ReactNode;
}) {
  const models = useModels();
  const listed = models && new Set(models.models.map((model) => `${model.provider}/${model.id}`));
  const names = Object.keys(tiers).sort();
  const groups = choices.toReversed().map((choice) => ({
    title: choice.title ?? String(choice.value),
    description: choice.description,
    models: names.filter((model) => tiers[model] === choice.value),
  }));
  // A tier typed in JSON that is not a choice still shows, so Save never sends a row the form hides.
  const unknown = names.filter((model) => !choices.some((choice) => choice.value === tiers[model]));
  groups.push({ title: "Unknown tier", description: undefined, models: unknown });
  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      {groups
        .filter((group) => group.models.length > 0)
        .map((group) => (
          <section key={group.title} className="flex min-w-0 flex-col gap-1">
            <h4 className="m-0 flex items-center gap-1 text-sm font-medium">
              {group.title}
              {group.description && <HelpTip label={group.title}>{group.description}</HelpTip>}
            </h4>
            {group.models.map((model) => (
              <div
                key={model}
                className="flex min-w-0 flex-wrap items-center gap-2 border-b border-line pb-1"
              >
                <code className={wrap}>{model}</code>
                <span className="flex gap-1">
                  <Origin model={model} tier={tiers[model]} builtIn={builtIn} choices={choices} />
                  {listed && !listed.has(model) && <Chip tone="warn">not available</Chip>}
                </span>
                {controls?.(model)}
              </div>
            ))}
          </section>
        ))}
    </div>
  );
}

/** The tier list for reading, or undefined when the schema is not a record of model tiers. */
export function tiersValue(
  schema: JsonSchema,
  value: JsonSchema,
  defaultValue: unknown,
): ReactNode | undefined {
  const choices = modelChoiceRecordOf(schema);
  if (!choices) return undefined;
  const builtIn = isSchema(defaultValue) ? defaultValue : {};
  const removed = removedFrom(value, builtIn);
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <TierGroups choices={choices} tiers={value} builtIn={builtIn} />
      {removed.length > 0 && (
        <p className="m-0 text-sm text-muted [overflow-wrap:anywhere]">
          Removed built-ins: {removed.join(", ")}
        </p>
      )}
    </div>
  );
}

export function TiersEditor({ name, schema, value, onChange, defaultValue }: EditorProps) {
  const choices = modelChoiceRecordOf(schema) ?? [];
  const tierSchema = recordValueSchemaOf(schema) ?? {};
  const record = value instanceof AddingDraft ? value.value : value;
  const tiers = isSchema(record) ? record : {};
  const model = value instanceof AddingDraft ? value.adding : "";
  const builtIn = isSchema(defaultValue) ? defaultValue : {};
  const set = (next: JsonSchema, adding = model) =>
    onChange(adding === "" ? next : new AddingDraft(next, adding));
  const [tier, setTier] = useState(choices[0]?.value);
  const unavailable = useUnavailableModel();
  const added = model.trim();
  const taken = Object.hasOwn(tiers, added);
  const malformed = added !== "" && !MODEL_REF.test(added);
  const removed = removedFrom(tiers, builtIn);
  const tierEditor = (label: string, current: unknown, set: (next: unknown) => void) => (
    <ChoiceEditor name={name} schema={tierSchema} value={current} onChange={set} label={label} />
  );
  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      <TierGroups
        choices={choices}
        tiers={tiers}
        builtIn={builtIn}
        controls={(row) => (
          <span className="flex min-w-0 flex-1 basis-64 flex-wrap items-center gap-2">
            {tierEditor(`Tier of ${row}`, tiers[row], (next) => set({ ...tiers, [row]: next }))}
            <Button
              aria-label={`Remove ${row}`}
              onClick={() =>
                set(Object.fromEntries(Object.entries(tiers).filter(([key]) => key !== row)))
              }
            >
              Remove
            </Button>
          </span>
        )}
      />
      {removed.length > 0 && (
        <section className="flex min-w-0 flex-col gap-1">
          <h4 className="m-0 text-sm font-medium text-muted">Removed built-ins</h4>
          {removed.map((row) => (
            <div key={row} className="flex min-w-0 flex-wrap items-center gap-2 text-muted">
              <code className={wrap}>{row}</code>
              <span className="text-sm">{titleIn(choices, builtIn[row])}</span>
              <Button
                aria-label={`Restore ${row}`}
                onClick={() => set({ ...tiers, [row]: builtIn[row] })}
              >
                Restore
              </Button>
            </div>
          ))}
        </section>
      )}
      <section className="flex min-w-0 flex-col gap-1">
        <h4 className="m-0 text-sm font-medium">Add model</h4>
        <div className="flex min-w-0 flex-wrap items-start gap-2">
          <ModelEditor
            name={name}
            schema={{ type: "string", format: "model" }}
            value={model}
            onChange={(next) => set(tiers, typeof next === "string" ? next : "")}
            label="Model to add"
          />
          {tierEditor("Tier of the model to add", tier, setTier)}
          <Button
            disabled={added === "" || taken || malformed || unavailable?.(added)}
            onClick={() => set({ ...tiers, [added]: tier }, "")}
          >
            Add
          </Button>
          {model !== "" && (
            <Button aria-label="Clear the model to add" onClick={() => set(tiers, "")}>
              Clear
            </Button>
          )}
        </div>
        {taken && <p className="m-0 text-sm text-muted">Already in the list</p>}
        {malformed && <p className="m-0 text-sm text-muted">Write it as provider/id</p>}
      </section>
    </div>
  );
}
