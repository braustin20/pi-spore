import { defineInterface } from "@pi-spore/module-api";
import type { ReactElement } from "react";
import type { statusTone } from "./run-agents.js";
import type { graphInput } from "./run-view.js";

export type RunGraphInput = ReturnType<typeof graphInput>;
export type RunGraphView = (input: RunGraphInput, tone: typeof statusTone) => ReactElement | null;

export const RunViewKey = defineInterface<{ setGraph(view: RunGraphView): void }>("runs", "view");
