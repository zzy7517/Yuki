import type { HostPluginManifest } from "../types";

export const DIFF_EXPLAIN_PLUGIN_ID = "yuki.diff-explain";
export const DIFF_EXPLAIN_ACTION_ID = "yuki.diff-explain:run";

export const DIFF_EXPLAIN_MANIFEST: HostPluginManifest = {
  id: DIFF_EXPLAIN_PLUGIN_ID,
  name: "Diff Explain",
  version: "1.0.0",
  description:
    "Logical-layer diff walkthrough, per-file viewed progress tracking, and read-only selection explanation.",
  capabilities: [
    "storage:own",
    "wire:ops",
    "ui:actions",
    "workspace:read",
    "review:session",
  ],
  toggleable: true,
};
