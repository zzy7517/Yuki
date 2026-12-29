/*
 * Filesystem, OS, environment, and glob I/O shell for reading `~/.ssh/config` and
 * binding `process.env` / `os.homedir()` for `ssh -G` parsing.
 *
 * All pure lexing, directive parsing, token expansion, and `ssh -G` parsing live in
 * `./config-lexer.ts`.
 */
import {
  existsSync,
  globSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import {
  compareCodePoints,
  expandEnvironmentVariables,
  expandIncludeTokens,
  hasGlobPattern,
  MAX_INCLUDE_FILE_BYTES,
  MAX_INCLUDE_GLOB_MATCHES,
  parseIncludeDirective,
  parseSshConfig,
  parseSshGOutputPure,
  pathApiFor,
  resolveIncludePatternPath,
  type ConfigWorld,
  type PathApi,
  type SshConfigHost,
  type SshResolvedConfig,
} from "./config-lexer";

export function configWorld(home: string): ConfigWorld {
  let username = process.env.USER ?? process.env.USERNAME ?? "";
  let uid: string | undefined;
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
