import { SettingsModelsContext } from "@pi-spore/module-api";
import { isNativeRuntime, type ModelChoices } from "@pi-spore/shared";
import { Notice } from "@pi-spore/ui";
import { useContext } from "react";
import {
  type Field,
  fieldsOf,
  isModel,
  isSchema,
  itemSchemaOf,
  type JsonSchema,
  modelChoiceRecordOf,
} from "./schema.js";

/** The models Pi lists, or undefined while they load or when the load failed. */
export const useModels = () => useContext(SettingsModelsContext)?.list;

export const listedModel = (choices: ModelChoices | undefined, ref: string) =>
  choices?.models.find((model) => `${model.provider}/${model.id}` === ref);

export function useUnavailableModel() {
  return useContext(SettingsModelsContext)?.unavailable;
}

export function modelRefs(schema: JsonSchema, value: unknown): string[] {
  if (isModel(schema) && typeof value === "string") return [value.trim()];
  const item = itemSchemaOf(schema);
  if (item && Array.isArray(value)) return value.flatMap((entry) => modelRefs(item, entry));
  if (!isSchema(value) || (typeof value.runtime === "string" && isNativeRuntime(value.runtime)))
    return [];
  if (modelChoiceRecordOf(schema)) return Object.keys(value).filter((key) => value[key] !== null);
  return fieldsOf(schema).flatMap((field) => modelRefs(field.schema, value[field.name]));
}

function thinkingSupport(choices: ModelChoices, { model, thinking, runtime }: JsonSchema) {
  if (typeof model !== "string" || (typeof runtime === "string" && isNativeRuntime(runtime)))
    return;
  const levels = listedModel(choices, model)?.thinkingLevels;
  if (!levels?.length) return { model };
  return { model, levels, invalid: !levels.some((level) => level === thinking) };
}

export function useThinkingSupport(fields: Field[], value: JsonSchema) {
  const choices = useModels();
  if (value.runtime === "codex" || value.runtime === "antigravity") {
    const levels = value.runtime === "codex" ? ["low", "medium", "high", "xhigh"] : ["low"];
    return {
      levels,
      warning: (
        <span className="text-sm text-muted">
          Native {value.runtime}/id · {levels.join(", ")}. CLI and login checked at launch.
        </span>
      ),
    };
  }
  if (
    !choices ||
    !fields.some((field) => field.name === "model" && isModel(field.schema)) ||
    !fields.some((field) => field.name === "thinking")
  )
    return;
  const support = thinkingSupport(choices, value);
  if (!support) return;
  const { model, levels, invalid } = support;
  if (!levels) {
    return {
      warning: (
        <Notice tone="warn" className="w-full">
          Thinking support unverified for {model}.
        </Notice>
      ),
    };
  }
  const { thinking } = value;
  return {
    levels,
    warning: invalid && (
      <Notice tone="warn" className="w-full">
        {typeof thinking === "string" && `${model} does not support ${thinking}. `}
        Choose a thinking level: {levels.join(", ")}.
      </Notice>
    ),
  };
}

export function hasUnsupportedThinking(choices: ModelChoices, value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.some(
    (item) =>
      isSchema(item) &&
      (thinkingSupport(choices, item)?.invalid || hasUnsupportedThinking(choices, item.rungs)),
  );
}
