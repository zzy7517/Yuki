import { statSync } from "node:fs";
import { resolve } from "node:path";

function bloodServerFileName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "yuki-server.exe" : "yuki-server";
}

export function defaultBloodServerBin(
  platform: NodeJS.Platform = process.platform,
): string {
  return resolve(
    import.meta.dirname,
    "../../../native/server/dist",
    bloodServerFileName(platform),
  );
}

/**
 * Default search order when neither an explicit argument nor
 * `YUKI_BLOOD_SERVER_BIN` is set:
 * 1. Packaged sibling `Contents/Resources/host/bin/yuki-server` (from `host/runtime/src/`).
 * 2. Packaged alternate `../bin/yuki-server` (from flattened `host/runtime/`).
 * 3. Dev checkout `native/server/dist/yuki-server`.
 */
export function defaultBloodServerCandidates(
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const name = bloodServerFileName(platform);
  return [
    resolve(import.meta.dirname, "../../bin", name),
    resolve(import.meta.dirname, "../bin", name),
    defaultBloodServerBin(platform),
  ];
}

function pathOption(raw?: string): string | undefined {
  const path = raw?.trim();
  return path === "" ? undefined : path;
}

function regularFileOrNull(candidate: string): string | null {
  try {
    return statSync(candidate).isFile() ? resolve(candidate) : null;
  } catch {
    return null;
  }
}

/** An explicit path is authoritative. Never silently launch a different binary. */
export function resolveBloodServerBinary(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const authoritative =
    pathOption(explicit) ?? pathOption(env.YUKI_BLOOD_SERVER_BIN);
  if (authoritative !== undefined) {
    return regularFileOrNull(authoritative);
  }
  for (const candidate of defaultBloodServerCandidates(platform)) {
    const resolved = regularFileOrNull(candidate);
    if (resolved !== null) {
      return resolved;
    }
  }
  return null;
}

export function resolveBloodServiceBinary(explicit?: string): string | null {
  return resolveBloodServerBinary(
    pathOption(explicit) ?? process.env.YUKI_TEST_SERVER_BIN,
  );
}
