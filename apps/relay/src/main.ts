/**
 * CLI entrypoint for the standalone Yuki Relay server (same-Wi-Fi LAN or public VPS).
 */
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { RELAY_VERSION, startRelayServer } from "./server";

export const DEFAULT_RELAY_PORT = 8799;

const HELP = `Yuki Relay ${RELAY_VERSION}: zero-trust WebSocket splice relay (LAN or public VPS).

  --port <n>            port to listen on (default ${DEFAULT_RELAY_PORT}; 0 takes any free port)
  --host <addr>         interface to bind (default 0.0.0.0 so same-Wi-Fi phones can reach it)
  --data-dir <dir>      where relay.sqlite is stored (default ~/.yuki-relay)
  --join-secret <str>   optional shared secret required for hosts to register
  --version
  --help`;

function parseArgs(argv: readonly string[]) {
  const out: {
    port: number;
    hostname: string;
    dataDir: string;
    joinSecret?: string;
    help: boolean;
    version: boolean;
  } = {
    port: DEFAULT_RELAY_PORT,
    hostname: "0.0.0.0",
    dataDir: join(homedir(), ".yuki-relay"),
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      out.help = true;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      out.version = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq < 0 ? arg : arg.slice(0, eq);
    const val = eq < 0 ? argv[i + 1] : arg.slice(eq + 1);
    if (eq === -1) {
      i += 1;
    }
    if (val === undefined || val === "") {
      throw new Error(`${key} requires a value`);
    }
    if (key === "--port") {
      if (!/^\d+$/u.test(val)) {
        throw new Error(`invalid --port: ${val}`);
      }
      const port = Number(val);
      if (port > 65_535) {
        throw new Error(`invalid --port: ${val}`);
      }
      out.port = port;
    } else if (key === "--host") {
      out.hostname = val;
    } else if (key === "--data-dir") {
      out.dataDir = val;
    } else if (key === "--join-secret") {
      out.joinSecret = val;
    } else {
      throw new Error(`unknown flag: ${key}`);
    }
  }
  return out;
}

function lanIpv4s(): string[] {
  const result: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) {
        result.push(entry.address);
      }
    }
  }
  return result;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.version) {
    console.log(RELAY_VERSION);
    return;
  }
  const relay = await startRelayServer({
    port: args.port,
    hostname: args.hostname,
    dbPath: join(args.dataDir, "relay.sqlite"),
    ...(args.joinSecret === undefined ? {} : { joinSecret: args.joinSecret }),
    warn: (msg) => {
      console.error(msg);
    },
  });

  console.log(
    `Yuki Relay ${RELAY_VERSION} listening on ${relay.hostname}:${relay.port}`,
  );
  console.log(`  Local: ${relay.wsUrl}`);
  if (args.hostname === "0.0.0.0" || args.hostname === "::") {
    for (const ip of lanIpv4s()) {
      console.log(`  Wi-Fi: ws://${ip}:${relay.port}`);
    }
  }
  console.log(`  Data:  ${join(args.dataDir, "relay.sqlite")}`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    void relay.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
