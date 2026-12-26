import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));

/** Host startup registers MCP and skills on the same wire from the shared machine library. */
export function hostRegistrationSources() {
  const files = globSync(
    ["apps/host/src/**/*.ts", "packages/machine-library/src/**/*.ts"],
    { cwd: root },
  );
  return files.map((file) => ({
    file: file.replaceAll("\\", "/"),
    text: readFileSync(join(root, file), "utf8"),
  }));
}
