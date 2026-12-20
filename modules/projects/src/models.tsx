import type { ModelChoices } from "@pi-spore/shared";
import { Notice } from "@pi-spore/ui";
import { createContext, useContext } from "react";
import { type Field, isModel, isSchema, type JsonSchema } from "./schema.js";

/** The models Pi lists, or undefined while they load or when the load failed. */
export const ModelsContext = createContext<ModelChoices | undefined>(undefined);

export const useModels = () => useContext(ModelsContext);

export const listedModel = (choices: ModelChoices | undefined, ref: string) =>
  choices?.models.find((model) => `${model.provider}/${model.id}` === ref);

function thinkingSupport(choices: ModelChoices, { model, thinking }: JsonSchema) {
  if (typeof model !== "string") return;
  const levels = listedModel(choices, model)?.thinkingLevels;
  if (!levels?.length) return { model };
  return { model, levels, invalid: !levels.some((level) => level === thinking) };
}

export function useThinkingSupport(fields: Field[], value: JsonSchema) {
  const choices = useModels();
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
