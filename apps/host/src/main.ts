/*
 * The host's CLI entry: parses flags and execs the standalone Blood host (`yuki-server host`).
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { DEFAULT_PORT, VERSION } from "./host-defaults";
import { execBloodHost, resolveHostBackend } from "./blood-host-launcher";

interface Flags {
  port?: number | undefined;
  hostname?: string | undefined;
  dataDir?: string | undefined;
  worktreesDir?: string | undefined;
  webDir?: string | undefined;
  tokenFile?: string | undefined;
  checkout?: string | undefined;
  relayUrl?: string | undefined;
  relayJoinSecret?: string | undefined;
  allowOrigins: string[];
  devbox: boolean;
  /** `pnpm dev`: the host is started again on every change. */
  dev: boolean;
  help: boolean;
  version: boolean;
}

const HELP = `Yuki host ${VERSION}: agents on runtimes (Claude Code, Codex, ...), in conversations.
Runs the standalone Blood host (yuki-server host) directly. Supports updates via its supervisor ("pnpm start").

  --port <n>            the port to listen on (default ${DEFAULT_PORT}; 0 takes any free one)
  --host <addr>         the interface to listen on (default 127.0.0.1; beyond loopback the token gate is on)
  --data-dir <dir>      where everything is kept (default ~/.yuki)
  --worktrees-dir <dir> where the task worktrees and their dependency clones go (default <data-dir>/worktrees)
  --web-dir <dir>       a built web client to serve at / (default: apps/client/dist/<name> in this checkout)
  --checkout <dir>      the working tree to check for updates (default: the one this host runs from)
  --allow-origin <url>  another origin that may open the socket (repeatable; the dev page's)
  --token-file <file>   the access token's file (default <data-dir>/access-token)
  --relay <url>         outbound Yuki Relay WebSocket URL (same-Wi-Fi LAN or public VPS)
  --relay-join-secret <str> optional shared secret for the relay
  --devbox              accept encrypted SSH clients over a private Linux socket
  --dev                 under "pnpm dev": the checkout can be checked for updates, not updated
  --version
  --help`;

/** The flags, or what was wrong with them. */
function parse(argv: readonly string[]): Flags | string {
  const flags: Flags = {
    allowOrigins: [],
    devbox: false,
    dev: false,
    help: false,
    version: false,
  };
  const words: Record<string, string> = {};
  const one = new Map<string, string>([
    ["--port", "port"],
    ["--host", "hostname"],
    ["--data-dir", "dataDir"],
    ["--worktrees-dir", "worktreesDir"],
    ["--web-dir", "webDir"],
    ["--token-file", "tokenFile"],
    ["--checkout", "checkout"],
    ["--relay", "relayUrl"],
    ["--relay-join-secret", "relayJoinSecret"],
  ]);
  for (let at = 0; at < argv.length; at++) {
    const word = argv[at] ?? "";
    if (word === "--help" || word === "-h") {
      flags.help = true;
      continue;
    }
    if (word === "--version" || word === "-v") {
      flags.version = true;
      continue;
    }
    if (word === "--devbox") {
      flags.devbox = true;
      continue;
    }
    if (word === "--dev") {
      flags.dev = true;
      continue;
    }
    const equals = word.indexOf("=");
    const name = equals === -1 ? word : word.slice(0, equals);
    const value = equals === -1 ? argv[at + 1] : word.slice(equals + 1);
    if (name === "--allow-origin") {
      if (value === undefined || value === "") {
        return `${name} needs a URL`;
      }
      flags.allowOrigins.push(value);
      if (equals === -1) {
        at += 1;
      }
      continue;
    }
    const targetKey = one.get(name);
    if (targetKey === undefined) {
      return `unknown flag: ${word}`;
    }
    if (value === undefined || value === "") {
      return `${name} needs a value`;
    }
    words[targetKey] = value;
    if (equals === -1) {
      at += 1;
    }
  }
  if (words.port !== undefined && !/^\d+$/u.test(words.port)) {
    return `--port takes a number, not ${words.port}`;
  }
  return {
    port: words.port === undefined ? undefined : Number(words.port),
    hostname: words.hostname,
    dataDir: words.dataDir,
    worktreesDir: words.worktreesDir,
    webDir: words.webDir,
    tokenFile: words.tokenFile,
    checkout: words.checkout,
    relayUrl: words.relayUrl,
    relayJoinSecret: words.relayJoinSecret,
    allowOrigins: flags.allowOrigins,
    devbox: flags.devbox,
    dev: flags.dev,
    help: flags.help,
    version: flags.version,
  };
}

/**
 * Where a built web client is, in this checkout, when there is one: `pnpm build:web` has
 * `nsh package` write it under its name (`apps/client/dist/<name>/`).
 */
function builtClient(): string | undefined {
  const root = resolve(import.meta.dirname, "../../../apps/client/dist");
  if (!existsSync(root)) {
    return undefined;
  }
  const found: { name: string; dir: string }[] = [];
  for (const name of [".", ...readdirSync(root)]) {
    const dir = resolve(root, name);
    if (existsSync(resolve(dir, "index.html"))) {
      found.push({ name, dir });
    }
  }
  // A renamed app leaves the old package beside the new one. The old one is
  // first on disk, and serving it hides every page the new client added.
  return (found.find((one) => one.name === "Yuki") ?? found[0])?.dir;
}

/**
 * Default git working tree for self-updates and `/version` commit reporting
 * when `--checkout` is omitted and the host is not running from a packaged app.
 */
function defaultCheckout(): string | undefined {
  if (process.env.YUKI_PACKAGED === "1") {
    return undefined;
  }
  const root = resolve(import.meta.dirname, "../../..");
  return existsSync(join(root, ".git")) ? root : undefined;
}

function main(): number {
  const parsed = parse(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(`${parsed}\n\n${HELP}`);
    return 2;
  }
  if (parsed.help) {
    console.log(HELP);
    return 0;
  }
  if (parsed.version) {
    console.log(VERSION);
    return 0;
  }
  const backend = resolveHostBackend();
  const dataDir = parsed.dataDir ?? join(homedir(), ".yuki");
  const webDir = parsed.webDir ?? builtClient();
  const checkout = parsed.checkout ?? defaultCheckout();
  return execBloodHost(backend, {
    dataDir,
    port: parsed.port ?? DEFAULT_PORT,
    host: parsed.hostname,
    webDir,
    tokenFile: parsed.tokenFile,
    allowOrigins: parsed.allowOrigins,
    worktreesDir: parsed.worktreesDir,
    relayUrl: parsed.relayUrl,
    relayJoinSecret: parsed.relayJoinSecret,
    devbox: parsed.devbox,
    checkout,
    dev: parsed.dev,
  });
}

try {
  process.exitCode = main();
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
