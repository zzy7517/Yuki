import { platform } from "nsh";
import {
  desktopBrowserAgentCommand,
  desktopHostLauncherPath,
  devBrowserAgentCommand,
  type DesktopHostCommand,
} from "@yuki/client-contracts/host-launcher";

/** The packaged host launcher as a path the OS can execute. */
export function packagedHostBootstrap(): string | undefined {
  return desktopHostLauncherPath(platform.os, import.meta.url);
}

/**
 * Command to launch the local desktop browser-host companion (`@yuki/browser-engine`).
 * Uses `YUKI_BROWSER_AGENT_PATH` in dev when provided, otherwise the packaged launcher's
 * `--browser-agent` subcommand.
 */
export function packagedBrowserAgentCommand(): DesktopHostCommand | undefined {
  // eslint-disable-next-line node/prefer-global/process
  const devScript = globalThis.process?.env?.YUKI_BROWSER_AGENT_PATH?.trim();
  if (devScript) {
    return devBrowserAgentCommand(platform.os, devScript);
  }
  const launcher = packagedHostBootstrap();
  return launcher
    ? desktopBrowserAgentCommand(platform.os, launcher)
    : undefined;
}
