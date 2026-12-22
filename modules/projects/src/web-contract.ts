import { defineInterface } from "@pi-spore/module-api";
import type { ComponentType, PropsWithChildren } from "react";

/** A panel another web module adds to the Settings page, such as Role models. */
export interface SettingsSection {
  id: string;
  /** Lower comes first. */
  order: number;
  component: ComponentType;
  externalAgentLink?: ComponentType;
}

export interface SettingsPageView {
  addSection(section: SettingsSection): void;
  addExternalAgentsPage(page: ComponentType<PropsWithChildren>): void;
}

export const SettingsPageKey = defineInterface<SettingsPageView>("projects", "settings-page");
