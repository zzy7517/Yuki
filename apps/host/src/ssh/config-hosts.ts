/*
 * `~/.ssh/config` host discovery, single-alias effective resolution (`ssh -G`),
 * forgotten-alias filtering, and 4-concurrency `routeKey` deduplication for
 * bulk SSH config imports (`ssh/hosts.ts`).
 */
import type {
  SshConfigHostResolved,
  SshConfigHostView,
} from "@yuki/client-contracts";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Store, sqlText, rowOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import { configWorld, loadSshConfig, parseSshGOutput } from "./config";
import {
  normalizeSshConfigAlias,
  type ConfigWorld,
  type SshConfigHost,
} from "./config-lexer";
import { SshRefused } from "./failure";
import type { SshHostRecord } from "./record";
import {
  CONFIG_MS,
  configArgs,
  failureOfRun,
  RESOLVE_MS,
  runSsh,
  type SshOptions,
  type SshRunError,
} from "./run";
import { DEFAULT_PORT, isValidPort } from "./target";

/** Maximum concurrent `ssh -G` probes during config listing or import (orca's `RESOLVE_CONCURRENCY`). */
export const RESOLVE_CONCURRENCY = 4;

/** How a host is reached besides by its address: through a proxy command, or through a jump host. */
export type SshProxy =
  | { kind: "proxy-command"; command: string }
  | { kind: "jump-host"; jumpHost: string };

/** A way in to a host, as `routeKey` reads it: where it connects, as whose, and through what. */
export interface SshWay {
  /** The name it is called by on the way (`%n`): an alias, or the host as typed. */
  alias: string;
  host: string;
  port: number;
  username: string;
  proxy?: SshProxy | null | undefined;
}

/**
 * The way in through something else, as a record or `ssh -G` says it: undefined is none, null is
 * both at once, which is no one way in (ssh takes one).
 */
export function proxyOf(
  proxyCommand: string,
  jumpHost: string,
): SshProxy | null | undefined {
  if (proxyCommand !== "" && jumpHost !== "") {
    return null;
  }
  if (proxyCommand !== "") {
    return { kind: "proxy-command", command: proxyCommand };
  }
  return jumpHost === "" ? undefined : { kind: "jump-host", jumpHost };
}

/**
 * Where a host really connects, for telling one way in from another (orca's `sshRouteKey`,
 * for system `ssh` alone): the host name whatever its case, the port, the user as spelled
 * (SSH users are case-sensitive), and the proxy with OpenSSH's `%h %p %r %n %%` expanded.
 * Empty when the route cannot be known, so that it never matches another: no host name, two
 * ways in at once, or a token in the proxy that only ssh can expand.
 */
export function routeKey(route: SshWay): string {
  const host = route.host.trim().toLowerCase();
  if (host === "") {
    return "";
  }
  let proxy = "";
  if (route.proxy !== undefined && route.proxy !== null) {
    const raw =
      route.proxy.kind === "proxy-command"
        ? route.proxy.command
        : route.proxy.jumpHost;
    const tokens: Record<string, string> = {
      h: route.host.trim(),
      p: String(route.port),
      r: route.username,
      n: route.alias,
      "%": "%",
    };
    // Expand exactly once, leaving percent signs introduced by a replacement untouched.
    let expanded = "";
    let cursor = 0;
    for (const token of raw.matchAll(/%(.)/gu)) {
      const value = tokens[token[0].slice(1)];
      if (value === undefined) {
        return "";
      }
      expanded += raw.slice(cursor, token.index) + value;
      cursor = token.index + token[0].length;
    }
    expanded += raw.slice(cursor);
    proxy = `${route.proxy.kind}:${expanded.trim()}`;
  }
  return [host, route.port, route.username.trim(), proxy].join("\u0000");
}

export function sshConfigPathOf(configDir?: string): string {
  return join(configDir ?? join(homedir(), ".ssh"), "config");
}

export function sshConfigWorldOf(configDir?: string): ConfigWorld {
  const dir = configDir ?? join(homedir(), ".ssh");
  return configWorld(join(dir, ".."));
}

export function loadUserSshConfig(configDir?: string): SshConfigHost[] {
  return loadSshConfig(sshConfigPathOf(configDir), sshConfigWorldOf(configDir));
}

/**
 * The aliases of the config that stand for a host the user has forgotten: it was brought from the
 * config (or named as one of its aliases), and removed since. The config still names it, so the
 * picker still lists it (marked `previouslyRemoved`) for the user to re-fill and add again, while
 * a sync or bulk import does not bring back what was removed on purpose.
 */
export function forgottenConfigAliases(store: Store): Set<string> {
  return new Set(
    store
      .readAll(
        rowOf({ config_host: sqlText }),
        "SELECT config_host FROM ssh_host WHERE removed_at IS NOT NULL AND config_host IS NOT NULL",
      )
      .map((one) => normalizeSshConfigAlias(one.config_host)),
  );
}

export function aliasIsKnownInConfig(
  host: string,
  config: readonly SshConfigHost[],
): boolean {
  const key = normalizeSshConfigAlias(host);
  return (
    key !== "" &&
    config.some((one) => normalizeSshConfigAlias(one.host) === key)
  );
}

/** The config's entry for an alias, spelled as the config spells it; `unknown_alias` when there is none. */
export function findSshConfigEntry(
  alias: string,
  configDir?: string,
): SshConfigHost {
  const key = normalizeSshConfigAlias(alias);
  const entry = loadUserSshConfig(configDir).find(
    (one) => normalizeSshConfigAlias(one.host) === key,
  );
  if (entry === undefined) {
    throw new Refusal("unknown_alias", `~/.ssh/config has no host ${alias}`, {
      alias,
    });
  }
  return entry;
}

export interface SshConfigEnv {
  readonly program: string;
  readonly options: SshOptions;
  readonly configDir?: string | undefined;
}

/** The route of an alias as `ssh -G` resolves it; empty when ssh could not say. */
async function resolvedRouteKey(
  alias: string,
  env: SshConfigEnv,
): Promise<string> {
  const run = await runSsh(
    env.program,
    configArgs(alias, env.options),
    CONFIG_MS,
  ).catch(() => undefined);
  if (run === undefined || run.code !== 0) {
    return "";
  }
  const resolved = parseSshGOutput(run.stdout, sshConfigWorldOf(env.configDir));
  if (resolved.hostname === "") {
    return "";
  }
  return routeKey({
    alias,
    host: resolved.hostname,
    port: isValidPort(resolved.port) ? resolved.port : DEFAULT_PORT,
    username: resolved.user,
    proxy: proxyOf(resolved.proxyCommand, resolved.proxyJump),
  });
}

/**
 * The routes of the aliases to add and of the hosts there are, for telling one way in from
 * another (`routeKey`): an alias as `ssh -G` resolves it; a host that came from the config by
 * the same, read for its alias; one described by hand by what its record says, which is what
 * ssh is given for it. Empty where the route is not known. Nothing is asked of ssh when there
 * is one alone, and at most `RESOLVE_CONCURRENCY` `ssh -G` run at once. All the asking
 * together has `resolveMs`: what is not answered by then is not known.
 */
export async function resolveSshRouteKeys(
  wanted: readonly SshConfigHost[],
  existing: readonly SshHostRecord[],
  env: SshConfigEnv,
): Promise<{ wanted: string[]; existing: string[] }> {
  const keys = {
    wanted: wanted.map(() => ""),
    existing: existing.map((one) => {
      if (one.source === "ssh-config" && one.configHost !== null) {
        return "";
      }
      return routeKey({
        alias: one.host,
        host: one.host,
        port: one.port,
        username: one.username,
        proxy: proxyOf(one.proxyCommand, one.jumpHost),
      });
    }),
  };
  const asks: { side: "wanted" | "existing"; at: number; alias: string }[] = [
    ...wanted.map((entry, at) => ({
      side: "wanted" as const,
      at,
      alias: entry.host,
    })),
    ...existing.flatMap((one, at) =>
      one.source === "ssh-config" && one.configHost !== null
        ? [{ side: "existing" as const, at, alias: one.configHost }]
        : [],
    ),
  ];
  if (wanted.length === 0 || wanted.length + existing.length < 2) {
    return keys;
  }
  const heard = new Map<string, Promise<string>>();
  const keyOf = (alias: string): Promise<string> => {
    const key = normalizeSshConfigAlias(alias);
    let asking = heard.get(key);
    if (asking === undefined) {
      asking = resolvedRouteKey(alias, env);
      heard.set(key, asking);
    }
    return asking;
  };
  let next = 0;
  let over = false;
  let stop: (() => void) | undefined;
  const budget = new Promise<null>((done) => {
    const timer = setTimeout(() => {
      over = true;
      done(null);
    }, env.options.resolveMs ?? RESOLVE_MS);
    timer.unref?.();
    stop = (): void => {
      clearTimeout(timer);
    };
  });
  const worker = async (): Promise<void> => {
    while (next < asks.length) {
      const ask = asks[next++]!;
      keys[ask.side][ask.at] = over
        ? ""
        : ((await Promise.race([keyOf(ask.alias), budget])) ?? "");
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(RESOLVE_CONCURRENCY, asks.length) }, worker),
  );
  stop?.();
  return keys;
}

/**
 * List `~/.ssh/config`'s concrete aliases with their own block values, marking which are
 * `alreadyAdded` (by alias or effective `routeKey`) and which were `previouslyRemoved`.
 */
export async function listSshConfigHosts(
  deps: SshConfigEnv & {
    readonly store: Store;
    readonly existing: readonly SshHostRecord[];
  },
): Promise<{
  hosts: SshConfigHostView[];
  configPath: string | null;
}> {
  const path = sshConfigPathOf(deps.configDir);
  const seen = new Set<string>();
  const forgotten = forgottenConfigAliases(deps.store);
  const entries: SshConfigHost[] = [];
  for (const entry of loadUserSshConfig(deps.configDir)) {
    const key = normalizeSshConfigAlias(entry.host);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    entries.push(entry);
  }
  const routes =
    deps.existing.length === 0
      ? undefined
      : await resolveSshRouteKeys(entries, deps.existing, deps);
  const byAlias = new Set(
    deps.existing.map((one) => normalizeSshConfigAlias(one.host)),
  );
  const byRoute = new Set((routes?.existing ?? []).filter((key) => key !== ""));
  const sameWay = (at: number): boolean => {
    const key = routes?.wanted[at] ?? "";
    return key !== "" && byRoute.has(key);
  };
  const hosts = entries.map((entry, at) => {
    const key = normalizeSshConfigAlias(entry.host);
    const alreadyAdded = byAlias.has(key) || sameWay(at);
    return {
      alias: entry.host,
      hostname: (entry.hostname ?? "") || entry.host,
      port: entry.port ?? DEFAULT_PORT,
      username: entry.user ?? "",
      ...(entry.identityFile === undefined
        ? {}
        : { identityFile: entry.identityFile }),
      ...(entry.proxyCommand === undefined
        ? {}
        : { proxyCommand: entry.proxyCommand }),
      ...(entry.proxyJump === undefined ? {} : { jumpHost: entry.proxyJump }),
      alreadyAdded,
      ...(!alreadyAdded && forgotten.has(key)
        ? { previouslyRemoved: true }
        : {}),
    };
  });
  return { hosts, configPath: existsSync(path) ? path : null };
}

/** Resolve one alias via `ssh -G` (Includes and `Match` included). */
export async function resolveSshConfigHost(
  raw: string,
  env: SshConfigEnv,
): Promise<SshConfigHostResolved> {
  const entry = findSshConfigEntry(raw, env.configDir);
  const run = await runSsh(
    env.program,
    configArgs(entry.host, env.options),
    CONFIG_MS,
  ).catch((error: unknown) => {
    throw error instanceof SshRefused
      ? error
      : new SshRefused(failureOfRun(error as SshRunError));
  });
  const resolved =
    run.code === 0
      ? parseSshGOutput(run.stdout, sshConfigWorldOf(env.configDir))
      : undefined;
  if (resolved === undefined || resolved.hostname === "") {
    throw new Refusal(
      "config_unresolved",
      "ssh could not read its configuration for that alias",
    );
  }
  return {
    alias: entry.host,
    hostname: resolved.hostname,
    port: isValidPort(resolved.port) ? resolved.port : DEFAULT_PORT,
    username: resolved.user,
    identityFiles: resolved.identityFiles,
    proxyCommand: resolved.proxyCommand,
    jumpHost: resolved.proxyJump,
  };
}

/**
 * Import the given `~/.ssh/config` aliases atomically as far as alias validation goes, skipping
 * previously removed aliases and deduplicating aliases sharing an effective `routeKey`.
 */
export async function importSshConfigHosts(
  aliases: readonly string[],
  deps: SshConfigEnv & {
    readonly store: Store;
    readonly list: () => SshHostRecord[];
    readonly add: (
      input: {
        host: string;
        port: number;
        username: string;
        identityFile: string;
        proxyCommand: string;
        jumpHost: string;
        configHost: string;
      },
      config: readonly SshConfigHost[],
    ) => { record: SshHostRecord; existed: boolean };
  },
): Promise<{
  records: SshHostRecord[];
  added: number;
  existed: number;
}> {
  const config = loadUserSshConfig(deps.configDir);
  const known = new Map<string, SshConfigHost>();
  for (const entry of config) {
    const key = normalizeSshConfigAlias(entry.host);
    if (!known.has(key)) {
      known.set(key, entry);
    }
  }
  const entries = aliases.map((alias) => {
    const entry = known.get(normalizeSshConfigAlias(alias));
    if (entry === undefined) {
      throw new Refusal("unknown_alias", `~/.ssh/config has no host ${alias}`, {
        alias,
      });
    }
    return entry;
  });
  const forgotten = forgottenConfigAliases(deps.store);
  const kept = entries.filter(
    (entry) => !forgotten.has(normalizeSshConfigAlias(entry.host)),
  );
  const existing = deps.list();
  const done = new Map<string, SshHostRecord>();
  for (const one of existing) {
    const key = normalizeSshConfigAlias(one.host);
    if (!done.has(key)) {
      done.set(key, one);
    }
  }
  const asked = kept.flatMap((entry, at) =>
    done.has(normalizeSshConfigAlias(entry.host)) ? [] : [at],
  );
  const routes = await resolveSshRouteKeys(
    asked.map((at) => kept[at]!),
    existing,
    deps,
  );
  const byRoute = new Map<string, SshHostRecord>();
  routes.existing.forEach((key, at) => {
    const record = existing[at];
    if (key !== "" && record !== undefined) {
      byRoute.set(key, record);
    }
  });
  const keyOf = new Map(asked.map((at, i) => [at, routes.wanted[i] ?? ""]));
  const records: SshHostRecord[] = [];
  let added = 0;
  let existed = 0;
  for (const [at, entry] of kept.entries()) {
    const key = keyOf.get(at) ?? "";
    const same =
      done.get(normalizeSshConfigAlias(entry.host)) ??
      (key === "" ? undefined : byRoute.get(key));
    const result =
      same === undefined
        ? deps.add(
            {
              host: entry.host,
              port: entry.port ?? DEFAULT_PORT,
              username: entry.user ?? "",
              identityFile: entry.identityFile ?? "",
              proxyCommand: entry.proxyCommand ?? "",
              jumpHost: entry.proxyJump ?? "",
              configHost: entry.host,
            },
            config,
          )
        : { record: same, existed: true };
    records.push(result.record);
    if (result.existed) {
      existed += 1;
    } else {
      added += 1;
    }
    done.set(normalizeSshConfigAlias(entry.host), result.record);
    if (key !== "") {
      byRoute.set(key, result.record);
    }
  }
  return { records, added, existed };
}
