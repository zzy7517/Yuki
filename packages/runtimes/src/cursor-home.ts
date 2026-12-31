/** A Cursor turn gets a private MCP overlay. Only a matching marker proves ownership. */
import { isRecord, parseJson } from "@yuki/json";
import {
  lstatSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { McpServer, SessionEnvOverlay } from "./contracts";
import { cursorEnvironment } from "./cursor-account-usage";

import { homedir, tmpdir } from "node:os";

const MARKER = ".yuki-cursor-owner";
const NAME = /^yuki-cursor-([1-9]\d*)-[A-Za-z0-9]{6}$/u;

export function createCursorHome(options: {
  readonly mcpServers?: readonly McpServer[];
  readonly env?: SessionEnvOverlay;
}): {
  home: string;
  env: NodeJS.ProcessEnv;
} {
  const base = tmpdir();
  sweepHomes(base);
  const home = mkdtempSync(join(base, `yuki-cursor-${process.pid}-`));
  try {
    writeFileSync(join(home, MARKER), basename(home), {
      flag: "wx",
      mode: 0o600,
    });
    writeMcp(home, options.mcpServers ?? []);
    const env = cursorEnvironment(options.env, process.env);
    env.HOME = home;
    env.XDG_CONFIG_HOME =
      process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
    if (process.platform === "win32") {
      env.USERPROFILE = home;
    }
    return { home, env };
  } catch (error) {
    disposeCursorHome(home);
    throw error;
  }
}

function ownsHome(home: string): boolean {
  const name = basename(home);
  if (!NAME.test(name)) {
    return false;
  }
  try {
    const dir = lstatSync(home);
    const uid = process.getuid?.();
    if (!dir.isDirectory() || (uid !== undefined && dir.uid !== uid)) {
      return false;
    }
    const marker = join(home, MARKER);
    const file = lstatSync(marker);
    return (
      file.isFile() &&
      file.uid === dir.uid &&
      file.size === name.length &&
      readFileSync(marker, "utf8") === name
    );
  } catch {
    return false;
  }
}

export function disposeCursorHome(home: string): void {
  if (ownsHome(home)) {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Unknown liveness, malformed names and unmarked legacy directories are left alone. */
function sweepHomes(base: string): void {
  let entries: string[] = [];
  try {
    entries = readdirSync(base);
  } catch {
    return;
  }
  for (const name of entries) {
    const match = NAME.exec(name);
    if (match === null || !gone(Number(match[1]))) {
      continue;
    }
    try {
      disposeCursorHome(join(base, name));
    } catch {
      // A stale session can remain busy. Its next sweep can retry independently.
    }
  }
}

function gone(pid: number): boolean {
  if (
    !Number.isSafeInteger(pid) ||
    pid > 2_147_483_647 ||
    pid === process.pid
  ) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return isRecord(error) && error.code === "ESRCH";
  }
}

/** Session MCP servers, merged over the user's own file, written only under `home`. */
function writeMcp(home: string, servers: readonly McpServer[]): void {
  const dir = join(home, ".cursor");
  mkdirSync(dir, { recursive: true });
  const real = join(homedir(), ".cursor");
  if (existsSync(real)) {
    for (const name of readdirSync(real)) {
      if (name === "mcp.json" || name === "mcp.json.bak") {
        continue;
      }
      const from = join(real, name);
      const to = join(dir, name);
      if (!existsSync(to)) {
        symlinkSync(from, to);
      }
    }
  }
  const mcpServers: Record<string, unknown> = { ...readMcpServers(real) };
  for (const server of servers) {
    mcpServers[server.name] =
      "command" in server
        ? {
            command: server.command,
            ...(server.args === undefined ? {} : { args: [...server.args] }),
            ...(server.env === undefined ? {} : { env: { ...server.env } }),
          }
        : {
            url: server.url,
            ...(server.headers === undefined
              ? {}
              : { headers: { ...server.headers } }),
          };
  }
  writeFileSync(
    join(dir, "mcp.json"),
    `${JSON.stringify({ mcpServers }, null, 2)}\n`,
    {
      mode: 0o600,
    },
  );
}

function readMcpServers(realCursor: string): Record<string, unknown> {
  try {
    const parsed = parseJson(
      readFileSync(join(realCursor, "mcp.json"), "utf8"),
    );
    return isRecord(parsed) && isRecord(parsed.mcpServers)
      ? parsed.mcpServers
      : {};
  } catch {
    return {};
  }
}
