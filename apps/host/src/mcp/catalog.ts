/**
 * The host's MCP catalog: one row a server, ticked for the agents whose new sessions receive
 * it. Header values and OAuth tokens are columns of the row. A view never carries them.
 */
import { createHash } from "node:crypto";
import type {
  McpAuthState,
  McpServerView,
  McpTransport,
} from "@eta/client-contracts";
import type { Row, Store } from "../store";
import { newId } from "../store";

const RESERVED = new Set([
  "yuki",
  "yuki-mcp",
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  resource: string;
}

export interface McpRow {
  id: string;
  name: string;
  enabled: boolean;
  direct: boolean;
  transport: McpTransport;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  headers: Record<string, string>;
  agents: string[];
  disabledTools: string[];
  authRequired: boolean;
  auth: OAuthTokens | null;
  createdAt: number;
  updatedAt: number;
}

export interface McpDraft {
  name?: string;
  transport?: McpTransport;
  command?: string | null;
  args?: string[];
  env?: Record<string, string>;
  url?: string | null;
  headers?: Record<string, string>;
  agents?: string[];
  enabled?: boolean;
  direct?: boolean;
  disabledTools?: string[];
}

interface SqlRow {
  id: string;
  name: string;
  enabled: number;
  direct: number;
  transport: string;
  command: string | null;
  args: string;
  env: string;
  url: string | null;
  headers: string;
  agents: string;
  disabled_tools: string;
  auth_required: number;
  auth: string | null;
  created_at: number;
  updated_at: number;
}

function jsonRecord(text: string): Record<string, string> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function jsonStrings(text: string): string[] {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === "string")
    : [];
}

function parseAuth(text: string | null): OAuthTokens | null {
  if (text === null || text === "") return null;
  try {
    const parsed = JSON.parse(text) as Partial<OAuthTokens>;
    if (typeof parsed.accessToken !== "string" || parsed.accessToken === "")
      return null;
    if (
      typeof parsed.tokenEndpoint !== "string" ||
      typeof parsed.clientId !== "string"
    )
      return null;
    return {
      accessToken: parsed.accessToken,
      ...(typeof parsed.refreshToken === "string"
        ? { refreshToken: parsed.refreshToken }
        : {}),
      ...(typeof parsed.expiresAt === "number"
        ? { expiresAt: parsed.expiresAt }
        : {}),
      tokenEndpoint: parsed.tokenEndpoint,
      clientId: parsed.clientId,
      ...(typeof parsed.clientSecret === "string"
        ? { clientSecret: parsed.clientSecret }
        : {}),
      resource: typeof parsed.resource === "string" ? parsed.resource : "",
    };
  } catch {
    return null;
  }
}

function read(row: SqlRow): McpRow {
  const transport: McpTransport =
    row.transport === "http" || row.transport === "sse"
      ? row.transport
      : "stdio";
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    direct: row.direct === 1,
    transport,
    command: row.command,
    args: jsonStrings(row.args),
    env: jsonRecord(row.env),
    url: row.url,
    headers: jsonRecord(row.headers),
    agents: jsonStrings(row.agents),
    disabledTools: jsonStrings(row.disabled_tools),
    authRequired: row.auth_required === 1,
    auth: parseAuth(row.auth),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** What the settings page is allowed to see. No header value, no env value, no token. */
export function viewOf(row: McpRow): McpServerView {
  const auth: McpAuthState =
    row.transport === "stdio"
      ? "none"
      : row.auth !== null
        ? "signed_in"
        : row.authRequired
          ? "needs_login"
          : "none";
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    direct: row.direct,
    transport: row.transport,
    command: row.transport === "stdio" ? row.command : null,
    args: row.transport === "stdio" ? row.args : [],
    hasEnv: row.transport === "stdio" && Object.keys(row.env).length > 0,
    url: row.transport === "stdio" ? null : row.url,
    headerNames: row.transport === "stdio" ? [] : Object.keys(row.headers),
    agents: row.agents,
    disabledTools: row.disabledTools,
    auth,
  };
}

function checkName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name))
    throw new Error(
      "a server's name starts with a letter or a digit, and then only those, _ or -",
    );
  if (RESERVED.has(name)) throw new Error(`${name} is reserved`);
}

function checkUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("the URL is not one");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error("the URL must be http or https");
}

function defined<T extends object>(draft: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(draft)) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 16);
}

function sorted(record: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(record).sort()) {
    const value = record[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * One process for one stdio command: the same command, arguments and environment, whatever it
 * is named and however many agents it is ticked for. A URL is one connection a row.
 */
export function backendKey(row: McpRow): string {
  if (row.transport === "stdio") {
    return `stdio:${digest({
      command: row.command,
      args: row.args,
      env: sorted(row.env),
    })}`;
  }
  return `remote:${row.id}:${digest({
    transport: row.transport,
    url: row.url,
    headers: sorted(row.headers),
  })}`;
}

export class Catalog {
  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  list(): McpServerView[] {
    return this.#rows().map(viewOf);
  }

  get(id: string): McpRow | undefined {
    const row = this.store.get<Row>(
      "SELECT * FROM mcp_server WHERE id = ?",
      id,
    ) as SqlRow | undefined;
    return row === undefined ? undefined : read(row);
  }

  require(id: string): McpRow {
    const row = this.get(id);
    if (row === undefined) throw new Error("no such MCP server");
    return row;
  }

  /** Enabled servers ticked for this agent that the router serves (not a direct command). */
  sharedFor(agentId: string): McpRow[] {
    return this.#rows().filter(
      (row) => row.enabled && !row.direct && row.agents.includes(agentId),
    );
  }

  /** Enabled direct commands ticked for this agent: the session starts them itself. */
  directFor(agentId: string): McpRow[] {
    return this.#rows().filter(
      (row) =>
        row.enabled &&
        row.direct &&
        row.transport === "stdio" &&
        row.agents.includes(agentId),
    );
  }

  /** Keys of the backends that should still be running. Anything else is stopped. */
  liveKeys(): Set<string> {
    return new Set(
      this.#rows()
        .filter((row) => row.enabled && !row.direct)
        .map((row) => backendKey(row)),
    );
  }

  /** Values that must not be repeated in an error a session can see. */
  secretsFor(agentId: string): string[] {
    const secrets: string[] = [];
    for (const row of this.sharedFor(agentId).concat(this.directFor(agentId))) {
      for (const value of Object.values(row.env)) secrets.push(value);
      for (const value of Object.values(row.headers)) secrets.push(value);
      if (row.auth !== null) {
        secrets.push(row.auth.accessToken);
        if (row.auth.refreshToken !== undefined)
          secrets.push(row.auth.refreshToken);
        if (row.auth.clientSecret !== undefined)
          secrets.push(row.auth.clientSecret);
      }
    }
    return secrets.filter((secret) => secret.length >= 8);
  }

  add(draft: McpDraft): McpServerView {
    const row = this.#checked(draft, true);
    const now = this.now();
    const id = newId();
    this.#insert({ ...row, id, createdAt: now, updatedAt: now, auth: null });
    return viewOf(this.require(id));
  }

  update(id: string, draft: McpDraft): McpServerView {
    const current = this.require(id);
    const row = this.#checked(
      { ...current, ...defined(draft), name: draft.name ?? current.name },
      false,
      id,
    );
    // A different URL is a different sign-in. The old token is not carried over.
    const sameSignIn =
      row.transport === current.transport && row.url === current.url;
    this.#insert({
      ...row,
      id,
      createdAt: current.createdAt,
      updatedAt: this.now(),
      auth: sameSignIn ? current.auth : null,
      authRequired: sameSignIn ? current.authRequired : false,
    });
    return viewOf(this.require(id));
  }

  remove(id: string): void {
    this.store.run("DELETE FROM mcp_server WHERE id = ?", id);
  }

  setAuth(id: string, auth: OAuthTokens | null, required: boolean): void {
    this.require(id);
    this.store.run(
      "UPDATE mcp_server SET auth = ?, auth_required = ?, updated_at = ? WHERE id = ?",
      auth === null ? null : JSON.stringify(auth),
      required ? 1 : 0,
      this.now(),
      id,
    );
  }

  #rows(): McpRow[] {
    return (
      this.store.all<Row>(
        "SELECT * FROM mcp_server ORDER BY created_at, name",
      ) as unknown as SqlRow[]
    ).map(read);
  }

  #checked(
    draft: McpDraft,
    creating: boolean,
    id?: string,
  ): Omit<McpRow, "id" | "createdAt" | "updatedAt" | "auth"> {
    const name = (draft.name ?? "").trim();
    checkName(name);
    const taken = this.store.get<Row>(
      "SELECT id FROM mcp_server WHERE name = ?",
      name,
    ) as { id: string } | undefined;
    if (taken !== undefined && taken.id !== id)
      throw new Error(`a server named ${name} is already in the catalog`);
    const transport = draft.transport ?? (creating ? undefined : "stdio");
    if (transport !== "stdio" && transport !== "http" && transport !== "sse")
      throw new Error("the transport is stdio, http or sse");
    const command = draft.command?.trim() || null;
    const url = draft.url?.trim() || null;
    if (transport === "stdio") {
      if (command === null) throw new Error("a command server needs a command");
    } else if (url === null) {
      throw new Error("a URL server needs a URL");
    } else {
      checkUrl(url);
    }
    const direct = draft.direct === true;
    if (direct && transport !== "stdio")
      throw new Error("only a command can be started in the project directory");
    return {
      name,
      enabled: draft.enabled !== false,
      direct,
      transport,
      command: transport === "stdio" ? command : null,
      args: transport === "stdio" ? (draft.args ?? []) : [],
      env: transport === "stdio" ? (draft.env ?? {}) : {},
      url: transport === "stdio" ? null : url,
      headers: transport === "stdio" ? {} : (draft.headers ?? {}),
      agents: draft.agents ?? [],
      disabledTools: draft.disabledTools ?? [],
      authRequired: false,
    };
  }

  #insert(row: McpRow): void {
    this.store.run(
      `INSERT INTO mcp_server (
         id, name, enabled, direct, transport, command, args, env, url, headers,
         agents, disabled_tools, auth_required, auth, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         enabled = excluded.enabled,
         direct = excluded.direct,
         transport = excluded.transport,
         command = excluded.command,
         args = excluded.args,
         env = excluded.env,
         url = excluded.url,
         headers = excluded.headers,
         agents = excluded.agents,
         disabled_tools = excluded.disabled_tools,
         auth_required = excluded.auth_required,
         auth = excluded.auth,
         updated_at = excluded.updated_at`,
      row.id,
      row.name,
      row.enabled ? 1 : 0,
      row.direct ? 1 : 0,
      row.transport,
      row.command,
      JSON.stringify(row.args),
      JSON.stringify(row.env),
      row.url,
      JSON.stringify(row.headers),
      JSON.stringify(row.agents),
      JSON.stringify(row.disabledTools),
      row.authRequired ? 1 : 0,
      row.auth === null ? null : JSON.stringify(row.auth),
      row.createdAt,
      row.updatedAt,
    );
  }
}
