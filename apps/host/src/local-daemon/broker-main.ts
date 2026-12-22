/*
 * Standalone entry for the local SessionBroker daemon.
 * Spawned detached by the Yuki host so local agent sessions (including Pi,
 * Claude, Codex, Antigravity, Cursor, etc.) outlive host crashes and restarts.
 */
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { runDaemon } from "@yuki/remote/daemon";
import { paths as remotePaths, type Paths } from "@yuki/remote/self";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const has = (name: string): boolean => process.argv.includes(name);

function numberOption(name: string): number | undefined {
  const raw = option(name);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Resolve paths for a local SessionBroker rooted at `root`, using named pipes on Windows. */
export function localBrokerPaths(root: string): Paths {
  const resolved = resolve(root);
  const base = remotePaths(resolved);
  if (process.platform !== "win32") return base;
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 16);
  return {
    ...base,
    socket: `\\\\.\\pipe\\yuki-local-agent-1-${hash}`,
  };
}

const shimPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "local-mcp-shim.mjs",
);

async function main(): Promise<void> {
  const root = option("--root");
  if (!root) {
    process.stderr.write("yuki local-broker: requires --root <dir>\n");
    process.exit(2);
  }
  const at = localBrokerPaths(root);
  const idleMs = numberOption("--idle-ms");
  const unattendedMs = numberOption("--unattended-ms");
  const retainBytes = numberOption("--retain-bytes");
  const journalBytes = numberOption("--journal-bytes");
  const mcpHoldMs = numberOption("--mcp-hold-ms");
  const withRuntimes = option("--with-runtimes");
  const end = await runDaemon({
    paths: at,
    build: "host",
    loginShell: has("--login-shell"),
    ...(idleMs === undefined ? {} : { idleMs }),
    ...(unattendedMs === undefined ? {} : { unattendedMs }),
    ...(retainBytes === undefined ? {} : { retainBytes }),
    ...(journalBytes === undefined ? {} : { journalBytes }),
    ...(mcpHoldMs === undefined ? {} : { mcpHoldMs }),
    ...(withRuntimes === undefined ? {} : { withRuntimes }),
    mcpShim: {
      command: process.execPath,
      args: (bridgeId, daemonPaths) => [
        shimPath,
        "--bridge",
        bridgeId,
        "--socket",
        daemonPaths.socket,
      ],
    },
  });
  process.exit(end.code);
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  void main().catch((error: unknown) => {
    process.stderr.write(
      `yuki local-broker: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exit(1);
  });
}
