/*
 * The host's entry: the flags, the startup line, and the signals. Select the backend before loading the Node Host.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { startupLines } from "./announce";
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

/**
 * How long any signal after the first is nothing, the first one's stop being given the time its
 * longest waits could take together (the tasks' and the sessions' graces): one after that ends
 * the host, for a stop that will not end.
 */
const FORCE_MS = 30_000;

/** A commit as a person names it. */
const short = (commit: string): string => commit.slice(0, 7);

const HELP = `Yuki host ${VERSION}: agents on runtimes (Claude Code, Codex, ...), in conversations.
The Node host supports updates via its supervisor ("pnpm start").
YUKI_HOST_BACKEND=blood runs the standalone Blood host (--port, --host, --data-dir, --worktrees-dir, --web-dir, --token-file, --allow-origin).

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
  const one = {
    "--port": "port",
    "--host": "hostname",
    "--data-dir": "dataDir",
    "--worktrees-dir": "worktreesDir",
    "--web-dir": "webDir",
    "--token-file": "tokenFile",
    "--checkout": "checkout",
    "--relay": "relayUrl",
    "--relay-join-secret": "relayJoinSecret",
  } as const;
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
    const name = equals < 0 ? word : word.slice(0, equals);
    const value = equals < 0 ? argv[at + 1] : word.slice(equals + 1);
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
    if (!(name in one)) {
      return `unknown flag: ${word}`;
    }
    if (value === undefined || value === "") {
      return `${name} needs a value`;
    }
    words[one[name as keyof typeof one]] = value;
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
  const root = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../apps/client/dist",
  );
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

async function main(): Promise<number> {
  const parsed = parse(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(`${parsed}\n\n${HELP}`);
    return 2;
  }
  if (parsed.help) {
    console.log(HELP);
    return 0;
  }
  const backend = resolveHostBackend();
  if (parsed.version) {
    // The supervisor uses --version to verify that the upgraded Node Host loads.
    if (backend.backend === "node") {
      await import("./host");
    }
    console.log(VERSION);
    return 0;
  }
  const dataDir = parsed.dataDir ?? join(homedir(), ".yuki");
  const webDir = parsed.webDir ?? builtClient();
  if (backend.backend === "blood") {
    if (
      parsed.devbox ||
      parsed.relayUrl !== undefined ||
      parsed.relayJoinSecret !== undefined ||
      parsed.checkout !== undefined
    ) {
      throw new Error(
        "Blood Host does not yet support --devbox, --relay, --relay-join-secret or --checkout. Use the Node Host for those options.",
      );
    }
    return execBloodHost(backend, {
      dataDir,
      port: parsed.port ?? DEFAULT_PORT,
      host: parsed.hostname,
      webDir,
      tokenFile: parsed.tokenFile,
      allowOrigins: parsed.allowOrigins,
      worktreesDir: parsed.worktreesDir,
    });
  }
  const { startHost } = await import("./host");
  const host = await startHost({
    devbox: parsed.devbox,
    dataDir,
    ...(parsed.worktreesDir === undefined
      ? {}
      : { worktreesDir: parsed.worktreesDir }),
    ...(parsed.hostname === undefined ? {} : { hostname: parsed.hostname }),
    ...(parsed.port === undefined ? {} : { port: parsed.port }),
    ...(webDir === undefined ? {} : { webDir }),
    ...(parsed.tokenFile === undefined ? {} : { tokenFile: parsed.tokenFile }),
    ...(parsed.relayUrl === undefined && parsed.relayJoinSecret === undefined
      ? {}
      : {
          relay: {
            url: parsed.relayUrl,
            joinSecret: parsed.relayJoinSecret,
          },
        }),
    allowOrigins: parsed.allowOrigins,
    upgrade: {
      dev: parsed.dev,
      ...(parsed.checkout === undefined ? {} : { root: parsed.checkout }),
      // The web client given is the person's own: an update does not build over it.
      ...(parsed.webDir === undefined ? {} : { webDir: parsed.webDir }),
    },
  });
  // What the checkout was when this started: the disk may move under the process (an update).
  const commit = await host.upgrade.commit();
  const everywhere = parsed.hostname === "0.0.0.0" || parsed.hostname === "::";

  let stopping: Promise<void> | undefined;
  let askedAt = 0;
  const stop = (): void => {
    // A signal while stopping changes nothing: the first one is finishing. One comes all the
    // same, from a Ctrl-C pressed twice and from `tsx`, which `start` runs the host under: its
    // wrapper sends the signal again when the host was busy and did not say so in 30 ms. Heard
    // with no listener left (as `once` leaves it), it would end the host in the middle of its
    // stop; so the listeners stay. One after FORCE_MS ends the host at once: its ssh was taken
    // first (`host.ts`), so nothing is left to outlive it.
    if (stopping !== undefined) {
      if (Date.now() - askedAt >= FORCE_MS) {
        process.exit(1);
      }
      return;
    }
    askedAt = Date.now();
    stopping = host.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  // A hang-up is the terminal the host ran in going: a stop the same, since the ssh the host
  // started would else outlive it (their sessions are their own, `ssh/run.ts`). Heard from
  // before the host says it is up: a Ctrl-C at the line that says so would else end it as any
  // process, with its ssh still there.
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);
  if (parsed.devbox) {
    // Journald must never receive a browser token or a pairing link.
    console.log(`Yuki Devbox ${VERSION} ready (${host.dataDir})`);
    return 0;
  }
  for (const line of startupLines({
    version: VERSION,
    ...(commit === null ? {} : { commit: short(commit) }),
    url: host.url,
    port: host.port,
    dataDir: host.dataDir,
    everywhere,
    webClient: webDir !== undefined,
    ...(host.token === undefined ? {} : { token: host.token }),
    ...(host.tokenFile === undefined ? {} : { tokenFile: host.tokenFile }),
  })) {
    console.log(line);
  }

  return 0;
}

void main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
