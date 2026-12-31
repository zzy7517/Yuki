/** Combine catalog and native definitions without ever copying secret values into views. */
import type {
  McpNativeOrigin,
  McpRuntimeDiff,
  McpServerView,
  McpUnreadFile,
} from "@yuki/client-contracts";
import { primaryMcpFile, type RuntimeEnv } from "@yuki/runtimes";
import {
  mcpCompareDefs,
  mcpMatchCatalog,
  mcpResolveTargets,
  type NativeMcpMatchRef,
} from "@yuki/native";
import type { AgentRecord } from "../targets";
import { Refusal } from "@yuki/host-core/wire";
import {
  type Catalog,
  mergedFields,
  viewOf,
  type McpDraft,
  type McpRow,
} from "./catalog";
import type { Checks } from "./check";
import type { OAuth } from "./oauth";
import {
  type Found,
  type FoundOther,
  foundServers,
  nativeFingerprint,
  mergeSameNameFound,
  sameDefinition,
} from "./found";
import { sanitize } from "./names";
import {
  type McpAppliedStore,
  type AppliedMcpRecord,
  ownsFile,
  removeServerNative,
  syncServerNative,
} from "./native-sync";

export const NATIVE_PREFIX = "native:";

export interface NativeAgents {
  get?(id: string): Pick<AgentRecord, "machineId" | "runtime"> | undefined;
  list(): readonly AgentRecord[];
}

interface NativeDeps {
  primary: string | undefined;
  agents: NativeAgents | undefined;
  catalog: Catalog;
  applied: McpAppliedStore;
  checks: Checks;
  oauth: OAuth;
  home: string;
  env: RuntimeEnv;
  warn: (message: string) => void;
}

type KnownLaunch = Pick<
  McpRow,
  "name" | "transport" | "command" | "args" | "url"
>;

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

function projectRowMatches(
  nativeOwn: readonly Found[],
  match: {
    readonly nativeOrigins: readonly NativeMcpMatchRef[];
    readonly diffOrigins: readonly NativeMcpMatchRef[];
  },
): {
  nativeRuntimes: McpNativeOrigin[];
  diffRuntimes: McpRuntimeDiff[];
} {
  const nativeRuntimes: McpNativeOrigin[] = [];
  for (const ref of match.nativeOrigins) {
    const one = nativeOwn[ref.foundIndex];
    if (one === undefined) {
      continue;
    }
    const source = ref.isOther
      ? one.others[ref.localIndex]
      : one.from[ref.localIndex];
    if (source !== undefined) {
      nativeRuntimes.push({
        runtime: source.runtime,
        file: source.file,
        name: source.name,
      });
    }
  }
  const diffRuntimes: McpRuntimeDiff[] = [];
  for (const ref of match.diffOrigins) {
    const one = nativeOwn[ref.foundIndex];
    if (one === undefined) {
      continue;
    }
    if (!ref.isOther) {
      const place = one.from[ref.localIndex];
      if (place !== undefined) {
        diffRuntimes.push(
          toRuntimeDiff({
            runtime: place.runtime,
            file: place.file,
            name: place.name,
            transport: one.transport,
            command: one.command,
            args: one.args,
            url: one.url,
            env: one.env,
            headers: one.headers,
          }),
        );
      }
    } else {
      const other = one.others[ref.localIndex];
      if (other !== undefined) {
        diffRuntimes.push(toRuntimeDiff(other));
      }
    }
  }
  return { nativeRuntimes, diffRuntimes };
}

/** Batch-match catalog rows against discovered native servers via Blood (`yuki_mcp_match_catalog`). */
function matchCatalogBatch(
  rows: readonly McpRow[],
  nativeOwn: readonly Found[],
): {
  matched: {
    nativeRuntimes: McpNativeOrigin[];
    diffRuntimes: McpRuntimeDiff[];
  }[];
  remaining: Found[];
} {
  const batch = mcpMatchCatalog(
    rows.map((row) => ({ name: row.name, def: row })),
    nativeOwn.map((one) => ({
      name: one.name,
      def: one,
      from: one.from,
      others: one.others.map((other) => ({
        runtime: other.runtime,
        def: other,
      })),
    })),
  );
  const matched = batch.rowMatches.map((entry) =>
    projectRowMatches(nativeOwn, entry),
  );
  const remaining: Found[] = [];
  for (let f = 0; f < nativeOwn.length; f += 1) {
    const one = nativeOwn[f];
    const cf = batch.consumedFrom[f];
    const co = batch.consumedOthers[f];
    if (one === undefined || cf === undefined || co === undefined) {
      continue;
    }
    const remainingFrom = one.from.filter((_, idx) => cf[idx] !== true);
    const remainingOthers = one.others.filter((_, idx) => co[idx] !== true);
    if (remainingFrom.length === 0 && remainingOthers.length === 0) {
      continue;
    }
    if (remainingFrom.length > 0) {
      remaining.push({ ...one, from: remainingFrom, others: remainingOthers });
    } else {
      remaining.push(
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
  return { matched, remaining };
}

/** Own the native projection, sync failures, and the scan cache they invalidate. */
export class NativeCatalog {
  constructor(private readonly deps: NativeDeps) {}

  invalidate(): void {
    this.#scanCache = undefined;
  }

  #activeRecords(records: AppliedMcpRecord[]): AppliedMcpRecord[] {
    const { home, env } = this.deps;
    return records.filter((record) =>
      ownsFile(record, primaryMcpFile(record.runtime, home, env)),
    );
  }

  remove(id: string): void {
    const { errors } = removeServerNative({ ...this.deps, serverId: id });
    if (Object.keys(errors).length > 0) {
      this.#syncErrorsByServer.set(id, errors);
      throw new Refusal(
        "nativeSync",
        "Could not remove this server from its runtime configuration.",
        { id },
      );
    }
    this.deps.catalog.remove(id);
    this.deps.checks.forget(id);
    this.#syncErrorsByServer.delete(id);
  }

  /** Last per-server native sync errors, cleared on next successful sync of that server. */
  readonly #syncErrorsByServer = new Map<string, Record<string, string>>();

  /**
   * Fingerprint native MCP files (mtime + size + applied table) so repeated view reads do not
   * re-parse untouched JSON/TOML files unnecessarily.
   */
  #scanCache:
    | {
        stamp: string;
        result: { servers: Found[]; unread: McpUnreadFile[] };
      }
    | undefined;

  /** Scan native configs excluding entries Yuki itself wrote (`mcp_applied`). */
  #scanNativeOwn(): { servers: Found[]; unread: McpUnreadFile[] } {
    const appliedList = this.#activeRecords(this.deps.applied.list());
    const appliedSet = new Set(
      appliedList.map(
        (rec) => `${rec.runtime}\u0000${rec.serverName}\u0000${rec.filePath}`,
      ),
    );
    const stamp = nativeFingerprint(
      this.deps.home,
      this.deps.env,
      [...appliedSet].toSorted(),
    );
    if (this.#scanCache !== undefined && this.#scanCache.stamp === stamp) {
      return this.#scanCache.result;
    }
    const result = foundServers(
      this.deps.home,
      this.deps.env,
      (runtime, name, path) =>
        appliedSet.has(`${runtime}\u0000${name}\u0000${path}`),
    );
    this.#scanCache = { stamp, result };
    return result;
  }

  /** Resolve a list of `runtime:<id>` and legacy agent ids to the primary machine's runtimes. */
  #runtimesFromTargets(targets: readonly string[]): Set<string> {
    return new Set(
      mcpResolveTargets(
        targets.map((id) => {
          if (id.startsWith("runtime:")) {
            return {
              isRuntimePrefix: true,
              onPrimaryMachine: true,
              runtime: id.slice(8),
            };
          }
          const agent = this.deps.agents?.get?.(id);
          return {
            isRuntimePrefix: false,
            onPrimaryMachine:
              agent !== undefined &&
              (agent.machineId ?? this.deps.primary) === this.deps.primary,
            runtime: agent?.runtime,
          };
        }),
      ),
    );
  }

  /**
   * Agents/runtime keys that already have a server natively through their runtime's own config.
   * Includes `runtime:<rt>` plus any primary-machine agent running on `<rt>` so legacy agent
   * views also display the native owner as lit.
   */
  #nativeAgentKeys(origins: readonly McpNativeOrigin[]): string[] {
    const runtimes = new Set(origins.map((one) => one.runtime));
    const keys = new Set<string>();
    for (const rt of runtimes) {
      keys.add(`runtime:${rt}`);
    }
    for (const agent of this.deps.agents?.list() ?? []) {
      if (
        (agent.machineId ?? this.deps.primary) === this.deps.primary &&
        runtimes.has(agent.runtime)
      ) {
        keys.add(agent.id);
      }
    }
    return [...keys];
  }

  syncRow(row: McpRow): void {
    this.invalidate();
    const { nativeRuntimes, diffRuntimes } = matchCatalogBatch(
      [row],
      this.#scanNativeOwn().servers,
    ).matched[0] ?? { nativeRuntimes: [], diffRuntimes: [] };
    // Strip targets whose runtime holds a differing same-name native config (not Yuki-applied)
    // so editing/renaming a catalog server never traps the user in a permanent conflict error
    // while `syncServerNative` keeps its own conflict guard as defense-in-depth.
    const diffSet = new Set(
      diffRuntimes
        .filter(
          (diff) =>
            this.deps.applied.ownership(diff.runtime, row.name) === undefined,
        )
        .map((diff) => diff.runtime),
    );
    let currentRow = row;
    if (diffSet.size > 0) {
      const cleanedAgents = row.agents.filter((targetId) => {
        for (const rt of this.#runtimesFromTargets([targetId])) {
          if (diffSet.has(rt)) {
            return false;
          }
        }
        return true;
      });
      if (cleanedAgents.length !== row.agents.length) {
        this.deps.catalog.update(row.id, { agents: cleanedAgents });
        currentRow = this.deps.catalog.require(row.id);
      }
    }
    const nativeOwned = new Set(nativeRuntimes.map((place) => place.runtime));
    const wanted = this.#runtimesFromTargets(currentRow.agents);
    const { errors } = syncServerNative({
      row: currentRow,
      wantedRuntimes: wanted,
      nativeOwnedRuntimes: nativeOwned,
      ...this.deps,
    });
    if (Object.keys(errors).length > 0) {
      this.#syncErrorsByServer.set(currentRow.id, errors);
      for (const [rt, err] of Object.entries(errors)) {
        this.deps.warn(
          `[mcp] could not sync ${currentRow.name} to ${rt}: ${err}`,
        );
      }
    } else {
      this.#syncErrorsByServer.delete(currentRow.id);
    }
    this.invalidate();
  }

  /** Build the view of one catalog row enriched with native origins, diffs, synced runtimes and errors. */
  #catalogView(
    row: McpRow,
    matched: {
      nativeRuntimes: McpNativeOrigin[];
      diffRuntimes: McpRuntimeDiff[];
    },
    appliedRecords: readonly { runtime: string }[],
  ): McpServerView {
    const { nativeRuntimes, diffRuntimes } = matched;
    const syncedRuntimes = [
      ...new Set(appliedRecords.map((rec) => rec.runtime)),
    ];
    const errors = this.#syncErrorsByServer.get(row.id);
    // Keep native owners naturally lit in `agents` so the unified list never shows an owned
    // runtime as off. Differing runtimes stay unlit and are reported via `diffRuntimes`.
    const mergedAgents =
      nativeRuntimes.length === 0
        ? row.agents
        : [
            ...new Set([
              ...row.agents,
              ...this.#nativeAgentKeys(nativeRuntimes),
            ]),
          ];
    return {
      ...viewOf(row),
      agents: mergedAgents,
      ...this.deps.checks.state(row),
      signIn: this.deps.oauth.signInOf(row.id),
      origin: "catalog",
      nativeRuntimes,
      ...(diffRuntimes.length > 0 ? { diffRuntimes } : {}),
      syncedRuntimes,
      ...(errors !== undefined ? { syncErrors: { ...errors } } : {}),
    };
  }

  /** Build a unified view for a purely native server not yet stored in `mcp_server`. */
  #nativeView(one: Found): McpServerView {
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
      agents: this.#nativeAgentKeys(nativeRuntimes),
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
  }

  /** Unified single list: catalog rows (enriched with native origins & diffs) + native-only servers. */
  views(): McpServerView[] {
    const rows = this.deps.catalog.rows();
    const { servers: nativeOwn } = this.#scanNativeOwn();
    const appliedByServer = new Map<string, { runtime: string }[]>();
    for (const rec of this.#activeRecords(this.deps.applied.list())) {
      const list = appliedByServer.get(rec.serverId) ?? [];
      list.push(rec);
      appliedByServer.set(rec.serverId, list);
    }
    const { matched, remaining } = matchCatalogBatch(rows, nativeOwn);
    const out: McpServerView[] = rows.map((row, idx) =>
      this.#catalogView(
        row,
        matched[idx] ?? { nativeRuntimes: [], diffRuntimes: [] },
        appliedByServer.get(row.id) ?? [],
      ),
    );
    for (const one of remaining) {
      out.push(this.#nativeView(one));
    }
    return out;
  }

  unreadFiles(): McpUnreadFile[] {
    return this.#scanNativeOwn().unread;
  }

  viewForRow(row: McpRow): McpServerView {
    const { servers: nativeOwn } = this.#scanNativeOwn();
    const matched = matchCatalogBatch([row], nativeOwn).matched[0] ?? {
      nativeRuntimes: [],
      diffRuntimes: [],
    };
    return this.#catalogView(
      row,
      matched,
      this.#activeRecords(this.deps.applied.forServer(row.id)),
    );
  }

  /**
   * Promote a native-only server (`native:<key>`) into the catalog table when the user toggles
   * sharing to another runtime or edits it. Original native files are never overwritten.
   */
  promoteNative(key: string, draft: McpDraft): McpRow {
    this.invalidate();
    const rows = this.deps.catalog.rows();
    const { servers: nativeOwn } = this.#scanNativeOwn();
    const { remaining } = matchCatalogBatch(rows, nativeOwn);
    const one =
      remaining.find((item) => item.key === key) ??
      nativeOwn.find((item) => item.key === key);
    if (one === undefined) {
      throw new Refusal(
        "notFound",
        "no runtime's configuration has that server any more",
        { key },
      );
    }
    // Match an already-promoted catalog row ONLY when its full definition matches `one`,
    // so a stale native promotion never clobbers a different catalog server with the same name.
    const rowComparisons =
      rows.length > 0
        ? mcpCompareDefs(
            [one, ...rows],
            rows.map((_, idx) => [0, idx + 1] as const),
          )
        : [];
    const existingIdx = rowComparisons.findIndex((cmp) => cmp.sameDefinition);
    const existing = existingIdx !== -1 ? rows[existingIdx] : undefined;
    if (existing !== undefined) {
      this.deps.catalog.update(existing.id, draft);
      return this.deps.catalog.require(existing.id);
    }
    const taken = new Set(this.deps.catalog.rows().map((row) => row.name));
    const requestedName = draft.name?.trim();
    const base = sanitize((requestedName ?? "") || one.name) || "server";
    let name = base;
    for (let n = 2; taken.has(name); n += 1) {
      name = `${base}-${n}`;
    }
    const nextEnv = mergedFields(one.env, draft.env, "env", false);
    const nextHeaders = mergedFields(
      one.headers,
      draft.headers,
      "headers",
      false,
    );
    const nextTransport = draft.transport ?? one.transport;
    const nextCommand =
      draft.command !== undefined ? draft.command : one.command;
    const nextArgs = draft.args ?? one.args;
    const nextUrl = draft.url !== undefined ? draft.url : one.url;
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
        for (const place of one.from) {
          conflictingRuntimes.add(place.runtime);
        }
      }
      for (const other of one.others) {
        if (!sameDefinition(promotedDef, other)) {
          conflictingRuntimes.add(other.runtime);
        }
      }
    }
    const initialAgents = (
      draft.agents ?? this.#nativeAgentKeys(one.from)
    ).filter((targetId) => {
      if (conflictingRuntimes.size === 0) {
        return true;
      }
      for (const rt of this.#runtimesFromTargets([targetId])) {
        if (conflictingRuntimes.has(rt)) {
          return false;
        }
      }
      return true;
    });
    const added = this.deps.catalog.add({
      name,
      transport: nextTransport,
      ...(nextCommand === null ? {} : { command: nextCommand }),
      args: nextArgs,
      ...(Object.keys(nextEnv).length === 0 ? {} : { env: nextEnv }),
      ...(nextUrl === null ? {} : { url: nextUrl }),
      ...(Object.keys(nextHeaders).length === 0
        ? {}
        : { headers: nextHeaders }),
      agents: initialAgents,
      ...(draft.enabled === undefined ? {} : { enabled: draft.enabled }),
      ...(draft.direct === undefined ? {} : { direct: draft.direct }),
      ...(draft.disabledTools === undefined
        ? {}
        : { disabledTools: draft.disabledTools }),
      ...(draft.about === undefined ? {} : { about: draft.about }),
    });
    return this.deps.catalog.require(added.id);
  }

  /** All servers known on this machine (catalog + native) for Registry `have` deduplication. */
  allKnownLaunches(): KnownLaunch[] {
    const rows = this.deps.catalog.rows();
    const { servers: nativeOwn } = this.#scanNativeOwn();
    if (rows.length === 0 || nativeOwn.length === 0) {
      return [...rows, ...nativeOwn];
    }
    const defs = [...rows, ...nativeOwn];
    const pairs: [number, number][] = [];
    for (let n = 0; n < nativeOwn.length; n += 1) {
      for (let r = 0; r < rows.length; r += 1) {
        pairs.push([r, rows.length + n]);
      }
    }
    const results = mcpCompareDefs(defs, pairs);
    const merged: KnownLaunch[] = [...rows];
    for (let n = 0; n < nativeOwn.length; n += 1) {
      let known = false;
      for (let r = 0; r < rows.length; r += 1) {
        if (results[n * rows.length + r]?.sameLaunch === true) {
          known = true;
          break;
        }
      }
      const one = nativeOwn[n];
      if (!known && one !== undefined) {
        merged.push(one);
      }
    }
    return merged;
  }
}
