/*
 * The remote program's entry: what `node yuki-remote.cjs <command>` does.
 *
 *   --version                     what this is and what it runs on (JSON; `sha256` is this file's own)
 *   connect                       the relay: stdio and the daemon's socket, copied both ways
 *   daemon [options]              the daemon that owns the sessions (started detached by the host)
 *   mcp --bridge <id>             the stdio MCP server a coding CLI starts (`mcp-shim.ts`)
 *   inventory [--json]            what oar finds installed here (no CLI is run but `--version`)
 *   env [--json]                  the login shell's environment, as the daemon captures it
 *   selftest                      start a node child and echo stdio through it
 *   licenses                      the notices of everything bundled in this file
 *
 * oar is loaded by the commands that need it and by none of the others: `connect` and `mcp`
 * run for every connection and every session, and are to start quickly and take little room.
 * With the file bundled as CommonJS (`scripts/remote.mjs`), a dynamic import stays where it is
 * written, and nothing of oar is evaluated until the daemon asks for it.
 */
import { spawn } from "node:child_process";
import { identity, libc, oarVersion, paths, version } from "./self";

/** Filled in by the build (`scripts/remote.mjs`): the notices of every package bundled. */
declare const __LICENSES__: string | undefined;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const has = (name: string): boolean => process.argv.includes(name);

function number(name: string, fallback: number): number {
  const value = option(name);
  return value === undefined ? fallback : Number(value);
}

async function selftest(): Promise<void> {
  // A `node -e` child with its stdio forwarded: the least a coding CLI needs of this machine.
  const child = spawn(
    process.execPath,
    ["-e", "process.stdin.pipe(process.stdout)"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const echoed = new Promise<string>((resolve) => {
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("close", () => {
      resolve(out);
    });
  });
  child.stdin.end("yuki-remote selftest\n");
  const answer = await echoed;
  process.stdout.write(
    `${JSON.stringify({
      ...identity(),
      selftest: answer.trim() === "yuki-remote selftest" ? "ok" : answer,
    })}\n`,
  );
}

async function inventory(): Promise<void> {
  // Everything this build could run, and the ones oar lists but it cannot (the offer withholds
  // them): a report of what a machine has should not hide pi from whoever reads it.
  const { offered } = await import("@yuki/runtimes");
  const offer = offered({ build: "remote" });
  const lines: Record<string, unknown>[] = [];
  for (const runtime of offer.registry.list()) {
    const at = Date.now();
    let found: unknown;
    try {
      found = await runtime.installation?.();
    } catch (error) {
      found = { threw: error instanceof Error ? error.message : String(error) };
    }
    lines.push({
      id: runtime.id,
      brand: runtime.brand.name,
      execution: runtime.execution,
      installation: found,
      ms: Date.now() - at,
    });
  }
  const withheld = [...offer.withheld].map(([id, one]) => ({
    id,
    why: one.why,
    say: one.say,
  }));
  process.stdout.write(
    `${JSON.stringify({ node: process.version, execPath: process.execPath, libc: libc(), oar: oarVersion(), runtimes: lines, withheld }, null, 1)}\n`,
  );
}

async function environment(): Promise<void> {
  const { loginShellEnvironment, profileShell } = await import("./login-env");
  const capture = await loginShellEnvironment({
    timeoutMs: number("--timeout-ms", 5000),
    ...(option("--shell") === undefined
      ? {}
      : { shell: option("--shell") ?? profileShell() }),
  });
  // Values are the user's own (tokens, proxies): only names and PATH leave, unless asked.
  const { env, overlay, ...rest } = capture;
  process.stdout.write(
    `${JSON.stringify(
      {
        by: "yuki-remote",
        ...rest,
        ...(has("--values")
          ? { env, overlay }
          : {
              overlayNames: Object.keys(overlay),
              pathFirst: (overlay.PATH ?? "").split(":").slice(0, 4),
              names: Object.keys(env).sort(),
            }),
      },
      null,
      1,
    )}\n`,
  );
}

async function daemon(): Promise<void> {
  const loginShell = !has("--no-login-shell");
  const loginTimeoutMs = number("--login-timeout-ms", 5000);
  let login: import("./login-env").LoginShellCapture | undefined;
  if (loginShell) {
    const { loginShellEnvironment } = await import("./login-env");
    login = await loginShellEnvironment({ timeoutMs: loginTimeoutMs });
    // Standalone daemon CLI initializes process.env once at the entrypoint so in-process OAR
    // runtime adapters observe the user's login PATH and auth variables without makeServices
    // side-effecting callers in-process.
    for (const [name, value] of Object.entries(login.overlay)) {
      process.env[name] = value;
    }
  }
  const { runDaemon } = await import("./daemon/daemon");
  const at = paths(option("--root"));
  const end = await runDaemon({
    paths: at,
    idleMs: number("--idle-ms", 15 * 60_000),
    unattendedMs: number("--unattended-ms", 10 * 60_000),
    ...(has("--retain-bytes")
      ? { retainBytes: number("--retain-bytes", 0) }
      : {}),
    ...(has("--journal-bytes")
      ? { journalBytes: number("--journal-bytes", 0) }
      : {}),
    ...(has("--mcp-hold-ms") ? { mcpHoldMs: number("--mcp-hold-ms", 0) } : {}),
    ...(has("--ack-window") ? { ackWindow: number("--ack-window", 0) } : {}),
    ...(has("--browser-idle-ms")
      ? { browserIdleMs: number("--browser-idle-ms", 10 * 60_000) }
      : {}),
    ...(has("--browser-unattended-ms")
      ? {
          browserUnattendedMs: number("--browser-unattended-ms", 10 * 60_000),
        }
      : {}),
    loginShell,
    loginTimeoutMs,
    ...(login === undefined ? {} : { login }),
    ...(option("--log-file") === undefined
      ? {}
      : { logFile: option("--log-file") ?? "" }),
    ...(option("--with-runtimes") === undefined
      ? {}
      : { withRuntimes: option("--with-runtimes") ?? "" }),
  });
  // The daemon ends by leaving: what it holds is let go of here, not waited for.
  process.exit(end.code);
}

async function main(): Promise<void> {
  const [command] = process.argv.slice(2);
  switch (command) {
    case "--version":
    case "version":
      process.stdout.write(`${JSON.stringify(identity())}\n`);
      return;
    case "licenses": {
      process.stdout.write(
        typeof __LICENSES__ === "string"
          ? __LICENSES__
          : `(the notices are gathered into the file by the build: scripts/remote.mjs)\n${NAME_LINE}\n`,
      );
      return;
    }
    case "selftest":
      await selftest();
      return;
    case "inventory":
      await inventory();
      return;
    case "env":
      await environment();
      return;
    case "daemon":
      await daemon();
      return;
    case "connect": {
      const { runRelay } = await import("./relay");
      const end = await runRelay({
        paths: paths(option("--root")),
        ...(option("--timeout-ms") === undefined
          ? {}
          : { timeoutMs: Number(option("--timeout-ms")) }),
      });
      if (end.code !== 0 && !end.why.startsWith("refused")) {
        process.stderr.write(`yuki-remote connect: ${end.why}\n`);
      }
      process.exit(end.code);
      return;
    }
    case "mcp": {
      const localSocket = option("--local-socket");
      if (localSocket !== undefined) {
        const { runLocalSocketShim } = await import("./mcp-shim");
        await runLocalSocketShim({ endpoint: localSocket });
        return;
      }
      const bridgeId = option("--bridge");
      if (bridgeId === undefined) {
        process.stderr.write(
          "mcp needs --bridge <id> or --local-socket <endpoint>\n",
        );
        process.exit(2);
      }
      const { runMcpShim } = await import("./mcp-shim");
      await runMcpShim({ bridgeId, paths: paths(option("--root")) });
      return;
    }
    case undefined:
      process.stderr.write(
        `usage: yuki-remote <connect|daemon|mcp --bridge <id>|inventory|env|selftest|licenses|--version> [...]\n${NAME_LINE}\n`,
      );
      process.exit(2);
      return;
    default:
      process.stderr.write(`yuki-remote: no command ${command}\n`);
      process.exit(2);
  }
}

/** One line of what this is, for the places a person looks first. */
const NAME_LINE = `yuki-remote ${version()} (protocol ${identity().protocol}); bundles @botiverse/oar ${oarVersion()}; their notices: licenses`;

main().catch((error: unknown) => {
  process.stderr.write(
    `yuki-remote: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
