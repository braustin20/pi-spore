import { useSettingsModels } from "@pi-spore/module-api";
import { MODEL_TIERS } from "@pi-spore/shared";
import { Button, Input, ModelPicker, Notice, Select } from "@pi-spore/ui";
import { useState } from "react";
import { NumberDraft } from "./draft.js";
import { listedModel } from "./models.js";
import { choicesOf, isFraction, unitOf } from "./schema.js";
import type { EditorProps } from "./setting-editors.js";

const wide = "min-w-48 flex-1";

export function BooleanEditor({ value, onChange, label }: EditorProps) {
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

export function NumberEditor({ name, schema, value, onChange, label }: EditorProps) {
  const unit = unitOf(name);
  const step = schema.type === "integer" ? 1 : isFraction(schema) ? 0.01 : "any";
  return (
    <span className={`flex items-center gap-2 ${wide}`}>
      <Input
        type="number"
        value={value instanceof NumberDraft ? value.text : typeof value === "number" ? value : ""}
        min={typeof schema.minimum === "number" ? schema.minimum : undefined}
        max={typeof schema.maximum === "number" ? schema.maximum : undefined}
        step={step}
        onChange={(event) => {
          const text = event.target.value;
          const number = Number(text);
          // Anything but a number stays a draft, so Save can say "Enter a number" instead of sending it.
          onChange(text.trim() !== "" && Number.isFinite(number) ? number : new NumberDraft(text));
        }}
        aria-label={label}
        className="min-w-0 flex-1"
      />
      {unit && <span className="text-sm text-muted">{unit}</span>}
    </span>
  );
}

export function ChoiceEditor({ schema, value, onChange, label, allowed }: EditorProps) {
  const all = choicesOf(schema) ?? [];
  const choices = allowed ? all.filter((choice) => allowed.includes(String(choice.value))) : all;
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
          {all.find((choice) => choice.value === value)?.title ?? JSON.stringify(value)}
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

export function StringEditor({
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

export const NullableStringEditor = (props: EditorProps) => <StringEditor {...props} nullable />;

export function ModelEditor({ value, onChange, label }: EditorProps) {
  const { list: choices, picker, unavailable } = useSettingsModels();
  const text = typeof value === "string" ? value : "";
  const listed = listedModel(choices, text);
  const [custom, setCustom] = useState(!listed && text !== "" && !unavailable(text));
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
            label={
              listed
                ? (listed.name ?? text)
                : text === ""
                  ? "Pick a model"
                  : `${text} (not available)`
            }
            status={picker}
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
        <Notice tone="warn">
          {unavailable(text.trim())
            ? "This server does not offer that model. Refresh models or choose another model."
            : "Pi does not list this model, so Pi cannot run it."}
        </Notice>
      )}
    </div>
  );
}
