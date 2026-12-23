/** Capabilities a Yuki host plugin declares upfront before activation. */
export type HostPluginCapability =
  | "history:read"
  | "storage:own"
  | "mcp:tools"
  | "prompt:note"
  | "events:listen"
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
  /** Optional settings surface identifier managing this plugin when `toggleable` is false. */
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
 * Match `show_widget` regardless of whether a runtime reports the bare name or an MCP-prefixed
 * name such as `mcp__yuki__show_widget`.
 */
export function isShowWidgetTool(name: string): boolean {
  return name === "show_widget" || name.split("__").at(-1) === "show_widget";
}
