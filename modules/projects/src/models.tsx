import type { ModelChoices } from "@pi-spore/shared";
import { createContext, useContext } from "react";

/** The models Pi lists, or undefined while they load or when the load failed. */
export const ModelsContext = createContext<ModelChoices | undefined>(undefined);

export const useModels = () => useContext(ModelsContext);
