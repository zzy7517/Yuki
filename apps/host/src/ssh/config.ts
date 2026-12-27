/*
 * Reading the user's `~/.ssh/config`, for the list of aliases a host can be added from.
 *
 * Ported from orca (stablyai/orca, MIT, at the commit in `scripts/vendor/ORCA_COMMIT`; its notice
 * is kept whole in `scripts/vendor/orca-LICENSE`), under `src/main/ssh/config/`:
 *
 * - `parseSshConfig`, `parseConfigDirective`, `parseScalarConfigValue`,
 *   `splitOpenSshArguments` of `ssh-config-parser.ts`: the concrete aliases of a config (a
 *   `Host` line with no `*`, `?` or `!` in a pattern), in file order. A `Match` block ends the
 *   one before it and is not read: what a `Match` gives an alias only ssh knows. Within a
 *   block the first value of an option is the one kept, as OpenSSH reads a config.
 * - `expandSshConfigIncludes` and what it calls of `ssh-config-include-expander.ts`: an
 *   `Include` line is replaced by the lines of the files it names (`~`, `${ENV}`, `%d`, `%u`,
 *   `%i`, `%l`, `%L`, `%%`, globs bytewise), each file once, none over 1 MiB, at most 256 files
 *   to a pattern. An `Include` that depends on the host being connected to (`%h`, `%n`, `%p`,
 *   `%r`, `%j`, `%k`, `%C`) is left out: its files depend on the alias.
 * - `resolveSshConfigHomePath` of `ssh-config-path-expansion.ts` and
 *   `normalizeSshConfigAlias` of `shared/remote-runtime/ssh/ssh-config-alias.ts`.
 * - `parseSshGOutput` of `ssh-g-config-resolution.ts` and `expandIdentityFileTokens` of
 *   `ssh-identity-file-tokens.ts`: what `ssh -G` prints.
 *
 * Changed: everything `ssh -G` resolves for a connection is still ssh's (only what a page
 * shows before a host is added is read here); the home directory, the user and the host name
 * the tokens expand to are the caller's to give (a test gives its own); and what orca has for
 * Windows' `%ProgramData%` and for a `-F` of a divergent home is left out. Of Yuki's own: a
 * line of `ssh -G`'s output with a NUL in it is not read.
 */
import {
  existsSync,
  globSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join, posix, win32 } from "node:path";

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

export function configWorld(home: string): ConfigWorld {
  let username = process.env.USER ?? process.env.USERNAME ?? "";
  let uid: string | undefined;
  try {
    const info = userInfo();
    if (info.username) {
      username = info.username;
    }
    if (typeof info.uid === "number" && info.uid >= 0) {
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

/** Where `~` is in the config: the home given, as OpenSSH expands it to the passwd entry's. */
function resolveSshConfigHomePath(filepath: string, home: string): string {
  if (filepath === "~") {
    return home;
  }
  if (filepath.startsWith("~/") || filepath.startsWith("~\\")) {
    return join(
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

/* ---------------------------------------------------------------- parsing */

/**
 * The concrete OpenSSH aliases of a config's text, a `Host` line with many patterns being one
 * alias per pattern. A pattern with a wildcard, or a negated one, names no alias of its own:
 * its block is skipped, and the aliases a wildcard would match are ssh's to know.
 */
function parseSshConfig(content: string, home: string): SshConfigHost[] {
  const hosts: SshConfigHost[] = [];
  let current: SshConfigHost[] = [];

  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const directive = parseConfigDirective(line);
    if (!directive) {
      continue;
    }
    const { key, rawValue } = directive;

    if (key === "host") {
      appendHosts(hosts, current);
      const patterns = splitOpenSshArguments(rawValue);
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
      case "port":
        for (const host of current) {
          host.port ??= Number.parseInt(value, 10) || 22;
        }
        break;
      case "user":
        for (const host of current) {
          host.user ??= value;
        }
        break;
      case "identityfile":
        // The last one is kept: it is what a form shows, and ssh tries every one of them.
        for (const host of current) {
          host.identityFile = resolveSshConfigHomePath(value, home);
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
    }
  }

  appendHosts(hosts, current);
  return hosts;
}

function appendHosts(target: SshConfigHost[], entries: SshConfigHost[]): void {
  // One by one: a `Host` line may name very many aliases, too many to spread.
  for (const entry of entries) {
    target.push(entry);
  }
}

function parseConfigDirective(
  line: string,
): { key: string; rawValue: string } | null {
  const match = /^([^=\s]+)(?:\s*=\s*|\s+)(.*)$/u.exec(line);
  if (match?.[1] === undefined || match[2] === undefined) {
    return null;
  }
  return { key: match[1].toLowerCase(), rawValue: match[2].trim() };
}

function parseScalarConfigValue(input: string): string {
  // OpenSSH scalar values discard wrapping quotes and inline comments.
  return splitOpenSshArguments(input)[0] ?? "";
}

/** The words of a line's value: whitespace apart, double quotes off, a backslash in quotes escaping, a comment dropped. */
function splitOpenSshArguments(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;

  for (const char of input) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (inQuotes && char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    // Inline comments must not become aliases.
    if (!inQuotes && char === "#") {
      break;
    }
    if (!inQuotes && /\s/u.test(char)) {
      if (current) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) {
    args.push(current);
  }
  return args;
}

/* ---------------------------------------------------------------- Includes */

const MAX_INCLUDE_GLOB_MATCHES = 256;
const MAX_INCLUDE_FILE_BYTES = 1024 * 1024;
/** Tokens whose value is the host being connected to: an `Include` with one depends on the alias. */
const TARGET_DEPENDENT_INCLUDE_TOKENS = new Set([
  "h",
  "n",
  "p",
  "r",
  "j",
  "k",
  "C",
]);

type PathApi = typeof posix | typeof win32;

interface IncludeContext {
  cache: Map<string, string>;
  world: ConfigWorld;
  pathApi: PathApi;
  /** The directory of the file the reading started from: a relative `Include` is from there. */
  rootDir: string;
}

/**
 * The text of the config at `configPath` with every `Include` replaced by the lines of the
 * files it names. A file that is not there, not a regular file, too large, or already being
 * read (a cycle), contributes nothing.
 */
function expandSshConfigIncludes(
  configPath: string,
  world: ConfigWorld,
): string {
  const context: IncludeContext = {
    cache: new Map(),
    world,
    pathApi: getPathApi(configPath),
    rootDir: getPathApi(configPath).dirname(configPath),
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
    if (!includeArgs) {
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
    const content = readFileSync(filePath, "utf-8");
    context.cache.set(filePath, content);
    return content;
  } catch {
    return null;
  }
}

function parseIncludeDirective(line: string): string[] | null {
  const trimmed = line.trimStart();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }
  const directive = parseConfigDirective(trimmed);
  if (directive?.key !== "include") {
    return null;
  }
  const args = splitQuotedArguments(directive.rawValue);
  return args.length > 0 ? args : null;
}

function splitQuotedArguments(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    if (inQuotes && char === "\\" && input[i + 1] === '"') {
      current += '"';
      i += 1;
      continue;
    }
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && char === "#") {
      break;
    }
    if (!inQuotes && /\s/u.test(char)) {
      if (current) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) {
    args.push(current);
  }
  return args;
}

function resolveIncludePaths(
  pattern: string,
  context: IncludeContext,
): string[] {
  const withEnv = expandEnvironmentVariables(pattern);
  if (withEnv === null) {
    return [];
  }
  const withTokens = expandIncludeTokens(withEnv, context);
  if (withTokens === null) {
    return [];
  }

  const absolutePattern = resolveIncludePatternPath(withTokens, context);
  if (hasGlobPattern(absolutePattern)) {
    try {
      // OpenSSH glob(3) orders matches bytewise, not by locale collation.
      const matches = globSync(absolutePattern).sort(compareCodePoints);
      return matches.length > MAX_INCLUDE_GLOB_MATCHES
        ? matches.slice(0, MAX_INCLUDE_GLOB_MATCHES)
        : matches;
    } catch {
      return [];
    }
  }
  return existsSync(absolutePattern) ? [absolutePattern] : [];
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** `${NAME}` from the environment; null when one is unset (OpenSSH refuses the pattern then). */
function expandEnvironmentVariables(input: string): string | null {
  let missing = false;
  const expanded = input.replaceAll(/\$\{([^}]+)\}/gu, (_, name: string) => {
    const value = process.env[name];
    if (value === undefined) {
      missing = true;
      return "";
    }
    return value;
  });
  return missing ? null : expanded;
}

function expandIncludeTokens(
  input: string,
  context: IncludeContext,
): string | null {
  let output = "";
  const world = context.world;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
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
      output += (world.hostname.split(".")[0] ?? "") || world.hostname;
      i += 1;
      continue;
    }
    output += `%${token}`;
    i += 1;
  }
  return output;
}

function resolveIncludePatternPath(
  input: string,
  context: IncludeContext,
): string {
  const pathApi = context.pathApi;
  const home = context.world.home;
  if (input === "~") {
    return home;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return pathApi.join(home, input.slice(2));
  }
  if (pathApi.isAbsolute(input)) {
    return pathApi.normalize(input);
  }
  return pathApi.normalize(pathApi.join(context.rootDir, input));
}

function hasGlobPattern(input: string): boolean {
  return /[*?[]/u.test(input);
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

function getPathApi(filePath: string): PathApi {
  return /^[a-zA-Z]:[\\/]/u.test(filePath) ||
    filePath.startsWith(String.raw`\\`)
    ? win32
    : posix;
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

/** What `ssh -G` says of an alias: the few things a host record keeps, and what a connection is to make of the host's key. */
interface SshResolvedConfig {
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

/**
 * The text `ssh -G <alias>` printed: one `key value` a line, the effective config. `IdentityFile`
 * comes as many lines; `none` is how ssh says a proxy is not set.
 */
export function parseSshGOutput(
  stdout: string,
  world: ConfigWorld,
): SshResolvedConfig {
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
    const key = line.substring(0, space).toLowerCase();
    const value = line.substring(space + 1).trim();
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
  const identityFiles = rawIdentityFiles.map((value) =>
    resolveSshConfigHomePath(
      expandIdentityFileTokens(value, map, world),
      world.home,
    ),
  );
  const proxy = (name: string): string => {
    const raw = map.get(name);
    return raw !== undefined && raw !== "" && raw !== "none" ? raw : "";
  };
  const known = (map.get("userknownhostsfile") ?? "").trim();
  const strict = (map.get("stricthostkeychecking") ?? "ask")
    .trim()
    .toLowerCase();
  return {
    hostname: map.get("hostname") ?? "",
    user: map.get("user") ?? "",
    port: Number.parseInt(map.get("port") ?? "22", 10),
    identityFiles,
    proxyCommand: proxy("proxycommand"),
    proxyJump: proxy("proxyjump"),
    knownHostsFiles: !map.has("userknownhostsfile")
      ? null
      : known === "" || known.toLowerCase() === "none"
        ? []
        : known.split(/\s+/u).filter(Boolean),
    strictHostKeyChecking: ["true", "yes"].includes(strict)
      ? "yes"
      : ["false", "no", "off"].includes(strict)
        ? "no"
        : strict === "accept-new"
          ? "accept-new"
          : "ask",
  };
}

type TokenSource = (
  resolved: ReadonlyMap<string, string>,
  world: ConfigWorld,
) => string | undefined;

const TOKEN_SOURCES: Record<string, TokenSource> = {
  "%": () => "%",
  d: (_resolved, world) => world.home || homedir(),
  u: (_resolved, world) => world.username || undefined,
  i: (_resolved, world) => world.uid,
  l: (_resolved, world) => world.hostname,
  L: (_resolved, world) =>
    (world.hostname.split(".")[0] ?? "") || world.hostname,
  h: (resolved) => resolved.get("hostname"),
  n: (resolved) => resolved.get("host"),
  p: (resolved) => resolved.get("port"),
  r: (resolved) => resolved.get("user"),
};

/** `ssh -G` prints IdentityFile `%x` and `${NAME}` raw (OpenSSH expands them at connect time), e.g. `%d/key.pem`. */
function expandIdentityFileTokens(
  value: string,
  resolved: ReadonlyMap<string, string>,
  world: ConfigWorld,
): string {
  if (!value.includes("%") && !value.includes("${")) {
    return value;
  }
  // One pass, like OpenSSH: a replacement is never scanned for further tokens.
  let expanded = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (char === "$" && value[index + 1] === "{") {
      const end = value.indexOf("}", index + 2);
      const envValue =
        end === -1 ? undefined : process.env[value.slice(index + 2, end)];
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
    const replacement = source?.(resolved, world);
    // Unknown tokens (%C, %j, %k) need OpenSSH internals; keep the raw path rather than guess.
    if (replacement === undefined) {
      return value;
    }
    expanded += replacement;
    index += 1;
  }
  return expanded;
}
