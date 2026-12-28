import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  COMPUTER_USE_BUNDLE_ID,
  COMPUTER_USE_BUNDLE_NAME,
  COMPUTER_USE_EXECUTABLE,
  COMPUTER_USE_MIN_MACOS,
  assertComputerUseApp,
  awaitHelperSocket,
  buildComputerUseHelper,
  computerUseApp,
  computerUseBinary,
  computerUseInfoPlist,
  helperSources,
  jsonLineReader,
  smokeComputerUseHelper,
} from "./mac-computer-use.mjs";
import { findNestedBundles, hostLayout } from "./mac-desktop-host.mjs";

/** The first eight bytes of a 64-bit Mach-O file, least significant byte first. */
const MACH_O_64_LE = Buffer.from("cffaedfe00000000", "hex");

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A checkout with the helper sources as the build reads them. */
function sourceFixture(t) {
  const root = tempDir(t, "yuki-cu-src-");
  const core = join(
    root,
    "native",
    "computer-use",
    "Sources",
    "YukiComputerUseCore",
  );
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "Protocol.swift"), "public let a = 1\n");
  writeFileSync(join(core, "Blocked.swift"), "public let b = 2\n");
  const app = join(root, "native", "computer-use", "app");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "main.swift"), "let c = 3\n");
  return root;
}

function validHelper(app) {
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(computerUseBinary(app), MACH_O_64_LE);
  writeFileSync(join(app, "Contents", "Info.plist"), computerUseInfoPlist());
  return app;
}

test("the helper sits under Resources as a bundle with an identity of its own", () => {
  const app = computerUseApp("/App/Contents/Resources");
  assert.equal(
    app,
    `/App/Contents/Resources/computer-use/${COMPUTER_USE_BUNDLE_NAME}`,
  );
  assert.equal(hostLayout("/App/Contents/Resources").computerUse, app);
  assert.equal(
    computerUseBinary(app),
    `${app}/Contents/MacOS/${COMPUTER_USE_EXECUTABLE}`,
  );
  assert.equal(COMPUTER_USE_BUNDLE_ID, "dev.yuki.computer-use");
  assert.notEqual(COMPUTER_USE_BUNDLE_ID, "dev.yuki.client");
});

test("its Info.plist names it for System Settings, keeps it out of the Dock and explains both permissions", () => {
  const plist = computerUseInfoPlist();
  const declared = (key) =>
    new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`, "u").exec(
      plist,
    )?.[1];
  assert.equal(declared("CFBundleIdentifier"), COMPUTER_USE_BUNDLE_ID);
  assert.equal(declared("CFBundleExecutable"), COMPUTER_USE_EXECUTABLE);
  assert.equal(declared("CFBundleName"), "Yuki Computer Use");
  assert.equal(declared("LSMinimumSystemVersion"), COMPUTER_USE_MIN_MACOS);
  // No Dock icon and never brought to the front: an agent acts on background apps only.
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/u);
  assert.ok(declared("NSAccessibilityUsageDescription").length > 20);
  assert.ok(declared("NSScreenCaptureUsageDescription").length > 20);
});

test("compiles core then app for both architectures in Swift 5 mode and joins them into one bundle", (t) => {
  const root = sourceFixture(t);
  const cacheDir = tempDir(t, "yuki-cu-build-");
  const calls = [];
  const { app, binary } = buildComputerUseHelper({
    repoRoot: root,
    cacheDir,
    platform: "darwin",
    capture: (command, args) => {
      calls.push([command, ...args]);
      return "/fake/MacOSX.sdk";
    },
    exec: (command, ...args) => {
      calls.push([command, ...args]);
      // Each compiler writes its own output file; lipo names it after -output.
      const flag = command === "swiftc" ? "-o" : "-output";
      const at =
        command === "swiftc" || (command === "lipo" && args[0] === "-create")
          ? args.indexOf(flag)
          : -1;
      if (at !== -1) {
        assert.ok(
          args[at + 1].startsWith(cacheDir),
          "outputs stay in the cache",
        );
        writeFileSync(args[at + 1], MACH_O_64_LE);
      }
    },
  });

  const sources = helperSources(root);
  assert.deepEqual(
    sources.core.map((file) => file.split("/").at(-1)),
    ["Blocked.swift", "Protocol.swift"],
  );
  assert.deepEqual(
    sources.app.map((file) => file.split("/").at(-1)),
    ["main.swift"],
  );
  assert.equal(calls[0][0], "xcrun");
  const compiled = calls.filter(([command]) => command === "swiftc");
  assert.deepEqual(
    compiled.map((call) => call[call.indexOf("-target") + 1]),
    ["arm64-apple-macos14.0", "x86_64-apple-macos14.0"],
  );
  for (const call of compiled) {
    assert.equal(call[call.indexOf("-swift-version") + 1], "5");
    assert.equal(call[call.indexOf("-sdk") + 1], "/fake/MacOSX.sdk");
    const files = call.slice(call.indexOf("-o") + 2);
    assert.deepEqual(files, [...sources.core, ...sources.app]);
  }
  const lipo = calls.filter(([command]) => command === "lipo");
  assert.equal(lipo[0][0], "lipo");
  assert.deepEqual(lipo[1].slice(0, 3), ["lipo", binary, "-verify_arch"]);
  assert.equal(
    app,
    join(cacheDir, readdirSync(cacheDir)[0], COMPUTER_USE_BUNDLE_NAME),
  );
  assert.deepEqual(readFileSync(binary), MACH_O_64_LE);
  assert.equal(
    readFileSync(join(app, "Contents", "Info.plist"), "utf8"),
    computerUseInfoPlist(),
  );
  // Nothing is built inside the checkout.
  assert.deepEqual(
    readdirSync(join(root, "native", "computer-use"), {
      withFileTypes: true,
    })
      .filter((entry) => entry.name.startsWith("."))
      .map((entry) => entry.name),
    [],
  );
});

test("refuses to compile off a Mac or into an unspecified cache, and reads sources in a fixed order", (t) => {
  const root = sourceFixture(t);
  const dir = tempDir(t, "yuki-cu-refuse-");
  assert.throws(
    () =>
      buildComputerUseHelper({
        repoRoot: root,
        cacheDir: dir,
        platform: "linux",
      }),
    /only compiles on a Mac/u,
  );
  assert.throws(
    () => buildComputerUseHelper({ repoRoot: root, platform: "darwin" }),
    /Missing cacheDir/u,
  );
  assert.deepEqual(helperSources(root), helperSources(root));

  rmSync(join(root, "native", "computer-use", "app"), { recursive: true });
  assert.throws(() => helperSources(root), /missing .*app/u);
  mkdirSync(join(root, "native", "computer-use", "app"));
  writeFileSync(join(root, "native", "computer-use", "app", "notes.txt"), "x");
  assert.throws(() => helperSources(root), /contain no Swift file/u);
});

test("a packaged helper must be the bundle we ship: missing, empty or foreign is refused", (t) => {
  const dir = tempDir(t, "yuki-cu-assert-");
  const app = join(dir, COMPUTER_USE_BUNDLE_NAME);
  assert.throws(() => assertComputerUseApp(app), /missing .*Info\.plist/u);

  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(app, "Contents", "Info.plist"), computerUseInfoPlist());
  assert.throws(
    () => assertComputerUseApp(app),
    /missing .*yuki-computer-use/u,
  );

  writeFileSync(computerUseBinary(app), "");
  assert.throws(
    () => assertComputerUseApp(app),
    /missing .*yuki-computer-use/u,
  );

  writeFileSync(computerUseBinary(app), MACH_O_64_LE);
  writeFileSync(
    join(app, "Contents", "Info.plist"),
    computerUseInfoPlist().replace(COMPUTER_USE_BUNDLE_ID, "dev.yuki.client"),
  );
  assert.throws(
    () => assertComputerUseApp(app),
    /does not declare CFBundleIdentifier/u,
  );

  // The identifier has to be the key's own value, not a string quoted elsewhere.
  writeFileSync(
    join(app, "Contents", "Info.plist"),
    `<plist><dict><key>CFBundleName</key><string>${COMPUTER_USE_BUNDLE_ID}</string></dict></plist>`,
  );
  assert.throws(
    () => assertComputerUseApp(app),
    /does not declare CFBundleIdentifier/u,
  );

  validHelper(app);
  assertComputerUseApp(app);
});

test("finds nested app bundles deepest-first and leaves symlinks and plain folders alone", (t) => {
  const dir = tempDir(t, "yuki-cu-nested-");
  const helper = validHelper(
    join(dir, "Resources", "computer-use", COMPUTER_USE_BUNDLE_NAME),
  );
  const deeper = validHelper(
    join(
      dir,
      "Resources",
      "Tools",
      "Outer.app",
      "Contents",
      "Helpers",
      "Inner.app",
    ),
  );
  mkdirSync(join(dir, "Resources", "Look-alike.app", "Contents"), {
    recursive: true,
  });
  const elsewhere = validHelper(join(dir, "elsewhere", "Linked.app"));
  symlinkSync(elsewhere, join(dir, "Resources", "Linked.app"), "dir");

  assert.deepEqual(findNestedBundles(join(dir, "Resources")), [deeper, helper]);
  assert.deepEqual(findNestedBundles(join(dir, "missing")), []);
});

test("reads one JSON line at a time across chunk boundaries", async () => {
  const stream = new PassThrough();
  const next = jsonLineReader(stream);
  stream.write('{"type":"rea');
  const first = next();
  const second = next();
  const third = next();
  stream.write(
    'dy"}\n{"id":"1","ok":true,"result":{"tree":"a\\nb"}}\n{"type":"not',
  );
  assert.deepEqual(JSON.parse(await first), { type: "ready" });
  assert.equal(JSON.parse(await second).id, "1");
  stream.write('ification"}\n');
  assert.equal(JSON.parse(await third).type, "notification");
});

// The bug this pins: a notification and an answer arriving in one read, the notification first,
// lost the answer (nobody was waiting for it yet), and the request hung for its whole timeout.
test("a line that arrives before anyone asks for it is kept for the next one", async () => {
  const stream = new PassThrough();
  const next = jsonLineReader(stream);
  const first = next();
  stream.write(
    '{"type":"notification"}\n{"id":"1","ok":true,"result":{}}\n{"id":"2","ok":true,"result":{}}\n',
  );
  assert.equal(JSON.parse(await first).type, "notification");
  assert.equal(JSON.parse(await next()).id, "1");
  assert.equal(JSON.parse(await next()).id, "2");
  stream.write('{"id":"3"}\n');
  assert.equal(JSON.parse(await next()).id, "3");
});

// The build script's command line starts no probe: importing the probe from its `main()` hung
// on a top-level await that never settled. The probe has a command of its own.
test("the build script's command line builds and smokes, and nothing more", () => {
  const ran = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("mac-computer-use.mjs", import.meta.url)),
      "probe",
      "--app",
      "/nowhere/Yuki Computer Use.app",
      "--out",
      "/nowhere",
    ],
    { encoding: "utf8" },
  );
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /Usage: --out <dir> \| smoke --app <path>/u);
});

test("the smoke test needs a Mac too", async () => {
  await assert.rejects(
    smokeComputerUseHelper("/nowhere/Yuki Computer Use.app", {
      platform: "linux",
    }),
    /only runs on a Mac/u,
  );
});

test("the smoke test waits for the helper's socket, and stops at once when the helper ended", async () => {
  const clock = { now: 0, pauses: 0 };
  const pause = (ms) => {
    clock.now += ms;
    clock.pauses += 1;
  };
  const socket = "/run/helper.sock";
  // Still starting: its socket is there on the third look.
  let looks = 0;
  await awaitHelperSocket(socket, {
    timeoutMs: 5000,
    ended: () => null,
    exists: () => ++looks >= 3,
    now: () => clock.now,
    pause,
  });
  assert.equal(clock.pauses, 2);
  // It never listens: refused when the time to wait is up.
  clock.now = 0;
  await assert.rejects(
    awaitHelperSocket(socket, {
      timeoutMs: 120,
      ended: () => null,
      exists: () => false,
      now: () => clock.now,
      pause,
    }),
    /did not listen on its socket/u,
  );
  // It ended as it started: said with its code, without waiting any further.
  const before = clock.pauses;
  await assert.rejects(
    awaitHelperSocket(socket, {
      timeoutMs: 5000,
      ended: () => "ended with code 75",
      exists: () => false,
      now: () => clock.now,
      pause,
    }),
    /ended with code 75 before it listened/u,
  );
  assert.equal(clock.pauses, before);
});
