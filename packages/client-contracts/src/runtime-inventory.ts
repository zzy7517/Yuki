/** Descriptive metadata only. Tool schemas, credentials and configuration stay on the machine. */
export type InventoryKind = "commands" | "skills" | "mcpServers" | "tools";
export interface InventoryItem {
  name: string;
  description?: string;
  aliases?: readonly string[];
  argumentHint?: string;
  source?: string;
  path?: string;
  scope?: string;
  plugin?: string;
  enabled?: boolean;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
  status?: string;
  authStatus?: string;
  toolCount?: number;
  mcpServerId?: string;
  active?: boolean;
  loaded?: boolean;
}
export type RuntimeList =
  | {
      kind: "ok";
      view: string;
      observedAt: string;
      partial: boolean;
      items: InventoryItem[];
    }
  | { kind: "unsupported" | "unavailable"; code: string };
export interface SlashList {
  commands: {
    name: string;
    description?: string;
    argumentHint?: string;
    uncertain?: boolean;
  }[];
  status?: "ok" | "partial" | "unavailable" | "unsupported";
}
