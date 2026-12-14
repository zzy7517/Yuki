/**
 * The `mcp` target: the host's own catalog of MCP servers, as the settings page sees it.
 *
 * A server is a command (stdio) or a URL (http or sse), on or off, ticked for the agents whose
 * new sessions receive it. Header values, environment values and OAuth tokens stay on the host:
 * a view names the headers and says whether anyone has signed in, and nothing more.
 */

export type McpTransport = "stdio" | "http" | "sse";

/** `none`: no sign-in. `needs_login`: a URL asked for one and nobody has. `signed_in`: the host has. */
export type McpAuthState = "none" | "signed_in" | "needs_login";

export interface McpServerView {
  id: string;
  name: string;
  enabled: boolean;
  /** A command the session starts itself, in its project directory, instead of the shared router. */
  direct: boolean;
  transport: McpTransport;
  /** The command, for stdio. Null for a URL. */
  command: string | null;
  args: string[];
  /** Whether a command has environment values saved. The values are not here. */
  hasEnv: boolean;
  /** The URL, for http or sse. Null for a command. */
  url: string | null;
  /** Header names, not their values. */
  headerNames: string[];
  /** Agents this server is ticked for, by id. */
  agents: string[];
  /** Tool names the router neither lists nor runs. */
  disabledTools: string[];
  auth: McpAuthState;
}

export interface McpResults {
  add: { server: McpServerView };
  update: { server: McpServerView };
  remove: { id: string };
  login: { pendingId: string; authorizationUrl: string };
  completeLogin: { ok: true };
  logout: Record<string, never>;
}

export interface McpArgs {
  add: {
    name: string;
    transport: string;
    command?: string | null;
    args?: string[];
    env?: Record<string, string>;
    url?: string | null;
    headers?: Record<string, string>;
    agents?: string[];
    enabled?: boolean;
    direct?: boolean;
    disabledTools?: string[];
  };
  update: {
    id: string;
    name?: string;
    transport?: string;
    command?: string | null;
    args?: string[];
    env?: Record<string, string>;
    url?: string | null;
    headers?: Record<string, string>;
    agents?: string[];
    enabled?: boolean;
    direct?: boolean;
    disabledTools?: string[];
  };
  remove: { id: string };
  login: { id: string };
  completeLogin: { id: string; callback: string };
  logout: { id: string };
}
