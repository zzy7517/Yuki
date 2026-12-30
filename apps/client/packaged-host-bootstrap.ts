import { appInfo, platform } from "nsh";
import {
  desktopBrowserAgentCommand,
  desktopHostLauncherPath,
  devBrowserAgentCommand,
  fileURLToPath,
  type DesktopHostCommand,
} from "@yuki/client-contracts/host-launcher";

const WORKSPACE_BROWSER_AGENT_PATH =
  "../../packages/browser-engine/bin/browser-agent.mjs";

function readEnvString(name: string): string | undefined {
  const proc: unknown = Reflect.get(globalThis, "process");
  if (typeof proc !== "object" || proc === null) {
    return undefined;
  }
  const env: unknown = Reflect.get(proc, "env");
  if (typeof env !== "object" || env === null) {
    return undefined;
  }
  const raw: unknown = Reflect.get(env, name);
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function workspaceBrowserAgentPath(): string | undefined {
  if (
    platform.os !== "linux" &&
    platform.os !== "macos" &&
    platform.os !== "windows"
  ) {
    return undefined;
  }
  try {
    return fileURLToPath(
      new URL(WORKSPACE_BROWSER_AGENT_PATH, import.meta.url),
      platform.os,
    );
  } catch {
    return undefined;
  }
}

/** The packaged host launcher as a path the OS can execute. */
export function packagedHostBootstrap(): string | undefined {
  return desktopHostLauncherPath(platform.os, import.meta.url);
}

/**
 * Command to launch the local desktop browser-host companion (`@yuki/browser-engine`).
 * In development builds, prefers `YUKI_BROWSER_AGENT_PATH` and falls back to the workspace
 * `@yuki/browser-engine` CLI (`packages/browser-engine/bin/browser-agent.mjs`); in packaged
 * builds, invokes the launcher's `--browser-agent` subcommand.
 */
export function packagedBrowserAgentCommand(): DesktopHostCommand | undefined {
  if (appInfo().development) {
    const resolved =
      readEnvString("YUKI_BROWSER_AGENT_PATH") ?? workspaceBrowserAgentPath();
    if (resolved !== undefined && resolved !== "") {
      return devBrowserAgentCommand(platform.os, resolved);
    }
  }
  const launcher = packagedHostBootstrap();
  return launcher !== undefined && launcher !== ""
    ? desktopBrowserAgentCommand(platform.os, launcher)
    : undefined;
}
