import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const platform = `${process.platform}-${process.arch}`;
const dest = join(root, "native", "dist", platform);
const [action, ...selected] = process.argv.slice(2);
const modules = ["mcp", "reposcan", "pty", "sysmon"];
if (
  platform !== "linux-x64" ||
  !["build", "test"].includes(action) ||
  selected.some((name) => !modules.includes(name))
) {
  throw new Error(
    "Expected linux-x64 and build|test [mcp reposcan pty sysmon]",
  );
}

const env = { ...process.env, BLOOD_OFFLINE: "1", BLOOD_CPU: "generic" };
function compilerVersion() {
  try {
    return execFileSync("blood", ["--version"], { env, encoding: "utf8" });
  } catch (error) {
    throw new Error(
      "Cannot run Blood 0.0.25. See native/README.md for setup.",
      {
        cause: error,
      },
    );
  }
}
const version = compilerVersion();
if (!version.startsWith("blood 0.0.25 ")) {
  throw new Error(`Expected Blood 0.0.25, found ${version}`);
}
mkdirSync(dest, { recursive: true });
for (const name of selected.length > 0 ? selected : modules) {
  const cwd = join(root, "native", name);
  const run = (...args) =>
    execFileSync("blood", args, { cwd, env, stdio: "inherit" });
  if (action === "test") {
    run("check");
    run("lint");
    run("test");
  }
  const target = join(dest, `yuki-${name}`);
  const temp = `${target}.${process.pid}`;
  run("build", "--release", "-o", temp);
  renameSync(temp, target);
}

if (action === "test") {
  const names = selected.length > 0 ? selected : modules;
  const suites = [];
  if (names.includes("mcp")) {
    suites.push(
      "apps/host/test/local-mcp-bridge.test.ts",
      "packages/mcp-bridge/test/jsonrpc-bridge.test.ts",
    );
  }
  if (names.includes("pty")) {
    suites.push(
      "apps/host/test/native-pty.test.ts",
      "apps/host/test/terminal.test.ts",
      "apps/host/test/terminal-manager.test.ts",
    );
  }
  if (names.includes("sysmon")) {
    suites.push(
      "apps/remote/test/native-sysmon.test.ts",
      "apps/remote/test/monitor.test.ts",
    );
  }
  if (names.includes("reposcan")) {
    suites.push(
      "packages/reposcan/test/native-scan.test.ts",
      "apps/host/test/nested.test.ts",
      "packages/reposcan/test/workspace-shared.test.ts",
    );
  }
  if (suites.length > 0) {
    execFileSync(join(root, "node_modules/.bin/vitest"), ["run", ...suites], {
      cwd: root,
      stdio: "inherit",
      env: { ...env, YUKI_NATIVE: "1", YUKI_TEST_NATIVE: "1" },
    });
  }
}
