/*
 * OpenSSH configuration parsing, `Include` expansion, token expansion, and `ssh -G`
 * output parsing. Argument tokenization (`open-ssh` vs `quoted-include`) runs in
 * Blood (`native/core/ssh_lexer.blood`) via `@yuki/native`.
 */
import { splitSshArguments } from "@yuki/native";
import {
  existsSync,
  globSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import path, { posix, win32 } from "node:path";

/** An alias of the config, with what its own block says of it. */
export interface SshConfigHost {
  /** The alias. */
  host: string;
  hostname?: string;
  port?: number;
  user?: string;
  identityFile?: string;
  proxyCommand?: string;
  proxyJump?: string;
}

/** What a config file is read relative to: the home (`~`, `%d`), and the machine, for the tokens an `Include` may hold. */
export interface ConfigWorld {
  home: string;
  username: string;
  hostname: string;
  uid?: string | undefined;
}

/** What `ssh -G` says of an alias: the few things a host record keeps, and what a connection is to make of the host's key. */
export interface SshResolvedConfig {
  hostname: string;
  user: string;
  port: number;
  identityFiles: string[];
  proxyCommand: string;
  proxyJump: string;
  /**
   * The files the host's key is looked for in, as the config says of them
   * (`userknownhostsfile`, several on one line): none of them for `none`, null when ssh did not
   * say, where OpenSSH's own default is read for the user.
   */
  knownHostsFiles: string[] | null;
  /** What ssh is to make of a key it does not know (`stricthostkeychecking`); OpenSSH 10 prints `true` for yes and `false` for no. */
  strictHostKeyChecking: "ask" | "accept-new" | "yes" | "no";
}

export type EnvLookup = (name: string) => string | undefined;
export type PathApi = typeof posix;

export interface ParseSshGOptions {
  readonly lookupEnv?: EnvLookup | undefined;
  readonly fallbackHome?: (() => string) | undefined;
  readonly pathApi?: PathApi | undefined;
}

export const MAX_INCLUDE_GLOB_MATCHES = 256;
export const MAX_INCLUDE_FILE_BYTES = 1024 * 1024;

/** Tokens whose value is the host being connected to: an `Include` with one depends on the alias. */
export const TARGET_DEPENDENT_INCLUDE_TOKENS: ReadonlySet<string> = new Set([
  "h",
  "n",
  "p",
  "r",
  "j",
  "k",
  "C",
]);

/** Where `~` is in the config: the home given, as OpenSSH expands it to the passwd entry's. */
export function resolveSshConfigHomePath(
  filepath: string,
  home: string,
  pathApi: PathApi = path,
): string {
  if (filepath === "~") {
    return home;
  }
  if (filepath.startsWith("~/") || filepath.startsWith("~\\")) {
    return pathApi.join(
      home,
      ...filepath
        .slice(2)
        .split(/[\\/]+/u)
        .filter(Boolean),
    );
  }
  return filepath;
}

/** OpenSSH Host matching is case-insensitive: one way to write an alias, for the picker, the import and the duplicate check. */
export const normalizeSshConfigAlias = (
  alias: string | null | undefined,
): string =>
  alias !== undefined && alias !== null && alias !== ""
    ? alias.trim().toLowerCase()
    : "";

export function configWorld(home: string): ConfigWorld {
  let username = process.env.USER ?? process.env.USERNAME ?? "";
  let uid: string | undefined = undefined;
  try {
    const info = userInfo();
    if (info.username !== "") {
      username = info.username;
    }
    if (info.uid >= 0) {
      uid = String(info.uid);
    }
  } catch {
    // The environment's names are what there are.
  }
  if (uid === undefined && typeof process.getuid === "function") {
    uid = String(process.getuid());
  }
  return { home, username, hostname: hostname(), uid };
}

/* ---------------------------------------------------------------- lexing */

export function parseConfigDirective(
  line: string,
): { key: string; rawValue: string } | null {
  const match = /^([^=\s]+)(?:\s*=\s*|\s+)(.*)$/u.exec(line);
  if (match?.[1] === undefined || match[2] === undefined) {
    return null;
  }
  return { key: match[1].toLowerCase(), rawValue: match[2].trim() };
}

export function parseScalarConfigValue(input: string): string {
  // OpenSSH scalar values discard wrapping quotes and inline comments.
  return splitSshArguments(input, "open-ssh")[0] ?? "";
}

export function parseIncludeDirective(line: string): string[] | null {
  const trimmed = line.trimStart();
  if (trimmed === "" || trimmed.startsWith("#")) {
    return null;
  }
  const directive = parseConfigDirective(trimmed);
  if (directive?.key !== "include") {
    return null;
  }
  const args = splitSshArguments(directive.rawValue, "quoted-include");
  return args.length > 0 ? args : null;
}

/* ---------------------------------------------------------------- parsing */

function parseDecimalInt(raw: string): number {
  const match = /^\s*([+-]?\d+)/u.exec(raw);
  if (match?.[1] === undefined) {
    return Number.NaN;
  }
  return Math.trunc(Number(match[1]));
}

function appendHosts(target: SshConfigHost[], entries: SshConfigHost[]): void {
  // One by one: a `Host` line may name very many aliases, too many to spread.
  for (const entry of entries) {
    target.push(entry);
  }
}

/**
 * The concrete OpenSSH aliases of a config's text, a `Host` line with many patterns being one
 * alias per pattern. A pattern with a wildcard, or a negated one, names no alias of its own:
 * its block is skipped, and the aliases a wildcard would match are ssh's to know.
 */
export function parseSshConfig(
  content: string,
  home: string,
  pathApi: PathApi = path,
): SshConfigHost[] {
  const hosts: SshConfigHost[] = [];
  let current: SshConfigHost[] = [];

  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }

    const directive = parseConfigDirective(line);
    if (directive === null) {
      continue;
    }
    const { key, rawValue } = directive;

    if (key === "host") {
      appendHosts(hosts, current);
      const patterns = splitSshArguments(rawValue, "open-ssh");
      const concrete = patterns.filter(
        (pattern) =>
          !pattern.startsWith("!") &&
          !pattern.includes("*") &&
          !pattern.includes("?"),
      );
      current =
        concrete.length === 0
          ? []
          : concrete.map((pattern) => ({ host: pattern }));
      continue;
    }

    // A `Match` block depends on how the connection is made: nothing in it is read.
    if (key === "match") {
      appendHosts(hosts, current);
      current = [];
      continue;
    }

    if (current.length === 0) {
      continue;
    }
    const value = parseScalarConfigValue(rawValue);

    // Why: OpenSSH uses the first obtained value for single-valued parameters.
    switch (key) {
      case "hostname":
        for (const host of current) {
          host.hostname ??= value;
        }
        break;
      case "port": {
        const parsed = parseDecimalInt(value);
        const port = Number.isNaN(parsed) || parsed === 0 ? 22 : parsed;
        for (const host of current) {
          host.port ??= port;
        }
        break;
      }
      case "user":
        for (const host of current) {
          host.user ??= value;
        }
        break;
      case "identityfile":
        // The last one is kept: it is what a form shows, and ssh tries every one of them.
        for (const host of current) {
          host.identityFile = resolveSshConfigHomePath(value, home, pathApi);
        }
        break;
      // ProxyCommand is a shell snippet; preserve its quotes and # characters.
      case "proxycommand":
        for (const host of current) {
          host.proxyCommand ??= rawValue.trim();
        }
        break;
      case "proxyjump":
        for (const host of current) {
          host.proxyJump ??= value;
        }
        break;
      default:
        break;
    }
  }

  appendHosts(hosts, current);
  return hosts;
}

/* ---------------------------------------------------------------- include tokens & paths */

export function compareCodePoints(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** `${NAME}` from `lookupEnv`; null when any referenced name is unset (OpenSSH refuses the pattern then). */
export function expandEnvironmentVariables(
  input: string,
  lookupEnv: EnvLookup,
): string | null {
  let output = "";
  let cursor = 0;
  for (const match of input.matchAll(/\$\{([^}]+)\}/gu)) {
    const name = match[1];
    if (name === undefined) {
      continue;
    }
    const value = lookupEnv(name);
    if (value === undefined) {
      return null;
    }
    output += input.slice(cursor, match.index) + value;
    cursor = match.index + match[0].length;
  }
  return output + input.slice(cursor);
}

export function expandIncludeTokens(
  input: string,
  world: ConfigWorld,
): string | null {
  let output = "";
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (char === undefined) {
      continue;
    }
    if (char !== "%") {
      output += char;
      continue;
    }
    const token = input[i + 1];
    if (token === undefined || token === "") {
      output += char;
      continue;
    }
    if (token === "%") {
      output += "%";
      i += 1;
      continue;
    }
    if (TARGET_DEPENDENT_INCLUDE_TOKENS.has(token)) {
      return null;
    }
    if (token === "d") {
      output += world.home;
      i += 1;
      continue;
    }
    if (token === "u") {
      output += world.username;
      i += 1;
      continue;
    }
    if (token === "i") {
      if (world.uid === undefined || world.uid === "") {
        return null;
      }
      output += world.uid;
      i += 1;
      continue;
    }
    if (token === "l") {
      output += world.hostname;
      i += 1;
      continue;
    }
    if (token === "L") {
      const firstLabel = world.hostname.split(".")[0] ?? "";
      output += firstLabel !== "" ? firstLabel : world.hostname;
      i += 1;
      continue;
    }
    output += `%${token}`;
    i += 1;
  }
  return output;
}

export function resolveIncludePatternPath(
  input: string,
  worldHome: string,
  rootDir: string,
  pathApi: PathApi,
): string {
  if (input === "~") {
    return worldHome;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return pathApi.join(worldHome, input.slice(2));
  }
  if (pathApi.isAbsolute(input)) {
    return pathApi.normalize(input);
  }
  return pathApi.normalize(pathApi.join(rootDir, input));
}

export function hasGlobPattern(input: string): boolean {
  return /[*?[]/u.test(input);
}

export function pathApiFor(filePath: string): PathApi {
  return /^[a-zA-Z]:[\\/]/u.test(filePath) ||
    filePath.startsWith(String.raw`\\`)
    ? win32
    : posix;
}

/* ---------------------------------------------------------------- Includes */

interface IncludeContext {
  cache: Map<string, string>;
  world: ConfigWorld;
  pathApi: PathApi;
  /** The directory of the file the reading started from: a relative `Include` is from there. */
  rootDir: string;
}

const lookupProcessEnv = (name: string): string | undefined =>
  process.env[name];

/**
 * The text of the config at `configPath` with every `Include` replaced by the lines of the
 * files it names. A file that is not there, not a regular file, too large, or already being
 * read (a cycle), contributes nothing.
 */
function expandSshConfigIncludes(
  configPath: string,
  world: ConfigWorld,
): string {
  const pathApi = pathApiFor(configPath);
  const context: IncludeContext = {
    cache: new Map(),
    world,
    pathApi,
    rootDir: pathApi.dirname(configPath),
  };
  return expandSshConfigFile(configPath, context, []).join("\n");
}

function expandSshConfigFile(
  filePath: string,
  context: IncludeContext,
  activeStack: string[],
): string[] {
  const canonicalPath = getCanonicalPath(filePath);
  if (
    canonicalPath === null ||
    canonicalPath === "" ||
    activeStack.includes(canonicalPath)
  ) {
    return [];
  }

  const rawContent = readCachedFile(canonicalPath, context);
  if (rawContent === null) {
    return [];
  }

  const expandedLines: string[] = [];
  const nextStack = [...activeStack, canonicalPath];

  for (const line of rawContent.split(/\r?\n/u)) {
    const includeArgs = parseIncludeDirective(line);
    if (includeArgs === null) {
      expandedLines.push(line);
      continue;
    }
    for (const includeArg of includeArgs) {
      for (const matchedPath of resolveIncludePaths(includeArg, context)) {
        for (const expanded of expandSshConfigFile(
          matchedPath,
          context,
          nextStack,
        )) {
          expandedLines.push(expanded);
        }
      }
    }
  }
  return expandedLines;
}

function readCachedFile(
  filePath: string,
  context: IncludeContext,
): string | null {
  const cached = context.cache.get(filePath);
  if (cached !== undefined) {
    return cached;
  }
  if (!isReadableRegularFile(filePath)) {
    return null;
  }
  try {
    const content = readFileSync(filePath, "utf8");
    context.cache.set(filePath, content);
    return content;
  } catch {
    return null;
  }
}

function resolveIncludePaths(
  pattern: string,
  context: IncludeContext,
): string[] {
  const withEnv = expandEnvironmentVariables(pattern, lookupProcessEnv);
  if (withEnv === null) {
    return [];
  }
  const withTokens = expandIncludeTokens(withEnv, context.world);
  if (withTokens === null) {
    return [];
  }

  const absolutePattern = resolveIncludePatternPath(
    withTokens,
    context.world.home,
    context.rootDir,
    context.pathApi,
  );
  if (hasGlobPattern(absolutePattern)) {
    try {
      // OpenSSH glob(3) orders matches bytewise, not by locale collation.
      const matches = globSync(absolutePattern).toSorted(compareCodePoints);
      return matches.length > MAX_INCLUDE_GLOB_MATCHES
        ? matches.slice(0, MAX_INCLUDE_GLOB_MATCHES)
        : matches;
    } catch {
      return [];
    }
  }
  return existsSync(absolutePattern) ? [absolutePattern] : [];
}

function getCanonicalPath(filePath: string): string | null {
  try {
    return realpathSync.native(filePath);
  } catch {
    return null;
  }
}

function isReadableRegularFile(filePath: string): boolean {
  try {
    const stats = statSync(filePath);
    return stats.isFile() && stats.size <= MAX_INCLUDE_FILE_BYTES;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------- reading */

/** The user's config: the aliases in it, once its `Include`s are followed. No file is an empty list. */
export function loadSshConfig(
  configPath: string,
  world: ConfigWorld,
): SshConfigHost[] {
  if (!existsSync(configPath)) {
    return [];
  }
  try {
    return parseSshConfig(
      expandSshConfigIncludes(configPath, world),
      world.home,
    );
  } catch {
    return [];
  }
}

/* ---------------------------------------------------------------- ssh -G */

type TokenSource = (
  resolved: ReadonlyMap<string, string>,
  world: ConfigWorld,
  fallbackHome: (() => string) | undefined,
) => string | undefined;

const TOKEN_SOURCES: Record<string, TokenSource> = {
  "%": () => "%",
  d: (_resolved, world, fallbackHome) =>
    world.home !== "" ? world.home : fallbackHome?.(),
  u: (_resolved, world) => (world.username !== "" ? world.username : undefined),
  i: (_resolved, world) => world.uid,
  l: (_resolved, world) => world.hostname,
  L: (_resolved, world) => {
    const firstLabel = world.hostname.split(".")[0] ?? "";
    return firstLabel !== "" ? firstLabel : world.hostname;
  },
  h: (resolved) => resolved.get("hostname"),
  n: (resolved) => resolved.get("host"),
  p: (resolved) => resolved.get("port"),
  r: (resolved) => resolved.get("user"),
};

/** `ssh -G` prints IdentityFile `%x` and `${NAME}` raw (OpenSSH expands them at connect time), e.g. `%d/key.pem`. */
export function expandIdentityFileTokens(
  value: string,
  resolved: ReadonlyMap<string, string>,
  world: ConfigWorld,
  lookupEnv?: EnvLookup,
  fallbackHome?: () => string,
): string {
  if (!value.includes("%") && !value.includes("${")) {
    return value;
  }
  // One pass, like OpenSSH: a replacement is never scanned for further tokens.
  let expanded = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === undefined) {
      continue;
    }
    if (char === "$" && value[index + 1] === "{") {
      const end = value.indexOf("}", index + 2);
      const envValue =
        end === -1 ? undefined : lookupEnv?.(value.slice(index + 2, end));
      // OpenSSH refuses the path when NAME is unset; keep it raw so it reads as missing.
      if (envValue === undefined) {
        return value;
      }
      expanded += envValue;
      index = end;
      continue;
    }
    if (char !== "%") {
      expanded += char;
      continue;
    }
    const name = value[index + 1] ?? "";
    const source = Object.hasOwn(TOKEN_SOURCES, name)
      ? TOKEN_SOURCES[name]
      : undefined;
    const replacement = source?.(resolved, world, fallbackHome);
    // Unknown tokens (%C, %j, %k) need OpenSSH internals; keep the raw path rather than guess.
    if (replacement === undefined) {
      return value;
    }
    expanded += replacement;
    index += 1;
  }
  return expanded;
}

function parseKnownHostsFiles(
  map: ReadonlyMap<string, string>,
): string[] | null {
  if (!map.has("userknownhostsfile")) {
    return null;
  }
  const known = (map.get("userknownhostsfile") ?? "").trim();
  if (known === "" || known.toLowerCase() === "none") {
    return [];
  }
  return known.split(/\s+/u).filter(Boolean);
}

function parseStrictHostKeyChecking(
  map: ReadonlyMap<string, string>,
): "ask" | "accept-new" | "yes" | "no" {
  const strict = (map.get("stricthostkeychecking") ?? "ask")
    .trim()
    .toLowerCase();
  if (strict === "true" || strict === "yes") {
    return "yes";
  }
  if (strict === "false" || strict === "no" || strict === "off") {
    return "no";
  }
  if (strict === "accept-new") {
    return "accept-new";
  }
  return "ask";
}

/**
 * Pure parser for the text `ssh -G <alias>` printed: one `key value` a line, the effective config.
 * `IdentityFile` comes as many lines; `none` is how ssh says a proxy is not set; lines containing
 * NUL bytes are ignored.
 */
export function parseSshGOutputPure(
  stdout: string,
  world: ConfigWorld,
  options: ParseSshGOptions = {},
): SshResolvedConfig {
  const pathApi = options.pathApi ?? path;
  const map = new Map<string, string>();
  const rawIdentityFiles: string[] = [];
  for (const line of stdout.split("\n")) {
    const space = line.indexOf(" ");
    if (space === -1) {
      continue;
    }
    // What ssh prints has no NUL in it: a line with one is not ssh's word, and is not read.
    if (line.includes("\0")) {
      continue;
    }
    const key = line.slice(0, space).toLowerCase();
    const value = line.slice(space + 1).trim();
    if (key === "identityfile") {
      // `IdentityFile none` loads no key; it is not a path.
      if (value.toLowerCase() !== "none") {
        rawIdentityFiles.push(value);
      }
    } else {
      map.set(key, value);
    }
  }
  // Tokens need hostname/user/port, which ssh -G may print after the identityfile lines.
  const identityFiles = rawIdentityFiles.map((value) => {
    const expanded = expandIdentityFileTokens(
      value,
      map,
      world,
      options.lookupEnv,
      options.fallbackHome,
    );
    return resolveSshConfigHomePath(expanded, world.home, pathApi);
  });
  const proxy = (name: string): string => {
    const raw = map.get(name);
    return raw !== undefined && raw !== "" && raw !== "none" ? raw : "";
  };
  return {
    hostname: map.get("hostname") ?? "",
    user: map.get("user") ?? "",
    port: parseDecimalInt(map.get("port") ?? "22"),
    identityFiles,
    proxyCommand: proxy("proxycommand"),
    proxyJump: proxy("proxyjump"),
    knownHostsFiles: parseKnownHostsFiles(map),
    strictHostKeyChecking: parseStrictHostKeyChecking(map),
  };
}

/**
 * The text `ssh -G <alias>` printed, bound to the current process environment and OS home
 * directory fallback.
 */
export function parseSshGOutput(
  stdout: string,
  world: ConfigWorld,
): SshResolvedConfig {
  return parseSshGOutputPure(stdout, world, {
    lookupEnv: lookupProcessEnv,
    fallbackHome: homedir,
  });
}
