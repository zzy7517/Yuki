import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve as absolutePath } from "node:path";
import { isRecord, parseJson } from "@yuki/json";
import { DeployFailure } from "./deploy-failure";

/** The built remote program, as the host sends it. */
export interface RemoteBundle {
  readonly program: string;
  readonly relay: string;
  /** The program's content hash: the build's name. */
  readonly sha256: string;
  /** The relay's own: it is another file, checked by its own hash. */
  readonly relaySha256: string;
}

/**
 * Resolve the root directory containing `apps/remote/dist` from the `@yuki/host` package root
 * (`apps/host` in a source checkout, or `Contents/Resources/host/runtime` in a packaged app).
 * Prefers the packaged sibling layout (`../apps/remote/dist`) when present, and falls back to
 * the monorepo checkout root (`../..`).
 */
export function remoteBundleRootOf(hostDir: string): string {
  const packaged = absolutePath(hostDir, "..");
  if (
    existsSync(
      join(packaged, "apps", "remote", "dist", "yuki-remote.meta.json"),
    )
  ) {
    return packaged;
  }
  return absolutePath(hostDir, "..", "..");
}

function readBundle(root: string, checkout: boolean): RemoteBundle | null {
  try {
    const manifest = join(
      root,
      "apps",
      "remote",
      "dist",
      "yuki-remote.meta.json",
    );
    const parsed = parseJson(readFileSync(manifest, "utf8"));
    if (
      !isRecord(parsed) ||
      !isRecord(parsed.relay) ||
      (checkout && stale(root, parsed.inputs)) ||
      typeof parsed.file !== "string" ||
      parsed.file.length === 0 ||
      typeof parsed.sha256 !== "string" ||
      parsed.sha256.length === 0 ||
      typeof parsed.relay.file !== "string" ||
      parsed.relay.file.length === 0 ||
      typeof parsed.relay.sha256 !== "string" ||
      parsed.relay.sha256.length === 0
    ) {
      return null;
    }
    const program = join(root, parsed.file);
    const relay = join(root, parsed.relay.file);
    if (!statSync(program).isFile() || !statSync(relay).isFile()) {
      return null;
    }
    return {
      program,
      relay,
      sha256: parsed.sha256,
      relaySha256: parsed.relay.sha256,
    };
  } catch {
    return null;
  }
}

async function rebuild(root: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(
      process.execPath,
      [join(root, "scripts", "remote.mjs"), "build"],
      { cwd: root, maxBuffer: 16 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error === null) {
          resolve();
          return;
        }
        const lastLine = stderr.trim().split("\n").at(-1)?.slice(0, 300);
        reject(
          new DeployFailure(
            "Yuki's remote program is not built on this computer and could not be built.",
            "Look at what is kept of the attempt in Settings › Logs, then connect again.",
            `the build ended with ${error.message}; its last words: ${lastLine ?? "nothing"}`,
          ),
        );
      },
    );
  });
}

async function loadBundle(
  root: string,
  checkout: boolean,
): Promise<RemoteBundle> {
  let bundle = readBundle(root, checkout);
  if (bundle === null && checkout) {
    await rebuild(root);
    bundle = readBundle(root, checkout);
  }
  if (bundle === null) {
    throw new DeployFailure(
      "Yuki's remote program could not be built on this computer.",
      "Look at what is kept of the attempt in Settings › Logs, then connect again.",
    );
  }
  return bundle;
}

/**
 * Installed hosts read the embedded bundle. A checkout compares both entry graphs and
 * injected files with the build manifest before deciding whether to reuse it.
 */
export function bundleOf(root: string): () => Promise<RemoteBundle> {
  const checkout = existsSync(join(root, "scripts", "remote.mjs"));
  let building: Promise<RemoteBundle> | undefined = undefined;
  return async (): Promise<RemoteBundle> => {
    building ??= loadBundle(root, checkout);
    const current = building;
    try {
      return await current;
    } finally {
      // Concurrent connections share a build. Later calls must re-check the manifest.
      if (building === current) {
        building = undefined;
      }
    }
  };
}

/** Missing metadata from an older build, unreadable paths and deleted files also require a rebuild. */
function stale(root: string, inputs: unknown): boolean {
  if (!isRecord(inputs)) {
    return true;
  }
  const entries = Object.entries(inputs);
  return (
    entries.length === 0 ||
    entries.some(([name, digest]) => {
      if (!name || name.includes("\\") || name.split("/").includes("..")) {
        return true;
      }
      return (
        createHash("sha256")
          .update(readFileSync(join(root, name)))
          .digest("hex") !== digest
      );
    })
  );
}
