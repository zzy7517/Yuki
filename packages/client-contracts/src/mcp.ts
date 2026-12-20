/**
 * The `mcp` target: the host's own catalog of MCP servers, as the settings page sees it.
 *
 * A server is a command (stdio) or a URL (http or sse), on or off, ticked for the agents whose
 * new sessions receive it. Header values, environment values and OAuth tokens stay on the host:
 * a view names them and says whether anyone has signed in, and nothing more.
 *
 * A server is checked by being asked for its tools, as a session asks it: the view carries how
 * that went and how many tools it has, and its tools are read one server at a time.
 *
 * The catalog does not read or write what the runtimes keep for themselves, but it can look at
 * their configuration files to list the servers they already have (`found`), and bring one of
 * those in (`import`). The MCP Registry is searched for servers to add (`market`).
 */

export type McpTransport = "stdio" | "http" | "sse";

/** `none`: no sign-in. `needs_login`: a URL asked for one and nobody has. `signed_in`: the host has. */
export type McpAuthState = "none" | "signed_in" | "needs_login";

/** A sign-in under way, or one that was refused, while the page is looking at the server. */
export type McpSignIn =
  | { state: "waiting" }
  | { state: "failed"; detail: string };

/**
 * Why a server could not be asked. The page says each in its own words: a command that is not on
 * the PATH, one that stopped, one that did not answer in time, a URL that answered with a status,
 * one nothing listens at, one that cannot be reached, a server that answers but not as MCP does,
 * and one that asks for a sign-in.
 */
export type McpWhy =
  | "notfound"
  | "exited"
  | "timeout"
  | "http"
  | "refused"
  | "unreachable"
  | "protocol"
  | "auth"
  | "stopped";

/** How the last check of a server went. */
export type McpHealth =
  | {
      state: "ok";
      tools: number;
      /** How long starting it and listing its tools took. */
      ms: number;
      /** What the server calls itself, and its version; null when it says. */
      name: string | null;
      version: string | null;
      at: number;
    }
  /** It asks for a sign-in, or for a key in its headers. */
  | { state: "auth"; detail: string; at: number }
  | {
      state: "error";
      why: McpWhy;
      /** Why, in words; the system's where it has any. */
      detail: string;
      code?: number;
      /** The step that went unanswered (`initialize`, `tools/list`). */
      step?: string;
      /** How long that step was waited for. */
      waited?: number;
      at: number;
    };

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
  /** The names of the environment variables saved, for stdio. The values are not here. */
  envNames: string[];
  /** The URL, for http or sse. Null for a command. */
  url: string | null;
  /** Header names, not their values. */
  headerNames: string[];
  /** Machine-local runtime:<id> assignments and legacy agent ids. */
  agents: string[];
  /** Tool names the router neither lists nor runs. */
  disabledTools: string[];
  auth: McpAuthState;
  /** What it is for, in a line: said on its row and to the models that reach it. Null when nothing says. */
  about: string | null;
  /** The last check. Null until it was checked. */
  health: McpHealth | null;
  /** A check is under way. */
  checking: boolean;
  /** Its server is started and held now: a session's call, or a check, started it and it has not been idle long. */
  running: boolean;
  /** When a check that did not go well is to be made again (ms since the epoch); the page asks then. Null when nothing is to be asked again. */
  retryAt: number | null;
  signIn: McpSignIn | null;
  /** When the row was last written (ms since the epoch): the page asks a server it has not asked since. */
  updatedAt: number;
}

/** One tool of a server, as its row's list shows it. */
export interface McpToolView {
  name: string;
  /** Its description's first paragraph. */
  description: string;
  /** Turned off: the router neither lists nor runs it. */
  off: boolean;
}

/**
 * A server one of the runtimes has in its own configuration, which the catalog does not. The
 * values of its variables and headers are read by the host when it is brought in, and never sent.
 */
export interface McpFoundView {
  /** Passed back to `import` as it came. */
  key: string;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  envNames: string[];
  headerNames: string[];
  /** The runtimes that have it, and the file each keeps it in. */
  from: { runtime: string; file: string }[];
  /**
   * The agents that already have it through their own runtime, which keeps one of those files.
   * They are the ones left unticked when it is brought in, unless `agents` says otherwise.
   */
  has: string[];
}

/** A value a server from the MCP Registry is started with: one to fill in where it has none. */
export interface McpMarketInput {
  name: string;
  /** It has to be given a value before the server can run. */
  required: boolean;
  description: string | null;
  /** What the Registry says to send; null when that is the user's to give. */
  value: string | null;
}

/** A server the MCP Registry lists, as Discover shows it and as Add fills the form in. */
export interface McpMarketView {
  id: string;
  /** A name for the catalog: short, and made of what a name may be. */
  name: string;
  title: string | null;
  description: string;
  /** Who publishes it: the repository's owner. */
  publisher: string | null;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  env: McpMarketInput[];
  headers: McpMarketInput[];
  repository: string | null;
  /** A server that starts the same thing or lives at the same address is in the catalog: its name. Null when none is. */
  have: string | null;
  /** One of the few the host names itself, before anything is searched. */
  featured: boolean;
}

export interface McpResults {
  add: { server: McpServerView };
  update: { server: McpServerView };
  remove: { id: string };
  login: { pendingId: string; authorizationUrl: string };
  completeLogin: { ok: true };
  logout: Record<string, never>;
  /** The servers asked, as the list has them now. */
  check: { servers: McpServerView[] };
  tools: { tools: McpToolView[]; health: McpHealth | null };
  /** The server was started again and its tools asked for again. */
  reconnect: { health: McpHealth | null };
  /**
   * The servers found in the runtimes' own files, and the files that are there and could not be
   * read to the end (a server written past the trouble is not among the former). `unread` is
   * absent from an older host.
   */
  found: {
    servers: McpFoundView[];
    unread?: { runtime: string; file: string }[];
  };
  import: { server: McpServerView };
  /** `error` says why the Registry's part of the answer is missing; the host's own few are there whatever it says. */
  market: { servers: McpMarketView[]; error: string | null };
}

/**
 * `env` and `headers` are sent whole: after the write they are the server's whole set. On an
 * update a value of `null` keeps what was saved under that name, since a saved value is never
 * sent to the page.
 */
export interface McpArgs {
  add: {
    name: string;
    transport: string;
    command?: string | null;
    args?: string[];
    env?: Record<string, string | null>;
    url?: string | null;
    headers?: Record<string, string | null>;
    agents?: string[];
    enabled?: boolean;
    direct?: boolean;
    disabledTools?: string[];
    about?: string | null;
  };
  update: {
    id: string;
    name?: string;
    transport?: string;
    command?: string | null;
    args?: string[];
    env?: Record<string, string | null>;
    url?: string | null;
    headers?: Record<string, string | null>;
    agents?: string[];
    enabled?: boolean;
    direct?: boolean;
    disabledTools?: string[];
    about?: string | null;
  };
  remove: { id: string };
  login: { id: string };
  completeLogin: { id: string; callback: string };
  logout: { id: string };
  /** `ids` asks for those; left out, every server that is on. */
  check: { ids?: string[] };
  tools: { id: string };
  reconnect: { id: string };
  found: Record<string, never>;
  /** `agents` left out: every agent whose runtime does not already have it of its own. */
  import: { key: string; agents?: string[] };
  /** `query` left out or blank: the host's own few. */
  market: { query?: string };
}
