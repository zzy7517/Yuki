import type { HostPluginManifest } from "../types";

export const MEMORY_LOG_PLUGIN_ID = "yuki.memory-log";

export const MEMORY_LOG_MANIFEST: HostPluginManifest = {
  id: MEMORY_LOG_PLUGIN_ID,
  name: "SQLite Memory Log",
  version: "1.0.0",
  description:
    "Lossless SQLite event log with FTS5 search, L1 session directory pointers, L0 hot cache, and scope-isolated MCP tools.",
  capabilities: [
    "history:read",
    "storage:own",
    "mcp:tools",
    "prompt:note",
    "wire:ops",
  ],
  toggleable: false,
  managedBy: "memory",
};
