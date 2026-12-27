/*
 * What the remote program is and where it keeps its things. Everything is under the Unix user's
 * own home (`~/.yuki-remote`), so two users of one machine never share a socket, a version
 * or a worktree, and nothing is installed for the machine as a whole (orca's rule too).
 *
 * One daemon serves one user for one major version of the protocol: its socket and its pid file
 * are named by that version, so a daemon of another build of the same protocol is the same
 * daemon's to replace, not a second one beside it (the host does the replacing, `hosts.ts`
 * `deploy.ts`).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_PID_NAME,
  AGENT_SOCKET_NAME,
  PROTOCOL,
  REMOTE_ROOT_NAME,
} from "@yuki/remote-protocol";

/** Filled in by the build (`scripts/remote.mjs`, esbuild's `define`); read through, so the sources run alone too. */
declare const __OAR_VERSION__: string | undefined;
declare const __REMOTE_VERSION__: string | undefined;

export const NAME = "yuki-remote";

export interface Paths {
  readonly root: string;
  /** The program's builds, by content hash: `<hash>.cjs`, and the relay's `<hash>.relay.cjs`. */
  readonly versions: string;
  /** Where the Node sent from the host is unpacked: `node-<sha256 of its executable>/`. */
  readonly runtimes: string;
  readonly run: string;
  readonly logs: string;
  /** Segmented disk WAL journals per session (`journal/<sessionId>/`). */
  readonly journal: string;
  /** A task's worktrees: `worktrees/task-<N>`, as the host's data directory has them. */
  readonly worktrees: string;
  /** Yuki-managed huacnlee/cargo binaries (`tools/cargo-fork`), isolated from ~/.cargo/bin. */
  readonly rustCargoFork: string;
  /** Per-account isolated runtime config directories (`agent-profiles/<runtime>/<profileId>/`). */
  readonly agentProfiles: string;
  readonly socket: string;
  readonly pidFile: string;
}

export function paths(overrideRoot?: string): Paths {
  const root = overrideRoot ?? join(homedir(), REMOTE_ROOT_NAME);
  return {
    root,
    versions: join(root, "versions"),
    runtimes: join(root, "runtimes"),
    run: join(root, "run"),
    logs: join(root, "logs"),
    journal: join(root, "journal"),
    worktrees: join(root, "worktrees"),
    rustCargoFork: join(root, "tools", "cargo-fork"),
    agentProfiles: join(root, "agent-profiles"),
    socket: join(root, "run", AGENT_SOCKET_NAME),
    pidFile: join(root, "run", AGENT_PID_NAME),
  };
}

/** The value a build filled in, or what a run of the sources says. */
function built(name: string, value: unknown): string {
  return typeof value === "string" ? value : `(not built in: ${name})`;
}

let sha: string | undefined;

/** sha256 of this file: the content hash the host names a build by, and checks `hello` against. */
function selfSha256(): string {
  if (sha === undefined) {
    sha = createHash("sha256").update(readFileSync(selfPath())).digest("hex");
  }
  return sha;
}

/** This file, as the node running it sees it. */
export function selfPath(): string {
  return fileURLToPath(import.meta.url);
}

export function oarVersion(): string {
  return built(
    "oar",
    typeof __OAR_VERSION__ === "undefined" ? undefined : __OAR_VERSION__,
  );
}

export function version(): string {
  return built(
    "version",
    typeof __REMOTE_VERSION__ === "undefined" ? undefined : __REMOTE_VERSION__,
  );
}

/** True when running from the bundled single-file `yuki-remote.cjs` executable (`scripts/remote.mjs`). */
export function isBundledBuild(): boolean {
  return typeof __REMOTE_VERSION__ === "string";
}

/** What the program says of itself and of the machine (`--version`, `hello`). */
export function identity() {
  return {
    name: NAME,
    version: version(),
    protocol: PROTOCOL,
    oar: oarVersion(),
    node: process.version,
    execPath: process.execPath,
    bundle: selfPath(),
    sha256: selfSha256(),
    platform: process.platform,
    arch: process.arch,
    libc: libc(),
    pid: process.pid,
  };
}

/** The C library a Linux runs on: Node's own needs one, and the one the host sends is built for glibc. */
export function libc(): "glibc" | "musl" | "darwin" | "unknown" | null {
  if (process.platform === "darwin") {
    return "darwin";
  }
  if (process.platform !== "linux") {
    return null;
  }
  const report = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: string } }
    | string
    | undefined;
  if (
    typeof report === "object" &&
    report !== null &&
    report.header?.glibcVersionRuntime !== undefined &&
    report.header?.glibcVersionRuntime !== ""
  ) {
    return "glibc";
  }
  for (const loader of [
    "/lib/ld-musl-x86_64.so.1",
    "/lib/ld-musl-aarch64.so.1",
  ]) {
    if (existsSync(loader)) return "musl";
  }
  return "unknown";
}

interface OwnProcess {
  pid: number;
  ppid: number | null;
  pgrp: number | null;
  session: number | null;
}

/** This process and its parents as the kernel counts them (Linux's `/proc`; nulls elsewhere). */
export function ownProcess(): OwnProcess {
  const stat = /^(\d+) \(.+\) \S (\d+) (\d+) (\d+)/u.exec(
    safeRead("/proc/self/stat"),
  );
  return {
    pid: process.pid,
    ppid: stat === null ? null : Number(stat[2]),
    pgrp: stat === null ? null : Number(stat[3]),
    session: stat === null ? null : Number(stat[4]),
  };
}

export function safeRead(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** A line with a time, for a log file: `[scope] message {json}`. */
export function logLine(
  scope: string,
  message: string,
  extra?: Record<string, unknown>,
): string {
  const at = new Date().toISOString();
  const tail = extra === undefined ? "" : ` ${JSON.stringify(extra)}`;
  return `${at} [${scope}]${tail === "" ? "" : " "}${message}${tail}\n`;
}
