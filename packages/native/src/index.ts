import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

type Helper = "mcp" | "reposcan" | "pty" | "sysmon";

/** Only source checkouts opt in. Never resolve helpers from a user's project or PATH. */
export function nativeBinary(name: Helper): string | undefined {
  if (
    process.env.YUKI_NATIVE !== "1" ||
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    process.env.YUKI_PACKAGED === "1"
  ) {
    return undefined;
  }
  const here = import.meta.dirname;
  if (!here.endsWith("/packages/native/src")) {
    return undefined;
  }
  const path = join(here, "../../../native/dist/linux-x64", `yuki-${name}`);
  try {
    if (!lstatSync(path).isFile() || realpathSync(path) !== path) {
      return undefined;
    }
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return undefined;
  }
}

/** Only for the line-oriented local socket bridge. The broker's framed shim is separate. */
export function localShimOptions(): {
  shimCommand?: string;
  shimArgs?: (endpoint: string) => string[];
} {
  const shimCommand = nativeBinary("mcp");
  return shimCommand !== undefined
    ? { shimCommand, shimArgs: (endpoint: string): string[] => [endpoint] }
    : {};
}
