#!/usr/bin/env node
/**
 * The macOS Computer Use helper a packaged Yuki.app carries: a Swift app bundle with an
 * identity of its own. macOS grants Accessibility and Screen Recording to it alone, so no
 * other Yuki process inherits them, not the host and not the agent runtimes or shells it
 * starts.
 *
 * Layout inside Yuki.app/Contents/Resources:
 *   computer-use/Yuki Computer Use.app/Contents/MacOS/yuki-computer-use   universal binary
 *   computer-use/Yuki Computer Use.app/Contents/Info.plist
 *
 * Nothing here is checked in. The sources are native/computer-use: its core builds and tests
 * on any platform with `swift test`; the app layer needs the macOS SDK, so it only compiles
 * on a Mac.
 *
 *   node scripts/mac-computer-use.mjs --out <dir>          build the app bundle under <dir>, say where
 *   node scripts/mac-computer-use.mjs smoke --app <path>   start it, shake hands, stop it
 *   node scripts/mac-computer-use.mjs probe --app <path> --out <dir>   use it on TextEdit, keep what it saw
 *
 * The first prints the path of the bundle it built: under a directory of its own making, so
 * that two builds do not write over each other. Give what it printed to the other two. The
 * probe is in mac-computer-use-probe.mjs; what is here is what the two share: the run
 * directory, the helper's arguments and the connection.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");

/** The helper reports this in its handshake; the host shows it on its settings page. */
export const COMPUTER_USE_VERSION = "0.1.0";
export const COMPUTER_USE_BUNDLE_ID = "dev.yuki.computer-use";
export const COMPUTER_USE_EXECUTABLE = "yuki-computer-use";
export const COMPUTER_USE_BUNDLE_NAME = "Yuki Computer Use.app";
/** The app layer uses nothing newer than ScreenCaptureKit's single-window still capture. */
export const COMPUTER_USE_MIN_MACOS = "14.0";
/**
 * The two slices of the universal binary. `arch` is how the rest of the packaging names the
 * architecture; `triple` is what the Swift compiler is told to build for, and it spells Intel
 * `x86_64`: told `x64` it answers "unsupported target architecture".
 */
export const COMPUTER_USE_ARCHS = [
  { arch: "arm64", triple: "arm64" },
  { arch: "x64", triple: "x86_64" },
];

const USAGE = {
  accessibility:
    "Yuki lets an agent you asked operate the controls of apps on this Mac.",
  screenRecording:
    "Yuki shows an agent you asked one window at a time, so it can see what it is doing.",
};

export function computerUseApp(resources) {
  return join(resources, "computer-use", COMPUTER_USE_BUNDLE_NAME);
}

export function computerUseBinary(app) {
  return join(app, "Contents", "MacOS", COMPUTER_USE_EXECUTABLE);
}

/** System Settings names the helper by this file, and the two prompts quote it. */
export function computerUseInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>${COMPUTER_USE_EXECUTABLE}</string>
  <key>CFBundleIdentifier</key>
  <string>${COMPUTER_USE_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Yuki Computer Use</string>
  <key>CFBundleDisplayName</key>
  <string>Yuki Computer Use</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${COMPUTER_USE_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${COMPUTER_USE_VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>${COMPUTER_USE_MIN_MACOS}</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>${USAGE.accessibility}</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>${USAGE.screenRecording}</string>
</dict>
</plist>
`;
}

/** Every Swift file of the package, core first, in a fixed order so builds repeat. */
export function helperSources(repoRoot = root) {
  const pkg = join(repoRoot, "native", "computer-use");
  const list = (relative) => {
    const dir = join(pkg, relative);
    if (!existsSync(dir)) {
      throw new Error(`Computer Use sources are missing ${dir}`);
    }
    const files = readdirSync(dir)
      .filter((name) => name.endsWith(".swift"))
      .toSorted();
    if (files.length === 0) {
      throw new Error(`Computer Use sources in ${dir} contain no Swift file`);
    }
    return files.map((name) => join(dir, name));
  };
  return {
    core: list("Sources/YukiComputerUseCore"),
    app: list("app"),
  };
}

export function swiftcArgs({ target, sdk, output, sources }) {
  return [
    "-O",
    "-swift-version",
    "5",
    "-target",
    `${target}-apple-macos${COMPUTER_USE_MIN_MACOS}`,
    "-sdk",
    sdk,
    "-o",
    output,
    ...sources.core,
    ...sources.app,
  ];
}

function run(command, ...args) {
  execFileSync(command, args, { cwd: root, stdio: "inherit" });
}

function captureOutput(command, args) {
  return execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
  }).trim();
}

/**
 * Compile the helper twice and join the two thin binaries into one universal app bundle in
 * `cacheDir`. Intermediate files stay there: a release checkout must stay clean.
 */
export function buildComputerUseHelper({
  repoRoot = root,
  cacheDir,
  platform = process.platform,
  exec = run,
  capture = captureOutput,
} = {}) {
  if (platform !== "darwin") {
    throw new Error("The Computer Use helper only compiles on a Mac");
  }
  if (!cacheDir) {
    throw new Error("Missing cacheDir for the Computer Use helper build");
  }
  const sources = helperSources(repoRoot);
  const sdk = capture("xcrun", ["--show-sdk-path"]);
  const work = join(cacheDir, `build-${process.pid}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const thin = {};
  for (const { arch, triple } of COMPUTER_USE_ARCHS) {
    thin[arch] = join(work, `${COMPUTER_USE_EXECUTABLE}-${arch}`);
    exec(
      "swiftc",
      ...swiftcArgs({
        target: triple,
        sdk,
        output: thin[arch],
        sources,
      }),
    );
  }
  const app = join(work, COMPUTER_USE_BUNDLE_NAME);
  const binary = computerUseBinary(app);
  mkdirSync(dirname(binary), { recursive: true });
  exec("lipo", "-create", thin.arm64, thin.x64, "-output", binary);
  exec("lipo", binary, "-verify_arch", "arm64", "x86_64");
  chmodSync(binary, 0o755);
  writeFileSync(join(app, "Contents", "Info.plist"), computerUseInfoPlist());
  return { app, binary };
}

/** What a packaged helper must be, checked without running it, so any platform can check. */
export function assertComputerUseApp(app) {
  const plist = join(app, "Contents", "Info.plist");
  const binary = computerUseBinary(app);
  if (!existsSync(plist)) {
    throw new Error(`Packaged Computer Use helper is missing ${plist}`);
  }
  if (!existsSync(binary) || statSync(binary).size === 0) {
    throw new Error(`Packaged Computer Use helper is missing ${binary}`);
  }
  const text = readFileSync(plist, "utf8");
  for (const [key, value] of [
    ["CFBundleIdentifier", COMPUTER_USE_BUNDLE_ID],
    ["CFBundleExecutable", COMPUTER_USE_EXECUTABLE],
  ]) {
    const opening = text.indexOf(`<key>${key}</key>`);
    const found =
      opening !== -1 &&
      text
        .slice(opening, text.indexOf("</dict>", opening))
        .includes(`<string>${value}</string>`);
    if (!found) {
      throw new Error(
        `Packaged Computer Use helper at ${app} does not declare ${key} ${value}`,
      );
    }
  }
}

/**
 * One line at a time off a stream, as the helper protocol is framed. A line that arrives before
 * anyone asks for it is kept for the next one: a notification can come in the same read as the
 * answer to a request, in either order, and dropping the answer waits a whole timeout for it.
 */
export function jsonLineReader(stream) {
  const waiting = [];
  const arrived = [];
  let buffer = "";
  const deliver = (line) => {
    const reader = waiting.shift();
    if (reader === undefined) {
      arrived.push(line);
    } else {
      reader(line);
    }
  };
  stream.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (
      let end = buffer.indexOf("\n");
      end !== -1;
      end = buffer.indexOf("\n")
    ) {
      deliver(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
  });
  return () => {
    const kept = arrived.shift();
    if (kept !== undefined) {
      return Promise.resolve(kept);
    }
    const index = buffer.indexOf("\n");
    if (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      return Promise.resolve(line);
    }
    return new Promise((_resolve) => {
      waiting.push(_resolve);
    });
  };
}

/** The answer, or a rejection. The timer is cleared either way, so the process can exit. */
export async function within(promise, ms, message) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait for a helper that is still starting to put its socket where it was told to. `ended` says
 * how it ended, or nothing while it is still going: one that ended first is said at once, for
 * there is nothing left to wait for.
 */
export async function awaitHelperSocket(
  socketPath,
  { timeoutMs, ended, exists = existsSync, now = Date.now, pause = sleep },
) {
  const deadline = now() + timeoutMs;
  while (!exists(socketPath)) {
    const how = ended();
    if (how !== null) {
      throw new Error(
        `The Computer Use helper ${how} before it listened on its socket`,
      );
    }
    if (now() >= deadline) {
      throw new Error("The Computer Use helper did not listen on its socket");
    }
    await pause(50);
  }
}

/** A request the helper refused, with its own code and words. */
export class HelperRefusalError extends Error {
  constructor(method, error) {
    super(`${method}: ${error?.code} ${error?.message}`);
    this.name = "HelperRefusalError";
    this.code = error?.code;
    this.helperMessage = error?.message;
    this.hint = error?.hint;
  }
}

/** The protocol number the helper answers `ready` and `handshake` with. */
const PROTOCOL = 1;

/**
 * A fresh directory for one run of the helper, with its token written to a file the helper
 * reads. macOS limits a socket path to 104 bytes, so the directory is short and flat.
 */
export function newHelperRun() {
  const dir = mkdtempSync(join(tmpdir(), "yuki-cu-"));
  const token = randomBytes(16).toString("hex");
  const tokenFile = join(dir, "t");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  return { dir, token, tokenFile, socketPath: join(dir, "s.sock") };
}

/** What the helper is started with, for a run `newHelperRun` made. */
export function helperArgs(made, { idleSeconds }) {
  return [
    "--socket",
    made.socketPath,
    "--token-file",
    made.tokenFile,
    "--data-dir",
    made.dir,
    "--idle-seconds",
    String(idleSeconds),
  ];
}

/**
 * Connect to a helper that is listening, authenticate it and read its handshake.
 *
 * What comes back has `ask`: one request at a time on the connection, as the protocol has it,
 * answering with the result or refusing with the helper's own code and words. A notification
 * the helper pushes in between is kept in `notifications`, not mistaken for the answer.
 */
export async function connectHelper(
  socketPath,
  token,
  { timeoutMs = 20_000 } = {},
) {
  const socket = createConnection(socketPath);
  const connected = new Promise((_resolve, reject) => {
    socket.once("connect", _resolve);
    socket.once("error", reject);
  });
  try {
    await connected;
  } catch {
    socket.destroy();
    throw new Error("The Computer Use helper did not listen on its socket");
  }
  const read = jsonLineReader(socket);
  const notifications = [];
  let next = 1;
  const readJson = async (what) =>
    JSON.parse(await within(read(), timeoutMs, `no answer to ${what}`));
  const ask = async (method, params = {}) => {
    const id = String(next);
    next += 1;
    socket.write(`${JSON.stringify({ id, method, params })}\n`);
    let reply = await readJson(method);
    while (reply.type === "notification") {
      notifications.push(reply);
      reply = await readJson(method);
    }
    if (reply.id !== id) {
      throw new Error(
        `${method}: the helper answered another request: ${JSON.stringify(reply)}`,
      );
    }
    if (reply.ok !== true) {
      throw new HelperRefusalError(method, reply.error);
    }
    return reply.result;
  };
  socket.write(`${JSON.stringify({ type: "auth", token })}\n`);
  const ready = await readJson("auth");
  if (ready.type !== "ready" || ready.protocol !== PROTOCOL) {
    socket.destroy();
    throw new Error(
      `The Computer Use helper refused the token: ${JSON.stringify(ready)}`,
    );
  }
  const handshake = await ask("handshake");
  if (handshake.platform !== "darwin" || handshake.protocol !== PROTOCOL) {
    socket.destroy();
    throw new Error(`Unexpected handshake: ${JSON.stringify(handshake)}`);
  }
  return { handshake, ask, notifications, end: () => socket.end() };
}

/**
 * Start the built helper the way a test does (its executable directly), authenticate, read its
 * handshake and shut it down. On a build machine without the two permissions the handshake
 * still answers, with both permissions reported false: that is what proves the app layer starts
 * and speaks. Starting it the way the host does, through `open`, is part of the probe.
 */
export async function smokeComputerUseHelper(
  app,
  { platform = process.platform, timeoutMs = 20_000 } = {},
) {
  if (platform !== "darwin") {
    throw new Error("The Computer Use helper only runs on a Mac");
  }
  const made = newHelperRun();
  const helper = spawn(
    computerUseBinary(app),
    helperArgs(made, { idleSeconds: 60 }),
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  helper.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  // A binary that is not there says so by an `error`, and never by an `exit`.
  let notStarted = null;
  helper.on("error", (error) => {
    notStarted = `could not be started (${error.message})`;
  });
  const exited = new Promise((_resolve) => {
    helper.once("exit", _resolve);
  });
  const said = (message) =>
    `${message}${stderr ? `\nhelper stderr:\n${stderr}` : ""}`;
  const cleanup = () => {
    helper.kill("SIGKILL");
    rmSync(made.dir, { recursive: true, force: true });
  };
  try {
    try {
      // The helper binds its socket a moment after it starts; connecting before that fails.
      await awaitHelperSocket(made.socketPath, {
        timeoutMs,
        ended: () =>
          notStarted ??
          (helper.exitCode === null
            ? null
            : `ended with code ${String(helper.exitCode)}`),
      });
    } catch (error) {
      throw new Error(said(error.message), { cause: error });
    }
    let connection = null;
    let code = null;
    try {
      connection = await connectHelper(made.socketPath, made.token, {
        timeoutMs,
      });
      await connection.ask("shutdown");
      connection.end();
      code = await within(
        exited,
        timeoutMs,
        "The Computer Use helper did not exit on shutdown",
      );
    } catch (error) {
      throw new Error(said(error.message), { cause: error });
    }
    if (code !== 0) {
      throw new Error(
        said(`The Computer Use helper exited with ${code} on shutdown`),
      );
    }
    rmSync(made.dir, { recursive: true, force: true });
    return connection.handshake;
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "--out" && rest[0]) {
    const { app } = buildComputerUseHelper({
      cacheDir: resolve(rest[0]),
    });
    console.log(app);
    return;
  }
  if (command === "smoke" && rest[0] === "--app" && rest[1]) {
    const handshake = await smokeComputerUseHelper(resolve(rest[1]));
    console.log(JSON.stringify(handshake));
    return;
  }
  if (command === "probe" && rest[0] === "--app" && rest[1]) {
    const out = rest[2] === "--out" && rest[3] ? resolve(rest[3]) : undefined;
    const { probeComputerUseHelper } = await import(
      "./mac-computer-use-probe.mjs"
    );
    const report = await probeComputerUseHelper(resolve(rest[1]), { out });
    console.log(JSON.stringify(report));
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }
  throw new Error(
    "Usage: --out <dir> | smoke --app <path> | probe --app <path> --out <dir>",
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
