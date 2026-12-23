/** Capabilities a Yuki host plugin declares upfront before activation. */
export type HostPluginCapability =
  | "history:read"
  | "storage:own"
  | "mcp:tools"
  | "prompt:note"
  | "wire:ops";

/** Runtime status of one registered host plugin as shown on the wire. */
export interface HostPluginView {
  id: string;
  name: string;
  version: string;
  description: string;
  capabilities: HostPluginCapability[];
  enabled: boolean;
  /** False when another dedicated settings surface controls activation (e.g. Memory). */
  toggleable: boolean;
  /** Optional settings section identifier managing this plugin when `toggleable` is false. */
  managedBy?: string;
}

export interface HostPluginsArgs {
  list: Record<string, never>;
  setEnabled: { pluginId: string; enabled: boolean };
}

export interface HostPluginsResults {
  list: { plugins: HostPluginView[] };
  setEnabled: { plugin: HostPluginView };
}

/**
 * Match Yuki's `show_widget` tool whether reported bare (`show_widget`) or under Yuki's
 * MCP bridge (`mcp__yuki__show_widget` / `yuki__show_widget`), without accepting arbitrary
 * third-party MCP server tool names.
 */
export function isShowWidgetTool(name: string): boolean {
  return (
    name === "show_widget" ||
    name === "mcp__yuki__show_widget" ||
    name === "yuki__show_widget"
  );
}
