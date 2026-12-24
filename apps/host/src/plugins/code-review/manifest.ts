import type { HostPluginManifest } from "../types";

export const CODE_REVIEW_PLUGIN_ID = "yuki.code-review";
export const CODE_REVIEW_ACTION_ID = "yuki.code-review:run";

export const CODE_REVIEW_MANIFEST: HostPluginManifest = {
  id: CODE_REVIEW_PLUGIN_ID,
  name: "Code Review",
  version: "1.0.0",
  description:
    "Independent read-only second-perspective code review with persisted per-diff findings and inline fix suggestions.",
  capabilities: [
    "storage:own",
    "wire:ops",
    "ui:actions",
    "events:read",
    "workspace:read",
    "review:session",
  ],
  toggleable: true,
};
