/*
 * Standalone entry for the local SessionBroker daemon.
 * Spawned detached by the Yuki host so local agent sessions (including Pi,
 * Claude, Codex, Antigravity, Cursor, etc.) outlive host crashes and restarts.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { nativeBinary } from "@yuki/native";
import { runDaemon } from "@yuki/remote/daemon";
import { paths as remotePaths, type Paths } from "@yuki/remote/self";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const has = (name: string): boolean => process.argv.includes(name);

function numberOption(name: string): number | undefined {
  const raw = option(name);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Resolve paths for a local SessionBroker rooted at `root`, using named pipes on Windows. */
export function localBrokerPaths(root: string): Paths {
  const resolved = resolve(root);
  const base = remotePaths(resolved);
  if (process.platform !== "win32") {
    return base;
  }
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 16);
  return {
    ...base,
    socket: `\\\\.\\pipe\\yuki-local-agent-1-${hash}`,
  };
}

const hereDir = dirname(fileURLToPath(import.meta.url));
const shimPath = join(hereDir, "local-mcp-shim.mjs");

/**
 * Deterministic short build fingerprint for the current local SessionBroker code and runtime
 * offering. Remains identical across normal restarts and app relocations of the same build,
 * and changes automatically whenever broker, daemon, or runtime offering code/versions change
 * in either a monorepo checkout or a `pnpm deploy` packaged desktop bundle.
 */
export function defaultBrokerFingerprint(baseDir = hereDir): string {
  const override = process.env.YUKI_BROKER_FINGERPRINT?.trim();
  if (override !== undefined && override !== "") {
    return override.replaceAll(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 32);
  }
  const hash = createHash("sha256");
  const hostRoot = resolve(baseDir, "..", "..");
  const repoRoot = resolve(hostRoot, "..", "..");
  // Traverse production workspace dependencies from the broker entry. Hash portable names,
  // never the symlink destinations or the installation directory. Read each package once.
  const seen = new Set<string>();
  const include = (name: string, path: string): Buffer<ArrayBuffer> => {
    const bytes = readFileSync(path);
    hash.update(name).update("\0").update(bytes).update("\0");
    return bytes;
  };
  const sources = (name: string, dir: string): void => {
    for (const file of readdirSync(dir, {
      recursive: true,
      encoding: "utf8",
    }).sort()) {
      if (file.endsWith(".d.ts") || !/\.(?:[mc]?[jt]s|json|sql)$/u.test(file)) {
        continue;
      }
      include(`${name}/${file.replaceAll("\\", "/")}`, join(dir, file));
    }
  };
  function dependency(name: string, parent: string): void {
    const folder = name.slice("@yuki/".length);
    const dir = [
      join(parent, "node_modules", name),
      join(hostRoot, "node_modules", name),
      ...(name.startsWith("@yuki/")
        ? [join(repoRoot, "apps", folder), join(repoRoot, "packages", folder)]
        : []),
    ].find((dir) => existsSync(join(dir, "package.json")));
    if (dir === undefined || dir === "") {
      return;
    }
    const pkg = realpathSync(dir);
    if (seen.has(pkg)) {
      return;
    }
    seen.add(pkg);
    const manifest = JSON.parse(
      include(`${name}/package.json`, join(pkg, "package.json")).toString(
        "utf8",
      ),
    );
    // pnpm may install different adapter code under the same published OAR version.
    // Hash executable files in the installed distribution, including local patches.
    if (name === "@botiverse/oar") {
      if (existsSync(join(pkg, "dist"))) {
        sources(`${name}/dist`, join(pkg, "dist"));
      }
      return;
    }
    if (existsSync(join(pkg, "src"))) {
      sources(`${name}/src`, join(pkg, "src"));
    }
    for (const dep of Object.keys(manifest.dependencies ?? {}).sort()) {
      if (dep.startsWith("@yuki/") || dep === "@botiverse/oar") {
        dependency(dep, pkg);
      }
    }
  }
  include("host/package.json", join(hostRoot, "package.json"));
  sources("local-daemon", baseDir);
  dependency("@yuki/remote", hostRoot);
  dependency("@yuki/runtimes", hostRoot);
  hash.update(`pi:${process.env.YUKI_PI_IN_PROCESS ?? "subprocess"}`);
  for (const name of ["mcp", "sysmon", "reposcan"] as const) {
    const binary = nativeBinary(name);
    if (binary !== undefined) {
      include(`native/${name}`, binary);
    }
  }
  return hash.digest("hex").slice(0, 12);
}

async function main(): Promise<void> {
  const root = option("--root");
  if (root === undefined || root === "") {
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
  const fingerprint = option("--fingerprint");
  const end = await runDaemon({
    paths: at,
    build: "host",
    loginShell: has("--login-shell"),
    ...(fingerprint === undefined ? {} : { fingerprint }),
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
