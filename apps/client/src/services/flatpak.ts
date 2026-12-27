import process from "process";
import { platform } from "nsh";

/**
 * Returns whether the client app is running inside a Linux Flatpak sandbox.
 */
export function isFlatpakRuntime(
  os: string,
  env?: Record<string, string | undefined>,
  bundleUrl?: string,
): boolean {
  if (os !== "linux") {
    return false;
  }
  if ((env?.FLATPAK_ID?.trim() ?? "") !== "") {
    return true;
  }
  return Boolean(bundleUrl && bundleUrl.startsWith("file:///app/"));
}

/** Whether this client process is running inside the Linux Flatpak sandbox. */
export const isFlatpak: boolean = isFlatpakRuntime(
  platform.os,
  typeof process !== "undefined" ? process.env : undefined,
  import.meta.url,
);
