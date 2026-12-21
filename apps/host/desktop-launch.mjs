#!/usr/bin/env node
/*
 * What the packaged desktop launcher runs: reuse a Yuki host already on
 * 127.0.0.1:8788, or start the packaged supervisor with the bundled Node.
 * The client reads one JSON line with the address, then this process stays up
 * so the spawn the app owns does not look like an early exit.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const runtime = dirname(fileURLToPath(import.meta.url));
const origin = "http://127.0.0.1:8788";
const dataDir = process.env.YUKI_DATA_DIR?.trim() || join(homedir(), ".yuki");

function say(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

async function yukiUp() {
  try {
    const up = await fetch(`${origin}/up`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!up.ok) return false;
    const version = await fetch(`${origin}/version`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!version.ok) return false;
    const body = await version.json();
    return body?.name === "yuki";
  } catch {
    return false;
  }
}

function token() {
  const file = join(dataDir, "access-token");
  if (!existsSync(file)) return undefined;
  const value = readFileSync(file, "utf8").trim();
  return value || undefined;
}

function ready() {
  const value = token();
  say(value ? { address: origin, token: value } : { address: origin });
}

if (await yukiUp()) {
  ready();
} else {
  say({ phase: "start" });
  const child = spawn(
    process.execPath,
    ["supervisor.mjs", "--host", "127.0.0.1", "--port", "8788"],
    {
      cwd: runtime,
      env: { ...process.env, YUKI_PACKAGED: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let detail = "";
  child.stderr?.on("data", (chunk) => {
    detail = String(chunk).trim().slice(-180) || detail;
  });
  const started = Date.now();
  let up = false;
  while (Date.now() - started < 30_000) {
    if (await yukiUp()) {
      up = true;
      break;
    }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!up) {
    child.kill();
    say({
      failure: "start",
      detail: detail || "The host didn't start in time.",
    });
    process.exit(1);
  }
  ready();
}

await new Promise(() => {});
