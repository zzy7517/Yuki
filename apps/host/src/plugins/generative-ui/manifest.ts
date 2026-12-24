import type { HostPluginManifest } from "../types";

export const GENERATIVE_UI_PLUGIN_ID = "yuki.generative-ui";

export const GENERATIVE_UI_MANIFEST: HostPluginManifest = {
  id: GENERATIVE_UI_PLUGIN_ID,
  name: "Generative UI",
  version: "2.0.0",
  description:
    "Lets agents render native OpenUI Lang views (inline code diffs with modification explanations, walkthroughs, checklists, tables) and sandboxed HTML widgets directly in chat.",
  capabilities: ["mcp:tools", "workspace:read", "wire:ops"],
  toggleable: true,
};
