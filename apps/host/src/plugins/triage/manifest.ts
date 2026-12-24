import type { HostPluginManifest } from "../types";

export const TRIAGE_PLUGIN_ID = "yuki.triage";
export const TRIAGE_ACTION_ID = "yuki.triage:run";

export const TRIAGE_MANIFEST: HostPluginManifest = {
  id: TRIAGE_PLUGIN_ID,
  name: "Task Triage",
  version: "1.0.0",
  description:
    "Read-only detection of duplicate, superseded, or severely drifted tasks and cleanup candidates with explicit rationale.",
  capabilities: [
    "storage:own",
    "wire:ops",
    "ui:actions",
    "workspace:read",
    "review:session",
  ],
  toggleable: true,
};
