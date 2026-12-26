import type { ComponentType, ReactNode } from "react";
import type { WebPage } from "./modules.js";

export interface SidebarContent {
  projects: ReactNode;
  external: ReactNode;
  destinations: { label: string; href: string }[];
  title?: ReactNode;
}

export interface ShellPage extends WebPage {
  sidebar?: ComponentType<{ children: (content: SidebarContent) => ReactNode }>;
}
