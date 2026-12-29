import { statSync } from "node:fs";
import { resolve } from "node:path";

export function defaultBloodServerBin(
  platform: NodeJS.Platform = process.platform,
): string {
  return resolve(
    import.meta.dirname,
    "../../../native/server/dist",
    platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
}

function pathOption(raw?: string): string | undefined {
  const path = raw?.trim();
  return path === "" ? undefined : path;
}

/** An explicit path is authoritative. Never silently launch a different binary. */
export function resolveBloodServerBinary(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const bin =
    pathOption(explicit) ??
    pathOption(env.YUKI_BLOOD_SERVER_BIN) ??
    defaultBloodServerBin(platform);
  try {
    return statSync(bin).isFile() ? resolve(bin) : null;
  } catch {
    return null;
  }
}

export function resolveBloodServiceBinary(explicit?: string): string | null {
  return resolveBloodServerBinary(
    pathOption(explicit) ?? process.env.YUKI_TEST_SERVER_BIN,
  );
}
