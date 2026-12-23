import type { HostPluginManifest } from "../types";

export const GENERATIVE_UI_PLUGIN_ID = "yuki.generative-ui";

export const GENERATIVE_UI_MANIFEST: HostPluginManifest = {
  id: GENERATIVE_UI_PLUGIN_ID,
  name: "Generative UI",
  version: "1.0.0",
  description:
    "Lets agents render interactive inline charts, diagrams, calculators, tables, and decision forms inside Yuki's sandboxed chat widget.",
  capabilities: ["mcp:tools"],
  toggleable: true,
};
