#!/usr/bin/env node
/*
 * What the packaged desktop launcher runs: reuse a Yuki host already on
 * 127.0.0.1:8788, or start the packaged supervisor with the bundled Node.
 * The client reads one JSON line with the address, and the supervisor keeps this
 * process alive when we started one.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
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
    if (!up.ok) {
      return false;
    }
    const version = await fetch(`${origin}/version`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!version.ok) {
      return false;
    }
    const body = await version.json();
    return body?.name === "yuki";
  } catch {
    return false;
  }
}

function token() {
  const file = join(dataDir, "access-token");
  const value = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  return value || undefined;
}

function ready() {
  const value = token();
  say(value ? { address: origin, token: value } : { address: origin });
}

function packagedEnv() {
  const env = { ...process.env, YUKI_PACKAGED: "1" };
  const hostDir = resolvePath(runtime, "..");
  const assetsDir = join(hostDir, "assets");
  const libsDir = join(assetsDir, "artifacts-libs");
  if (!env.YUKI_ARTIFACTS_LIBS_DIR?.trim() && existsSync(libsDir)) {
    env.YUKI_ARTIFACTS_LIBS_DIR = libsDir;
  }
  const templatesDir = join(assetsDir, "artifacts-templates");
  if (!env.YUKI_ARTIFACTS_TEMPLATES_DIR?.trim() && existsSync(templatesDir)) {
    env.YUKI_ARTIFACTS_TEMPLATES_DIR = templatesDir;
  }
  const pricesPath = join(assetsDir, "bundled-prices.json.gz");
  if (!env.YUKI_BUNDLED_PRICES_PATH?.trim() && existsSync(pricesPath)) {
    env.YUKI_BUNDLED_PRICES_PATH = pricesPath;
  }
  if (
    !env.YUKI_DESKTOP_RESOURCES_DIR?.trim() &&
    existsSync(join(hostDir, "adapters")) &&
    existsSync(join(hostDir, "node"))
  ) {
    env.YUKI_DESKTOP_RESOURCES_DIR = resolvePath(hostDir, "..");
  }
  return env;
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
      env: packagedEnv(),
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  // The first exception names the broken import. Later chunks are often
  // just stack frames or a supervisor restart notice.
  let detail = "";
  let ended;
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    detail = (detail + chunk).slice(0, 4096);
  });
  child.once("error", (error) => {
    ended = error.message;
  });
  child.once("close", (code, signal) => {
    ended ??= `supervisor.mjs: ${signal ?? `exit ${code}`}`;
  });
  const started = Date.now();
  let up = false;
  while (Date.now() - started < 30_000) {
    if (await yukiUp()) {
      up = true;
      break;
    }
    if (ended) {
      break;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
  }
  if (!up) {
    if (!ended) {
      child.kill();
    }
    say({
      failure: "start",
      detail: [ended ?? `Timed out waiting for ${origin}.`, detail.trim()]
        .filter(Boolean)
        .join("\n"),
    });
    process.exitCode = 1;
  } else {
    ready();
  }
}
