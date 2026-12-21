import { platform } from "nsh";
import { desktopHostLauncherPath } from "@yuki/client-contracts/host-launcher";

/** The packaged host launcher as a path the OS can execute. */
export function packagedHostBootstrap(): string | undefined {
  return desktopHostLauncherPath(platform.os, import.meta.url);
}
