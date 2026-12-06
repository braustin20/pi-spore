import { MODEL_TIERS } from "@pi-spore/shared";
import { Button, Input, ModelPicker, Notice, Select } from "@pi-spore/ui";
import { type ReactElement, useState } from "react";
import { useModels } from "./models.js";
import {
  choicesOf,
  isFraction,
  isModel,
  isNumeric,
  type JsonSchema,
  nullableOf,
  unitOf,
} from "./schema.js";

export interface EditorProps {
  /** The key or field name; a unit comes from it. */
  name: string;
  schema: JsonSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  /** The control's accessible name. */
  label: string;
}

const wide = "min-w-48 flex-1";

/**
 * The control for a value of this schema, or undefined when no control fits it yet, so the caller edits JSON. Call it
 * as a function, not as a component, to see that answer.
 */
export function valueEditor(props: EditorProps): ReactElement | undefined {
  const { schema } = props;
  if (schema.type === "boolean") return <BooleanEditor {...props} />;
  if (isNumeric(schema)) return <NumberEditor {...props} />;
  if (choicesOf(schema)) return <ChoiceEditor {...props} />;
  if (isModel(schema)) return <ModelEditor {...props} />;
  if (schema.type === "string") return <StringEditor {...props} />;
  const inner = nullableOf(schema);
  if (inner?.type === "string") return <StringEditor {...props} nullable />;
  return undefined;
}

function BooleanEditor({ value, onChange, label }: EditorProps) {
  return (
    <Select
      value={String(value)}
      onChange={(event) => onChange(event.target.value === "true")}
      aria-label={label}
      className={wide}
    >
      <option value="true">On</option>
      <option value="false">Off</option>
    </Select>
  );
}

function NumberEditor({ name, schema, value, onChange, label }: EditorProps) {
  const unit = unitOf(name);
  const step = schema.type === "integer" ? 1 : isFraction(schema) ? 0.01 : "any";
  return (
    <span className={`flex items-center gap-2 ${wide}`}>
      <Input
        type="number"
        value={typeof value === "number" ? value : ""}
        min={typeof schema.minimum === "number" ? schema.minimum : undefined}
        max={typeof schema.maximum === "number" ? schema.maximum : undefined}
        step={step}
        onChange={(event) => {
          const text = event.target.value;
          const number = Number(text);
          // Anything but a number stays text, so Save can say "Enter a number" instead of sending it.
          onChange(text.trim() !== "" && Number.isFinite(number) ? number : text);
        }}
        aria-label={label}
        className="min-w-0 flex-1"
      />
      {unit && <span className="text-sm text-muted">{unit}</span>}
    </span>
  );
}

function ChoiceEditor({ schema, value, onChange, label }: EditorProps) {
  const choices = choicesOf(schema) ?? [];
  const picked = choices.findIndex((choice) => choice.value === value);
  return (
    <Select
      value={picked < 0 ? "" : String(picked)}
      onChange={(event) => onChange(choices[Number(event.target.value)]?.value)}
      aria-label={label}
      className={wide}
    >
      {picked < 0 && (
        <option value="" disabled>
          {JSON.stringify(value)}
        </option>
      )}
      {choices.map((choice, index) => (
        <option key={String(choice.value)} value={String(index)}>
          {choice.title ?? String(choice.value)}
        </option>
      ))}
    </Select>
  );
}

function StringEditor({
  value,
  onChange,
  label,
  nullable = false,
}: EditorProps & { nullable?: boolean }) {
  return (
    <Input
      value={typeof value === "string" ? value : ""}
      onChange={(event) =>
        onChange(nullable && event.target.value === "" ? null : event.target.value)
      }
      placeholder={nullable ? "Empty uses the default" : undefined}
      aria-label={label}
      className={`${wide} font-mono`}
    />
  );
}

function ModelEditor({ value, onChange, label }: EditorProps) {
  const choices = useModels();
  const text = typeof value === "string" ? value : "";
  const listed = choices?.models.find((model) => `${model.provider}/${model.id}` === text);
  const [custom, setCustom] = useState(!listed);
  return (
    <div className={`flex flex-col gap-2 ${wide}`}>
      <div className="flex flex-wrap items-start gap-2">
        {/* Without the list, nothing can say whether Pi runs a model, so only the text field shows. */}
        {custom || !choices ? (
          <Input
            value={text}
            onChange={(event) => onChange(event.target.value)}
            placeholder="provider/id"
            aria-label={label}
            className={`${wide} font-mono`}
          />
        ) : (
          <ModelPicker
            value={text}
            label={listed ? (listed.name ?? text) : `${text} (not available)`}
            models={choices.models}
            tiers={MODEL_TIERS}
            onChange={onChange}
            tierError={choices.tierError}
            className={`h-auto min-h-8 py-1 [&>span]:whitespace-normal [&>span]:[overflow-wrap:anywhere] ${wide}`}
            aria-label={label}
          />
        )}
        {choices && (
          <Button onClick={() => setCustom(!custom)}>
            {custom ? "Pick from list" : "Custom…"}
          </Button>
        )}
      </div>
      {custom && choices && !listed && (
        <Notice tone="warn">Pi does not list this model, so Pi cannot run it.</Notice>
      )}
    </div>
  );
}
