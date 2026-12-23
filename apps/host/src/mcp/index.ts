/**
 * The host's unified MCP server manager: cross-runtime native configuration sync + session router.
 *
 * One unified list merges servers discovered in each runtime's native configuration files with
 * servers added in Yuki. Toggling a runtime writes or removes that runtime's own native config
 * entry while recording ownership in `mcp_applied`, so unchecking removes only what Yuki wrote
 * and never deletes user-owned native entries.
 *
 * Tokens, header values and environment values stay on the host: views carry only names and auth
 * state. Each server can also be checked for its tools (`check.ts`), searched via the official
 * MCP Registry (`market.ts`), and served through the shared router (`yuki-mcp`) or direct launch.
 */
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import type { McpServer } from "@botiverse/oar";
import type {
  McpNativeOrigin,
  McpRuntimeDiff,
  McpServerView,
  McpTransport,
  McpUnreadFile,
} from "@yuki/client-contracts";
import { nativeMcpFiles } from "@yuki/runtimes";
import type { AgentRecord } from "../agents";
import type { Wire } from "../pipe/wire-service";
import type { Store } from "../store";
import { type Args, op, publish, Refusal } from "../wire";
import {
  type Clock,
  type Spawner,
  BackendPool,
  IDLE_MS,
  poolCwd,
  spawnProcess,
  systemClock,
} from "./backend";
import { Catalog, viewOf, type McpDraft, type McpRow } from "./catalog";
import { Checks } from "./check";
import {
  type Found,
  type FoundOther,
  foundServers,
  mergeSameNameFound,
  sameDefinition,
  sameLaunch,
} from "./found";
import { listenHub } from "./hub";
import { Market } from "./market";
import { sanitize } from "./names";
import {
  McpAppliedStore,
  removeServerNative,
  syncServerNative,
} from "./native-sync";
import { OAuth } from "./oauth";
import type { SessionMcp } from "./session";

export type { SessionMcp } from "./session";
export { mergeMcpServers } from "./session";
export {
  BROWSER_MCP_INSTRUCTIONS,
  BROWSER_MCP_SERVER,
  BROWSER_MCP_TOOL_NAMES,
  browserMcpTools,
  serveBrowserMcpTools,
  type BrowserMcpToolDeps,
} from "./browser";
export { HUB_NAME } from "./hub";
export { IDLE_MS } from "./backend";

const NATIVE_PREFIX = "native:";

interface McpDeps {
  primary?: string;
  store: Store;
  wire: Wire;
  warn?: (message: string) => void;
  spawn?: Spawner;
  fetch?: typeof fetch;
  clock?: Clock;
  idleMs?: number;
  cwd?: string;
  now?: () => number;
  /** The user's home and environment, as the runtimes' own configuration files are found from them. */
  home?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
  /** The agents, to resolve legacy agent ids to runtimes on the primary machine. */
  agents?:
    | {
        get?(
          id: string,
        ): Pick<AgentRecord, "machineId" | "runtime"> | undefined;
        list(): readonly AgentRecord[];
      }
    | undefined;
  /** The MCP Registry's search; a test's own unless the real one. */
  registry?: string | undefined;
}

/** `env` and `headers` as sent: strings, or `null` for a value that is to stay as it was saved. */
function recordOf(
  value: unknown,
  label: string,
): Record<string, string | null> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} must be an object of strings`);
  const out: Record<string, string | null> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== null && typeof item !== "string")
      throw new Error(`${label} ${key} must be a string`);
    out[key] = item;
  }
  return out;
}

function transportOf(value: string | undefined): McpTransport | undefined {
  if (value === undefined) return undefined;
  if (value === "stdio" || value === "http" || value === "sse") return value;
  throw new Error("the transport is stdio, http or sse");
}

function draftOf(args: Args, creating: boolean): McpDraft {
  const name = creating ? args.string("name") : args.optionalString("name");
  const transport = transportOf(
    creating ? args.string("transport") : args.optionalString("transport"),
  );
  const env = recordOf(args.raw("env"), "env");
  const headers = recordOf(args.raw("headers"), "headers");
  const agents =
    args.raw("agents") === undefined ? undefined : args.strings("agents");
  const disabled =
    args.raw("disabledTools") === undefined
      ? undefined
      : args.strings("disabledTools");
  const command =
    args.raw("command") === undefined
      ? undefined
      : args.nullableString("command");
  const listed =
    args.raw("args") === undefined ? undefined : args.strings("args");
  const url =
    args.raw("url") === undefined ? undefined : args.nullableString("url");
  const enabled =
    args.raw("enabled") === undefined
      ? undefined
      : args.optionalBoolean("enabled");
  const direct =
    args.raw("direct") === undefined
      ? undefined
      : args.optionalBoolean("direct");
  const said = args.raw("about");
  if (said !== undefined && said !== null && typeof said !== "string")
    throw new TypeError("mcp: about must be a line of text, or null");
  const about = said as string | null | undefined;
  return {
    ...(name === undefined ? {} : { name }),
    ...(transport === undefined ? {} : { transport }),
    ...(command === undefined ? {} : { command }),
    ...(listed === undefined ? {} : { args: listed }),
    ...(env === undefined ? {} : { env }),
    ...(url === undefined ? {} : { url }),
    ...(headers === undefined ? {} : { headers }),
    ...(agents === undefined ? {} : { agents }),
    ...(enabled === undefined ? {} : { enabled }),
    ...(direct === undefined ? {} : { direct }),
    ...(disabled === undefined ? {} : { disabledTools: disabled }),
    ...(about === undefined ? {} : { about }),
  };
}

export interface McpService extends SessionMcp {
  list(): McpServerView[];
  stop(): Promise<void>;
}

/**
 * Publish the unified MCP list and answer its calls, sync native runtime config files with
 * ownership tracking, and listen for sessions on a loopback port.
 */
export async function startMcp(deps: McpDeps): Promise<McpService> {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? (() => undefined);
  const fetchImpl = deps.fetch ?? fetch;
  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const catalog = new Catalog(deps.store, now, (id) => {
    const one = deps.agents?.get?.(id);
    return one && (one.machineId ?? deps.primary) === deps.primary
      ? "runtime:" + one.runtime
      : undefined;
  });
  const applied = new McpAppliedStore(deps.store, now);
  const oauth = new OAuth(fetchImpl, now);
  const pool = new BackendPool({
    catalog,
    oauth,
    spawn: deps.spawn ?? spawnProcess,
    fetch: fetchImpl,
    clock: deps.clock ?? systemClock,
    idleMs: deps.idleMs ?? IDLE_MS,
    cwd: deps.cwd ?? poolCwd(),
  });
  const checks = new Checks({ catalog, pool, now, warn });
  const market = new Market({
    fetch: fetchImpl,
    now,
    warn,
    ...(deps.registry === undefined ? {} : { registry: deps.registry }),
  });
  const secret = randomBytes(32).toString("hex");
  const hub = await listenHub({ catalog, pool, checks, secret });

  /** Last per-server native sync errors, cleared on next successful sync of that server. */
  const syncErrorsByServer = new Map<string, Record<string, string>>();

  /**
   * Fingerprint native MCP files (mtime + size + applied table) so repeated view reads do not
   * re-parse untouched JSON/TOML files unnecessarily.
   */
  let scanCache:
    | {
        stamp: string;
        result: { servers: Found[]; unread: McpUnreadFile[] };
      }
    | undefined;

  const nativeFingerprint = (appliedKeys: readonly string[]): string => {
    const parts: string[] = [appliedKeys.join(",")];
    for (const file of nativeMcpFiles(home, env)) {
      try {
        const st = statSync(file.path);
        parts.push(`${file.path}:${st.mtimeMs}:${st.size}`);
      } catch {
        parts.push(`${file.path}:-`);
      }
    }
    return parts.join("|");
  };

  /** Scan native configs excluding entries Yuki itself wrote (`mcp_applied`). */
  const scanNativeOwn = (): { servers: Found[]; unread: McpUnreadFile[] } => {
    const appliedList = applied.list();
    const appliedSet = new Set(
      appliedList.map((rec) => `${rec.runtime}\u0000${rec.serverName}`),
    );
    const stamp = nativeFingerprint([...appliedSet].sort());
    if (scanCache !== undefined && scanCache.stamp === stamp) {
      return scanCache.result;
    }
    const result = foundServers(home, env, (runtime, name) =>
      appliedSet.has(`${runtime}\u0000${name}`),
    );
    scanCache = { stamp, result };
    return result;
  };

  /** Resolve a list of `runtime:<id>` and legacy agent ids to the primary machine's runtimes. */
  const runtimesFromTargets = (targets: readonly string[]): Set<string> => {
    const out = new Set<string>();
    for (const id of targets) {
      if (id.startsWith("runtime:")) {
        const rt = id.slice(8);
        if (rt !== "") out.add(rt);
        continue;
      }
      const agent = deps.agents?.get?.(id);
      if (
        agent !== undefined &&
        (agent.machineId ?? deps.primary) === deps.primary
      ) {
        out.add(agent.runtime);
      }
    }
    return out;
  };

  /**
   * Agents/runtime keys that already have a server natively through their runtime's own config.
   * Includes `runtime:<rt>` plus any primary-machine agent running on `<rt>` so legacy agent
   * views also display the native owner as lit.
   */
  const nativeAgentKeys = (origins: readonly McpNativeOrigin[]): string[] => {
    const runtimes = new Set(origins.map((one) => one.runtime));
    const keys = new Set<string>();
    for (const rt of runtimes) keys.add(`runtime:${rt}`);
    for (const agent of deps.agents?.list() ?? []) {
      if (
        (agent.machineId ?? deps.primary) === deps.primary &&
        runtimes.has(agent.runtime)
      ) {
        keys.add(agent.id);
      }
    }
    return [...keys];
  };

  /** Project a differing native runtime entry to a view-safe summary (no secret values). */
  const toRuntimeDiff = (other: FoundOther): McpRuntimeDiff => ({
    runtime: other.runtime,
    file: other.file,
    name: other.name,
    transport: other.transport,
    command: other.transport === "stdio" ? other.command : null,
    args: other.transport === "stdio" ? other.args : [],
    url: other.transport === "stdio" ? null : other.url,
    envNames: other.transport === "stdio" ? Object.keys(other.env) : [],
    headerNames: other.transport === "stdio" ? [] : Object.keys(other.headers),
  });

  /**
   * Match native discovered servers against a catalog row by name or equivalent launch,
   * partitioning into matching native origins vs differing same-name runtime definitions.
   *
   * When matched by launch under a *different* name, only the launch-matching runtime places
   * are consumed; differing `one.others` under the old name remain unconsumed so they stay
   * visible as their own native entry instead of being swallowed or misreported as diffs.
   */
  const matchNativeForRow = (
    row: McpRow,
    nativeOwn: readonly Found[],
  ): {
    consumedPlaces: string[];
    nativeRuntimes: McpNativeOrigin[];
    diffRuntimes: McpRuntimeDiff[];
  } => {
    const consumedPlaces: string[] = [];
    const nativeRuntimes: McpNativeOrigin[] = [];
    const diffRuntimes: McpRuntimeDiff[] = [];
    const seenNative = new Set<string>();
    const seenDiff = new Set<string>();

    const placeKey = (name: string, runtime: string): string =>
      `${name}\u0000${runtime}`;

    const addNative = (origin: McpNativeOrigin): void => {
      if (seenNative.has(origin.runtime)) return;
      seenNative.add(origin.runtime);
      nativeRuntimes.push(origin);
    };
    const addDiff = (other: FoundOther): void => {
      if (seenNative.has(other.runtime) || seenDiff.has(other.runtime)) return;
      seenDiff.add(other.runtime);
      diffRuntimes.push(toRuntimeDiff(other));
    };

    for (const one of nativeOwn) {
      const nameMatched = one.name === row.name;
      if (nameMatched) {
        const primaryMatches = sameDefinition(row, one);
        for (const place of one.from) {
          consumedPlaces.push(placeKey(one.name, place.runtime));
          if (primaryMatches) {
            addNative({
              runtime: place.runtime,
              file: place.file,
              name: place.name,
            });
          } else {
            addDiff({
              runtime: place.runtime,
              file: place.file,
              name: place.name,
              transport: one.transport,
              command: one.command,
              args: one.args,
              url: one.url,
              env: one.env,
              headers: one.headers,
            });
          }
        }
        for (const other of one.others) {
          consumedPlaces.push(placeKey(one.name, other.runtime));
          if (sameDefinition(row, other)) {
            addNative({
              runtime: other.runtime,
              file: other.file,
              name: other.name,
            });
          } else {
            addDiff(other);
          }
        }
        continue;
      }

      // Different name: only consume places with an identical definition (`sameDefinition`),
      // so two distinct servers sharing a runner command with different env/headers never collide.
      if (sameDefinition(row, one)) {
        for (const place of one.from) {
          consumedPlaces.push(placeKey(one.name, place.runtime));
          addNative({
            runtime: place.runtime,
            file: place.file,
            name: place.name,
          });
        }
      }
      for (const other of one.others) {
        if (sameDefinition(row, other)) {
          consumedPlaces.push(placeKey(one.name, other.runtime));
          addNative({
            runtime: other.runtime,
            file: other.file,
            name: other.name,
          });
        }
      }
    }
    return { consumedPlaces, nativeRuntimes, diffRuntimes };
  };

  const syncRow = (row: McpRow): void => {
    scanCache = undefined;
    const { nativeRuntimes, diffRuntimes } = matchNativeForRow(
      row,
      scanNativeOwn().servers,
    );
    // Strip targets whose runtime holds a differing same-name native config (not Yuki-applied)
    // so editing/renaming a catalog server never traps the user in a permanent conflict error
    // while `syncServerNative` keeps its own conflict guard as defense-in-depth.
    const diffSet = new Set(
      diffRuntimes
        .filter((diff) => !applied.has(diff.runtime, row.name))
        .map((diff) => diff.runtime),
    );
    let currentRow = row;
    if (diffSet.size > 0) {
      const cleanedAgents = row.agents.filter((targetId) => {
        for (const rt of runtimesFromTargets([targetId])) {
          if (diffSet.has(rt)) return false;
        }
        return true;
      });
      if (cleanedAgents.length !== row.agents.length) {
        catalog.update(row.id, { agents: cleanedAgents });
        currentRow = catalog.require(row.id);
      }
    }
    const nativeOwned = new Set(nativeRuntimes.map((place) => place.runtime));
    const wanted = runtimesFromTargets(currentRow.agents);
    const { errors } = syncServerNative({
      row: currentRow,
      wantedRuntimes: wanted,
      nativeOwnedRuntimes: nativeOwned,
      home,
      env,
      applied,
    });
    if (Object.keys(errors).length > 0) {
      syncErrorsByServer.set(currentRow.id, errors);
      for (const [rt, err] of Object.entries(errors)) {
        warn(`[mcp] could not sync ${currentRow.name} to ${rt}: ${err}`);
      }
    } else {
      syncErrorsByServer.delete(currentRow.id);
    }
    scanCache = undefined;
  };

  const changed = (): void => {
    scanCache = undefined;
    pool.retain(catalog.liveKeys());
    deps.wire.pushNow("mcp");
  };
  // Health checks do not modify native config files or catalog rows: coalesce via paced push
  // instead of synchronously broadcasting every intermediate check transition.
  checks.moved = (): void => {
    deps.wire.push("mcp");
  };
  oauth.moved = (): void => {
    deps.wire.pushNow("mcp");
  };

  /** Build the view of one catalog row enriched with native origins, diffs, synced runtimes and errors. */
  const catalogView = (
    row: McpRow,
    matched: {
      nativeRuntimes: McpNativeOrigin[];
      diffRuntimes: McpRuntimeDiff[];
    },
    appliedRecords: readonly { runtime: string }[],
  ): McpServerView => {
    const { nativeRuntimes, diffRuntimes } = matched;
    const syncedRuntimes = [
      ...new Set(appliedRecords.map((rec) => rec.runtime)),
    ];
    const errors = syncErrorsByServer.get(row.id);
    // Keep native owners naturally lit in `agents` so the unified list never shows an owned
    // runtime as off. Differing runtimes stay unlit and are reported via `diffRuntimes`.
    const mergedAgents =
      nativeRuntimes.length === 0
        ? row.agents
        : [...new Set([...row.agents, ...nativeAgentKeys(nativeRuntimes)])];
    return {
      ...viewOf(row),
      agents: mergedAgents,
      ...checks.state(row),
      signIn: oauth.signInOf(row.id),
      origin: "catalog",
      nativeRuntimes,
      ...(diffRuntimes.length > 0 ? { diffRuntimes } : {}),
      syncedRuntimes,
      ...(errors !== undefined ? { syncErrors: { ...errors } } : {}),
    };
  };

  /** Build a unified view for a purely native server not yet stored in `mcp_server`. */
  const nativeView = (one: Found): McpServerView => {
    const nativeRuntimes: McpNativeOrigin[] = one.from.map((place) => ({
      runtime: place.runtime,
      file: place.file,
      name: place.name,
    }));
    const diffRuntimes: McpRuntimeDiff[] = one.others.map(toRuntimeDiff);
    return {
      id: `${NATIVE_PREFIX}${one.key}`,
      name: one.name,
      enabled: true,
      direct: false,
      transport: one.transport,
      command: one.transport === "stdio" ? one.command : null,
      args: one.transport === "stdio" ? one.args : [],
      hasEnv: one.transport === "stdio" && Object.keys(one.env).length > 0,
      envNames: one.transport === "stdio" ? Object.keys(one.env) : [],
      url: one.transport === "stdio" ? null : one.url,
      headerNames: one.transport === "stdio" ? [] : Object.keys(one.headers),
      agents: nativeAgentKeys(nativeRuntimes),
      disabledTools: [],
      auth: "none",
      about: null,
      health: null,
      checking: false,
      running: false,
      retryAt: null,
      signIn: null,
      updatedAt: 0,
      origin: "native",
      nativeRuntimes,
      ...(diffRuntimes.length > 0 ? { diffRuntimes } : {}),
      syncedRuntimes: [],
    };
  };

  /** Compute remaining native-only entries not consumed by any catalog row. */
  const remainingNative = (
    nativeOwn: readonly Found[],
    consumedPlaces: ReadonlySet<string>,
  ): Found[] => {
    const out: Found[] = [];
    for (const one of nativeOwn) {
      const remainingFrom = one.from.filter(
        (place) => !consumedPlaces.has(`${one.name}\u0000${place.runtime}`),
      );
      const remainingOthers = one.others.filter(
        (other) => !consumedPlaces.has(`${one.name}\u0000${other.runtime}`),
      );
      if (remainingFrom.length === 0 && remainingOthers.length === 0) continue;
      if (remainingFrom.length > 0) {
        out.push({ ...one, from: remainingFrom, others: remainingOthers });
      } else {
        out.push(
          mergeSameNameFound(
            one.name,
            remainingOthers.map((other) => ({
              runtime: other.runtime,
              file: other.file,
              made: {
                name: other.name,
                transport: other.transport,
                command: other.command,
                args: other.args,
                url: other.url,
                env: other.env,
                headers: other.headers,
              },
            })),
          ),
        );
      }
    }
    return out;
  };

  /** Unified single list: catalog rows (enriched with native origins & diffs) + native-only servers. */
  const views = (): McpServerView[] => {
    const rows = catalog.rows();
    const { servers: nativeOwn } = scanNativeOwn();
    const appliedByServer = new Map<string, { runtime: string }[]>();
    for (const rec of applied.list()) {
      const list = appliedByServer.get(rec.serverId) ?? [];
      list.push(rec);
      appliedByServer.set(rec.serverId, list);
    }
    const consumedPlaces = new Set<string>();
    const out: McpServerView[] = rows.map((row) => {
      const matched = matchNativeForRow(row, nativeOwn);
      for (const key of matched.consumedPlaces) consumedPlaces.add(key);
      return catalogView(row, matched, appliedByServer.get(row.id) ?? []);
    });
    for (const one of remainingNative(nativeOwn, consumedPlaces)) {
      out.push(nativeView(one));
    }
    return out;
  };

  const unreadFiles = (): McpUnreadFile[] => scanNativeOwn().unread;

  const viewForRow = (row: McpRow): McpServerView => {
    const { servers: nativeOwn } = scanNativeOwn();
    const matched = matchNativeForRow(row, nativeOwn);
    return catalogView(row, matched, applied.forServer(row.id));
  };

  /**
   * Promote a native-only server (`native:<key>`) into the catalog table when the user toggles
   * sharing to another runtime or edits it. Original native files are never overwritten.
   */
  const promoteNative = (
    key: string,
    draft: McpDraft,
  ): { row: McpRow; alreadyMatched: boolean } => {
    scanCache = undefined;
    const rows = catalog.rows();
    const { servers: nativeOwn } = scanNativeOwn();
    const consumedPlaces = new Set<string>();
    for (const row of rows) {
      for (const place of matchNativeForRow(row, nativeOwn).consumedPlaces) {
        consumedPlaces.add(place);
      }
    }
    const one =
      remainingNative(nativeOwn, consumedPlaces).find(
        (item) => item.key === key,
      ) ?? nativeOwn.find((item) => item.key === key);
    if (one === undefined) {
      throw new Refusal(
        "notFound",
        "no runtime's configuration has that server any more",
        { key },
      );
    }
    // Match an already-promoted catalog row ONLY when its full definition matches `one`,
    // so a stale native promotion never clobbers a different catalog server with the same name.
    const existing = rows.find((row) => sameDefinition(row, one));
    if (existing !== undefined) {
      catalog.update(existing.id, draft);
      return { row: catalog.require(existing.id), alreadyMatched: true };
    }
    const taken = new Set(catalog.rows().map((row) => row.name));
    const requestedName = draft.name?.trim();
    const base = sanitize(requestedName || one.name) || "server";
    let name = base;
    for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;
    const envMerged: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(one.env)) envMerged[k] = v;
    if (draft.env !== undefined) {
      for (const k of Object.keys(envMerged)) {
        if (!(k in draft.env)) delete envMerged[k];
      }
      for (const [k, v] of Object.entries(draft.env)) {
        if (v !== null) envMerged[k] = v;
      }
    }
    const headersMerged: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(one.headers)) headersMerged[k] = v;
    if (draft.headers !== undefined) {
      for (const k of Object.keys(headersMerged)) {
        if (!(k in draft.headers)) delete headersMerged[k];
      }
      for (const [k, v] of Object.entries(draft.headers)) {
        if (v !== null) headersMerged[k] = v;
      }
    }
    const nextTransport = draft.transport ?? one.transport;
    const nextCommand =
      draft.command !== undefined ? draft.command : one.command;
    const nextArgs = draft.args ?? one.args;
    const nextUrl = draft.url !== undefined ? draft.url : one.url;
    const nextEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(envMerged)) {
      if (v !== null) nextEnv[k] = v;
    }
    const nextHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headersMerged)) {
      if (v !== null) nextHeaders[k] = v;
    }
    const promotedDef = {
      transport: nextTransport,
      command: nextCommand,
      args: nextArgs,
      url: nextUrl,
      env: nextEnv,
      headers: nextHeaders,
    };
    // If editing a native server changed its definition under the same name, exclude runtimes
    // whose original native files now differ so we never attempt to overwrite them or trap the
    // user in a spurious conflict error.
    const sameNameChanged =
      name === one.name && !sameDefinition(promotedDef, one);
    const conflictingRuntimes = new Set<string>();
    if (name === one.name) {
      if (sameNameChanged) {
        for (const place of one.from) conflictingRuntimes.add(place.runtime);
      }
      for (const other of one.others) {
        if (!sameDefinition(promotedDef, other)) {
          conflictingRuntimes.add(other.runtime);
        }
      }
    }
    const initialAgents = (draft.agents ?? nativeAgentKeys(one.from)).filter(
      (targetId) => {
        if (conflictingRuntimes.size === 0) return true;
        for (const rt of runtimesFromTargets([targetId])) {
          if (conflictingRuntimes.has(rt)) return false;
        }
        return true;
      },
    );
    const added = catalog.add({
      name,
      transport: nextTransport,
      ...(nextCommand === null ? {} : { command: nextCommand }),
      args: nextArgs,
      ...(Object.keys(envMerged).length === 0 ? {} : { env: envMerged }),
      ...(nextUrl === null ? {} : { url: nextUrl }),
      ...(Object.keys(headersMerged).length === 0
        ? {}
        : { headers: headersMerged }),
      agents: initialAgents,
      ...(draft.enabled === undefined ? {} : { enabled: draft.enabled }),
      ...(draft.direct === undefined ? {} : { direct: draft.direct }),
      ...(draft.disabledTools === undefined
        ? {}
        : { disabledTools: draft.disabledTools }),
      ...(draft.about === undefined ? {} : { about: draft.about }),
    });
    return { row: catalog.require(added.id), alreadyMatched: false };
  };

  /** All servers known on this machine (catalog + native) for Registry `have` deduplication. */
  const allKnownLaunches = () => {
    const rows = catalog.rows();
    const { servers: nativeOwn } = scanNativeOwn();
    const merged: {
      name: string;
      transport: McpTransport;
      command: string | null;
      args: string[];
      url: string | null;
    }[] = [...rows];
    for (const one of nativeOwn) {
      if (!rows.some((row) => sameLaunch(row, one))) merged.push(one);
    }
    return merged;
  };

  const offs = [
    publish(
      deps.wire,
      "mcp",
      { list: views, unread: unreadFiles },
      { eager: true },
    ),
    op(deps.wire, "mcp", "add", (args) => {
      const added = catalog.add(draftOf(args, true));
      const row = catalog.require(added.id);
      syncRow(row);
      changed();
      return { server: viewForRow(catalog.require(row.id)) };
    }),
    op(deps.wire, "mcp", "update", (args) => {
      const id = args.string("id");
      const draft = draftOf(args, false);
      const row = id.startsWith(NATIVE_PREFIX)
        ? promoteNative(id.slice(NATIVE_PREFIX.length), draft).row
        : (() => {
            catalog.update(id, draft);
            return catalog.require(id);
          })();
      syncRow(row);
      changed();
      return { server: viewForRow(catalog.require(row.id)) };
    }),
    op(deps.wire, "mcp", "remove", (args) => {
      const id = args.string("id");
      if (id.startsWith(NATIVE_PREFIX)) {
        throw new Refusal(
          "nativeOwned",
          "this server lives in a runtime's own configuration; Yuki does not delete original files",
          { id },
        );
      }
      const { errors } = removeServerNative({
        serverId: id,
        home,
        env,
        applied,
      });
      for (const [rt, err] of Object.entries(errors)) {
        warn(
          `[mcp] could not remove synced entry for ${id} from ${rt}: ${err}`,
        );
      }
      catalog.remove(id);
      checks.forget(id);
      syncErrorsByServer.delete(id);
      changed();
      return { id };
    }),
    op(deps.wire, "mcp", "login", async (args) => {
      const started = await oauth.begin(catalog, args.string("id"));
      changed();
      return started;
    }),
    op(deps.wire, "mcp", "completeLogin", async (args) => {
      await oauth.finish(catalog, args.string("id"), args.string("callback"));
      changed();
      return { ok: true as const };
    }),
    op(deps.wire, "mcp", "logout", (args) => {
      oauth.logout(catalog, args.string("id"));
      changed();
      return {};
    }),
    op(
      deps.wire,
      "mcp",
      "check",
      async (args) => {
        const ids =
          args.raw("ids") === undefined
            ? undefined
            : args.strings("ids").filter((id) => !id.startsWith(NATIVE_PREFIX));
        if (ids !== undefined && ids.length === 0) return { servers: [] };
        const rows = await checks.check(ids);
        return { servers: rows.map(viewForRow) };
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "mcp",
      "tools",
      async (args) => {
        const id = args.string("id");
        if (id.startsWith(NATIVE_PREFIX)) {
          throw new Refusal(
            "nativeOnly",
            "share or save this server before inspecting its tools",
            { id },
          );
        }
        const row = catalog.require(id);
        return await checks.tools(row);
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "mcp",
      "reconnect",
      async (args) => {
        const id = args.string("id");
        if (id.startsWith(NATIVE_PREFIX)) {
          throw new Refusal(
            "nativeOnly",
            "share or save this server before reconnecting",
            { id },
          );
        }
        const row = catalog.require(id);
        return { health: await checks.reconnect(row) };
      },
      { unordered: true },
    ),
    op(
      deps.wire,
      "mcp",
      "market",
      async (args) => ({
        ...(await market.search(
          args.optionalString("query") ?? "",
          allKnownLaunches(),
        )),
      }),
      { unordered: true },
    ),
  ];

  return {
    list: views,
    serversFor(agentId: string, runtime: string): McpServer[] {
      const agent = deps.agents?.get?.(agentId);
      if (deps.primary && agent?.machineId && agent.machineId !== deps.primary)
        return [];
      const shared = catalog.sharedFor(agentId);
      const direct = catalog.directFor(agentId);
      const out: McpServer[] = [];
      if (shared.length > 0) out.push(hub.entry(agentId, runtime));
      for (const row of direct) {
        if (row.command === null) continue;
        out.push({
          name: row.name,
          command: row.command,
          args: row.args,
          ...(Object.keys(row.env).length === 0 ? {} : { env: row.env }),
        });
      }
      return out;
    },
    async stop(): Promise<void> {
      checks.close();
      pool.stopAll();
      oauth.close();
      for (const off of offs.reverse()) off();
      await hub.close();
    },
  };
}
