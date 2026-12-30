import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  DARWIN_NODE,
  NODE_VERSION,
  REMOTE_BUNDLE_FILES,
  REQUIRED_ARTIFACT_TEMPLATES,
  SERVER_ASSET_PATHS,
  UNIVERSAL_MACOS_ARCHES,
  assertBloodRuntime,
  assertEmbedded,
  assertEmbeddedAssets,
  assertEmbeddedBloodBinaries,
  assertEmbeddedRemote,
  assertUniversalRuntime,
  buildEmbeddedRemote,
  checkHostEntry,
  createUniversalBinary,
  deployHostArgs,
  embedBloodBinaries,
  embedServerAssets,
  findMachOBinaries,
  hostLayout,
  isMachOHeader,
  launcherScript,
  verifyArchive,
  verifyUniversalBinary,
} from "./mac-desktop-host.mjs";

const MACH_O_64_LE = Buffer.from("cffaedfe00000000", "hex");
const MACH_O_FAT = Buffer.concat([
  Buffer.from("cafebabe00000002", "hex"),
  Buffer.alloc(40),
]);
const JAVA_CLASS = Buffer.concat([
  Buffer.from("cafebabe00000034", "hex"),
  Buffer.alloc(64),
]);
const LINUX_ELF = Buffer.from("7f454c4602010100", "hex");
const WINDOWS_PE = Buffer.from("4d5a900003000000", "hex");
const WASM_MODULE = Buffer.from("0061736d01000000", "hex");

test("pins the same Node the rest of the product runs", () => {
  assert.equal(NODE_VERSION, "24.22.3");
  assert.match(DARWIN_NODE.arm64.sha256, /^[0-9a-f]{64}$/u);
  assert.match(DARWIN_NODE.x64.sha256, /^[0-9a-f]{64}$/u);
});

test("refuses a Node archive whose checksum does not match", () => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-node-pin-"));
  try {
    const file = join(dir, "node.tar.gz");
    writeFileSync(file, "not node");
    const digest = createHash("sha256").update("not node").digest("hex");
    verifyArchive(file, digest);
    assert.throws(() => {
      verifyArchive(file, "0".repeat(64));
    }, /checksum/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("places the launcher beside the nsh bundle and Node beside the host", () => {
  const layout = hostLayout("/App/Contents/Resources");
  assert.equal(layout.launcher, "/App/Contents/Resources/nsh/yuki-bootstrap");
  assert.equal(
    layout.node("arm64"),
    "/App/Contents/Resources/host/node/arm64/bin/node",
  );
  assert.equal(layout.runtime, "/App/Contents/Resources/host/runtime");
  assert.equal(
    layout.remoteDist,
    "/App/Contents/Resources/host/apps/remote/dist",
  );
  assert.equal(layout.bin, "/App/Contents/Resources/host/bin");
  assert.equal(
    layout.bloodServer,
    "/App/Contents/Resources/host/bin/yuki-server",
  );
  assert.equal(
    layout.bloodSqlite,
    "/App/Contents/Resources/host/bin/libsqlite3.dylib",
  );
  assert.equal(layout.assets, "/App/Contents/Resources/host/assets");
});

test("the launcher starts the packaged host with the matching Node", () => {
  const script = launcherScript();
  assert.match(script, /yuki-bootstrap|desktop-launch\.mjs/u);
  assert.match(script, /--browser-agent/u);
  assert.match(script, /browser-agent\.mjs/u);
  assert.match(script, /node\/arm64\/bin\/node/u);
  assert.match(script, /node\/x64\/bin\/node/u);
  const launch = readFileSync(
    resolve(import.meta.dirname, "../apps/host/desktop-launch.mjs"),
    "utf8",
  );
  assert.match(launch, /YUKI_PACKAGED/u);
  assert.match(launch, /127\.0\.0\.1:8788/u);
  assert.match(launch, /supervisor\.mjs/u);
});

test("deployHostArgs requests both Darwin arm64 and x64 dependencies without swallowing dest", () => {
  const args = deployHostArgs("/tmp/yuki/runtime");
  assert.deepEqual(args, [
    "--filter",
    "@yuki/host",
    "deploy",
    "--prod",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--os=darwin",
    "--cpu=arm64",
    "--cpu=x64",
    "/tmp/yuki/runtime",
  ]);
});

test("detects thin and universal Mach-O binaries while ignoring ELF, PE, WASM, Java class, scripts and symlinks", (t) => {
  assert.equal(isMachOHeader(MACH_O_64_LE), true);
  assert.equal(isMachOHeader(MACH_O_FAT), true);
  for (const [hex, size] of [
    ["cafebabe00000001", 28],
    ["cafebabf00000001", 40],
    ["bebafeca01000000", 28],
    ["bfbafeca01000000", 40],
  ]) {
    const header = Buffer.from(hex, "hex");
    assert.equal(isMachOHeader(header, size), true);
    assert.equal(isMachOHeader(header, size - 1), false);
  }
  assert.equal(isMachOHeader(JAVA_CLASS), false);
  assert.equal(isMachOHeader(LINUX_ELF), false);
  assert.equal(isMachOHeader(WINDOWS_PE), false);
  assert.equal(isMachOHeader(WASM_MODULE), false);

  const dir = mkdtempSync(join(tmpdir(), "yuki-macho-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const nodeBin = join(dir, "host/node/arm64/bin/node");
  const esbuild = join(
    dir,
    "host/runtime/node_modules/.pnpm/@esbuild+darwin-x64@0.28.2/node_modules/@esbuild/darwin-x64/bin/esbuild",
  );
  const fsevents = join(
    dir,
    "host/runtime/node_modules/.pnpm/fsevents@2.3.3/node_modules/fsevents/fsevents.node",
  );
  const elfAddon = join(
    dir,
    "host/runtime/node_modules/pi-tui/linux-platform.node",
  );
  const peAddon = join(
    dir,
    "host/runtime/node_modules/pi-tui/win32-platform.node",
  );
  const wasmExt = join(dir, "host/runtime/node_modules/quickjs/crypto.so");
  const javaClass = join(dir, "host/runtime/node_modules/tool/Main.class");
  const script = join(dir, "nsh/yuki-bootstrap");
  for (const [file, bytes] of [
    [nodeBin, MACH_O_64_LE],
    [esbuild, MACH_O_64_LE],
    [fsevents, MACH_O_FAT],
    [elfAddon, LINUX_ELF],
    [peAddon, WINDOWS_PE],
    [wasmExt, WASM_MODULE],
    [javaClass, JAVA_CLASS],
    [script, Buffer.from("#!/bin/sh\nexit 0\n")],
  ]) {
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, bytes);
  }
  symlinkSync(nodeBin, join(dir, "host/node/arm64/bin/node-link"));

  const found = findMachOBinaries(dir);
  assert.deepEqual(found, [esbuild, fsevents, nodeBin]);
});

test("assertUniversalRuntime rejects single-arch or empty native stores and accepts symmetric arm64 + x64", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-universal-runtime-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const pnpmDir = join(dir, "node_modules", ".pnpm");
  mkdirSync(pnpmDir, { recursive: true });
  assert.throws(() => {
    assertUniversalRuntime(dir);
  }, /missing Darwin native/u);

  mkdirSync(join(pnpmDir, "@esbuild+darwin-arm64@0.28.2"));
  mkdirSync(join(pnpmDir, "@libsql+darwin-arm64@0.5.29"));
  assert.throws(() => {
    assertUniversalRuntime(dir);
  }, /missing Darwin native/u);

  mkdirSync(join(pnpmDir, "@esbuild+darwin-x64@0.28.2"));
  assert.throws(() => {
    assertUniversalRuntime(dir);
  }, /asymmetric Darwin native.*@libsql\+darwin-<arch>@0\.5\.29/u);

  mkdirSync(join(pnpmDir, "@libsql+darwin-x64@0.5.29"));
  assertUniversalRuntime(dir);
});

function writeValidRemoteFixture(remoteDist) {
  mkdirSync(remoteDist, { recursive: true });
  const programBody = "module.exports = 'remote-program';\n";
  const relayBody = "module.exports = 'remote-relay';\n";
  writeFileSync(join(remoteDist, REMOTE_BUNDLE_FILES.program), programBody);
  writeFileSync(join(remoteDist, REMOTE_BUNDLE_FILES.relay), relayBody);
  const sha256 = (text) => createHash("sha256").update(text).digest("hex");
  writeFileSync(
    join(remoteDist, REMOTE_BUNDLE_FILES.meta),
    `${JSON.stringify(
      {
        file: `apps/remote/dist/${REMOTE_BUNDLE_FILES.program}`,
        sha256: sha256(programBody),
        relay: {
          file: `apps/remote/dist/${REMOTE_BUNDLE_FILES.relay}`,
          sha256: sha256(relayBody),
        },
      },
      null,
      2,
    )}\n`,
  );
}

function setReadOnlyRecursive(rootDir, readOnly) {
  const walk = (dir) => {
    if (!readOnly) {
      chmodSync(dir, 0o755);
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        chmodSync(full, readOnly ? 0o444 : 0o644);
      }
    }
    if (readOnly) {
      chmodSync(dir, 0o555);
    }
  };
  walk(rootDir);
}

function writeValidAssetsFixture(assetsDir) {
  const libsDir = join(assetsDir, SERVER_ASSET_PATHS.artifactsLibs);
  const templatesDir = join(assetsDir, SERVER_ASSET_PATHS.artifactsTemplates);
  mkdirSync(libsDir, { recursive: true });
  mkdirSync(templatesDir, { recursive: true });
  writeFileSync(join(libsDir, "fonts.css"), "body{}");
  for (const name of REQUIRED_ARTIFACT_TEMPLATES) {
    writeFileSync(join(templatesDir, name), "<!doctype html><title>T</title>");
  }
  writeFileSync(
    join(assetsDir, SERVER_ASSET_PATHS.bundledPrices),
    Buffer.from([31, 139, 8, 0]),
  );
}

test("a bundle without the host payload, universal native packages, assets, or remote dist is not a packaged desktop host", (t) => {
  assert.throws(() => assertEmbedded("/missing/Yuki.app"), /missing/u);

  const bundle = mkdtempSync(join(tmpdir(), "yuki-bundle-"));
  t.after(() => {
    rmSync(bundle, { recursive: true, force: true });
  });
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  for (const file of [
    layout.launcher,
    layout.node("arm64"),
    layout.node("x64"),
    join(layout.runtime, "supervisor.mjs"),
    join(layout.runtime, "desktop-launch.mjs"),
    join(layout.runtime, "browser-agent.mjs"),
  ]) {
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, "stub");
  }
  assert.throws(() => assertEmbedded(bundle), /native dependency store/u);

  const pnpmDir = join(layout.runtime, "node_modules", ".pnpm");
  mkdirSync(join(pnpmDir, "@esbuild+darwin-arm64@0.28.2"), { recursive: true });
  assert.throws(() => assertEmbedded(bundle), /missing Darwin native/u);

  mkdirSync(join(pnpmDir, "@esbuild+darwin-x64@0.28.2"), { recursive: true });
  assert.throws(() => assertEmbedded(bundle), /missing.*artifacts-libs/u);

  writeValidAssetsFixture(layout.assets);
  assert.throws(
    () => assertEmbedded(bundle),
    /missing.*yuki-remote\.meta\.json/u,
  );

  writeValidRemoteFixture(layout.remoteDist);
  assert.equal(assertEmbedded(bundle).runtime, layout.runtime);
});

test("embedServerAssets copies native/server/assets and packaging uses @yuki/browser-engine companion", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-server-assets-"));
  t.after(() => {
    setReadOnlyRecursive(dir, false);
    rmSync(dir, { recursive: true, force: true });
  });
  const repoRoot = resolve(import.meta.dirname, "..");
  const layout = hostLayout(join(dir, "Yuki.app", "Contents", "Resources"));
  embedServerAssets(repoRoot, layout.assets);
  assertEmbeddedAssets(layout.host);

  setReadOnlyRecursive(layout.assets, true);
  assertEmbeddedAssets(layout.host);
  setReadOnlyRecursive(layout.assets, false);

  rmSync(join(layout.assets, SERVER_ASSET_PATHS.bundledPrices));
  assert.throws(
    () => assertEmbeddedAssets(layout.host),
    /missing.*bundled-prices\.json\.gz/u,
  );

  const packagingSrc = readFileSync(
    resolve(import.meta.dirname, "./mac-desktop-host.mjs"),
    "utf8",
  );
  assert.ok(
    packagingSrc.includes("packages/browser-engine/bin/browser-agent.mjs"),
  );
  assert.ok(!packagingSrc.includes("apps/host/browser-agent.mjs"));
  assert.ok(!packagingSrc.includes("apps/host/src/browser-companion.ts"));
  assert.ok(!packagingSrc.includes("apps/host/src/artifacts/"));

  const agentBin = readFileSync(
    resolve(repoRoot, "packages/browser-engine/bin/browser-agent.mjs"),
    "utf8",
  );
  assert.ok(agentBin.includes("runBrowserCompanionCli"));
  assert.ok(!agentBin.includes("apps/host/src/browser-companion.ts"));
});

test("assertEmbeddedRemote rejects missing, malformed, escaped, empty, or hash-mismatched remote artifacts", (t) => {
  const hostDir = mkdtempSync(join(tmpdir(), "yuki-remote-assert-"));
  t.after(() => {
    rmSync(hostDir, { recursive: true, force: true });
  });
  const remoteDist = join(hostDir, "apps", "remote", "dist");

  assert.throws(() => {
    assertEmbeddedRemote(hostDir);
  }, /missing.*yuki-remote\.meta\.json/u);

  mkdirSync(remoteDist, { recursive: true });
  writeFileSync(join(remoteDist, REMOTE_BUNDLE_FILES.meta), "{not-json");
  assert.throws(() => {
    assertEmbeddedRemote(hostDir);
  }, /not valid JSON/u);

  writeValidRemoteFixture(remoteDist);
  assertEmbeddedRemote(hostDir);

  // Tamper with relay bytes -> checksum mismatch
  writeFileSync(
    join(remoteDist, REMOTE_BUNDLE_FILES.relay),
    "module.exports = 'tampered';\n",
  );
  assert.throws(() => {
    assertEmbeddedRemote(hostDir);
  }, /relay checksum/u);

  // Empty program file -> rejected
  writeValidRemoteFixture(remoteDist);
  writeFileSync(join(remoteDist, REMOTE_BUNDLE_FILES.program), "");
  assert.throws(() => {
    assertEmbeddedRemote(hostDir);
  }, /program is empty/u);

  // Missing relay file -> rejected
  writeValidRemoteFixture(remoteDist);
  rmSync(join(remoteDist, REMOTE_BUNDLE_FILES.relay));
  assert.throws(() => {
    assertEmbeddedRemote(hostDir);
  }, /missing.*yuki-remote-relay\.cjs/u);

  // Absolute path in meta -> rejected
  writeValidRemoteFixture(remoteDist);
  const metaPath = join(remoteDist, REMOTE_BUNDLE_FILES.meta);
  const badMeta = JSON.parse(readFileSync(metaPath, "utf8"));
  badMeta.file = join(remoteDist, REMOTE_BUNDLE_FILES.program);
  writeFileSync(metaPath, `${JSON.stringify(badMeta, null, 2)}\n`);
  assert.throws(() => {
    assertEmbeddedRemote(hostDir);
  }, /invalid program path/u);
});

function makeBundleFixture(t) {
  // Canonicalize tmpdir so macOS /var -> /private/var symlinks match Node's resolved paths.
  const rawRoot = mkdtempSync(join(tmpdir(), "yuki-build-edit-"));
  const root = realpathSync(rawRoot);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const repo = resolve(import.meta.dirname, "..");
  const dist = join(root, "apps/remote/dist");
  writeValidRemoteFixture(dist);
  const put = (name, contents) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), contents);
  };
  put("scripts/remote.mjs", readFileSync(join(repo, "scripts/remote.mjs")));
  put("apps/remote/package.json", '{"version":"1.0.0"}');
  put("tsconfig.base.json", "{}");
  put("apps/remote/tsconfig.json", '{"extends":"../../tsconfig.base.json"}');
  put("apps/remote/src/main.ts", "console.log(__LIBRARY_MIGRATIONS__);");
  put("apps/remote/src/relay-main.ts", "console.log('relay');");
  put("packages/machine-library/src/library-migrations.json", '["test"]');
  put("packages/machine-library/src/migrations/test.sql", "SELECT 1;");
  for (const file of [
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "patches/test.patch",
    "LICENSE",
  ]) {
    put(file, "");
  }
  return { dist, put, repo, root };
}

test("a remote build resolves import.meta properties without changing strings", (t) => {
  const { dist, put, repo, root } = makeBundleFixture(t);
  const compiler = createRequire(
    join(repo, "apps/remote/package.json"),
  ).resolve("esbuild");
  put("apps/remote/node_modules/esbuild/package.json", '{"main":"index.mjs"}');
  put(
    "apps/remote/node_modules/esbuild/index.mjs",
    `export { build } from ${JSON.stringify(pathToFileURL(compiler).href)};`,
  );
  put(
    "apps/remote/src/main.ts",
    `
    console.log(JSON.stringify([
      import.meta.dir, import.meta.dirname, import.meta.url, "import.meta.dir"
    ]));
  `,
  );
  const options = {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, HOME: root, USERPROFILE: root },
    timeout: 30_000,
  };
  const built = spawnSync(
    process.execPath,
    ["scripts/remote.mjs", "build"],
    options,
  );
  assert.equal(built.status, 0, built.stderr);
  const program = join(dist, REMOTE_BUNDLE_FILES.program);
  const run = spawnSync(process.execPath, [program], options);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [
    dist,
    dist,
    pathToFileURL(program).href,
    "import.meta.dir",
  ]);
});

test("an edit during a remote build preserves the previous program, relay and manifest", (t) => {
  const { dist, put, repo, root } = makeBundleFixture(t);
  // Delay the edit until esbuild has consumed both entry graphs. Only the
  // scratch checkout changes, and the real compiler writes all three builds.
  const compiler = createRequire(
    join(repo, "apps/remote/package.json"),
  ).resolve("esbuild");
  put("apps/remote/node_modules/esbuild/package.json", '{"main":"index.mjs"}');
  put(
    "apps/remote/node_modules/esbuild/index.mjs",
    `
    import { appendFileSync } from "node:fs";
    import * as esbuild from ${JSON.stringify(pathToFileURL(compiler).href)};
    export async function build(options) {
      const result = await esbuild.build(options);
      if (options.entryPoints[0].endsWith("relay-main.ts")) appendFileSync(process.env.EDIT, "\\n");
      return result;
    }
  `,
  );
  for (const name of [
    "apps/remote/src/main.ts",
    "tsconfig.base.json",
    "packages/machine-library/src/migrations/test.sql",
  ]) {
    const run = spawnSync(
      process.execPath,
      ["scripts/remote.mjs", "build", "--out", dist],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, HOME: root, EDIT: name },
      },
    );
    assert.notEqual(run.status, 0, name);
    assert.match(run.stderr, /changed during build/u);
    assert.ok(run.stderr.includes(name), run.stderr);
    assertEmbeddedRemote(root);
    assert.equal(
      readFileSync(join(dist, REMOTE_BUNDLE_FILES.program), "utf8"),
      "module.exports = 'remote-program';\n",
    );
    assert.equal(readdirSync(dist).length, 3);
  }
});

test("buildEmbeddedRemote builds fresh remote artifacts directly into Resources/host/apps/remote/dist and passes read-only verification", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-build-remote-"));
  t.after(() => {
    setReadOnlyRecursive(dir, false);
    rmSync(dir, { recursive: true, force: true });
  });
  const repoRoot = resolve(import.meta.dirname, "..");
  const layout = hostLayout(join(dir, "Yuki.app", "Contents", "Resources"));
  buildEmbeddedRemote(repoRoot, layout.remoteDist);
  assertEmbeddedRemote(layout.host);

  const meta = JSON.parse(
    readFileSync(join(layout.remoteDist, REMOTE_BUNDLE_FILES.meta), "utf8"),
  );
  assert.equal(meta.file, "apps/remote/dist/yuki-remote.cjs");
  assert.equal(meta.relay.file, "apps/remote/dist/yuki-remote-relay.cjs");

  // Simulate read-only App Translocation mount and verify metadata + files stay readable.
  setReadOnlyRecursive(layout.host, true);
  assertEmbeddedRemote(layout.host);
});

// Stage every production workspace package once, using only relocatable links between them.
function stageHost(root, runtime) {
  const staged = new Set();
  function stage(source, dest) {
    if (staged.has(source)) {
      return;
    }
    staged.add(source);
    const from = join(root, source);
    cpSync(join(from, "src"), join(dest, "src"), { recursive: true });
    const manifest = readFileSync(join(from, "package.json"), "utf8");
    writeFileSync(join(dest, "package.json"), manifest);
    for (const name of Object.keys(JSON.parse(manifest).dependencies ?? {})) {
      const link = join(dest, "node_modules", name);
      mkdirSync(dirname(link), { recursive: true });
      if (name.startsWith("@yuki/")) {
        const folder = name.split("/")[1];
        const pkg = join(
          runtime,
          "node_modules/.pnpm",
          folder,
          "node_modules",
          name,
        );
        stage(
          (["remote", "relay"].includes(folder) ? "apps/" : "packages/") +
            folder,
          pkg,
        );
        symlinkSync(relative(dirname(link), pkg), link);
      } else {
        symlinkSync(join(from, "node_modules", name), link);
      }
    }
  }

  stage("apps/host", runtime);
}

test("relocated read-only Yuki.app host loads embedded remote bundle via bundleOf without scripts/", (t) => {
  const rawDir = mkdtempSync(join(tmpdir(), "yuki-packaged-ro-e2e-"));
  const dir = realpathSync(rawDir);
  const home = mkdtempSync(join(tmpdir(), "yuki-packaged-home-"));
  t.after(() => {
    setReadOnlyRecursive(dir, false);
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  const root = resolve(import.meta.dirname, "..");
  const layout = hostLayout(join(dir, "Yuki.app", "Contents", "Resources"));

  stageHost(root, layout.runtime);
  buildEmbeddedRemote(root, layout.remoteDist);
  assertEmbeddedRemote(layout.host);
  const built = JSON.parse(
    readFileSync(join(layout.remoteDist, REMOTE_BUNDLE_FILES.meta), "utf8"),
  );
  for (const name of [
    "tsconfig.base.json",
    "apps/remote/tsconfig.json",
    "packages/host-core/tsconfig.json",
    "packages/host-core/src/json-columns.ts",
    "packages/mcp-bridge/src/jsonrpc-bridge.ts",
    "packages/machine-library/src/migrations/0025-mcp-catalog.sql",
    "apps/remote/src/relay-main.ts",
  ]) {
    assert.equal(
      built.inputs[name],
      createHash("sha256")
        .update(readFileSync(join(root, name)))
        .digest("hex"),
      name,
    );
  }
  assert.ok(
    !Object.keys(built.inputs).some((path) => path.startsWith("apps/host/")),
  );

  const expectedMeta = JSON.parse(
    readFileSync(join(layout.remoteDist, REMOTE_BUNDLE_FILES.meta), "utf8"),
  );

  // Lock the entire packaged app tree read-only (App Translocation simulation).
  setReadOnlyRecursive(join(dir, "Yuki.app"), true);

  const probe = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
      import { dirname, join } from "node:path";
      import { fileURLToPath } from "node:url";
      import { bundleOf, remoteBundleRootOf } from "./src/ssh/deploy.ts";
      const hostsUrl = new URL("./src/ssh/hosts.ts", import.meta.url);
      const hostDir = join(dirname(fileURLToPath(hostsUrl)), "..", "..");
      const root = remoteBundleRootOf(hostDir);
      const loaded = await bundleOf(root)();
      process.stdout.write(JSON.stringify({ root, loaded }));
      `,
    ],
    {
      cwd: layout.runtime,
      env: { HOME: home, PATH: "/usr/bin:/bin", YUKI_PACKAGED: "1" },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const { root: resolvedRoot, loaded } = JSON.parse(probe.stdout);
  assert.equal(resolvedRoot, layout.host);
  assert.equal(
    loaded.program,
    join(layout.remoteDist, REMOTE_BUNDLE_FILES.program),
  );
  assert.equal(
    loaded.relay,
    join(layout.remoteDist, REMOTE_BUNDLE_FILES.relay),
  );
  assert.equal(loaded.sha256, expectedMeta.sha256);
  assert.equal(loaded.relaySha256, expectedMeta.relay.sha256);
});

test("the relocated host loads its real entry and local broker outside the workspace", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki isolated "));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const runtime = join(dir, "runtime");
  const root = resolve(import.meta.dirname, "..");
  stageHost(root, runtime);
  const moved = join(dir, "installed");
  renameSync(runtime, moved);
  const version = checkHostEntry(process.execPath, moved, dir);
  assert.match(version, /^\d+\.\d+\.\d+/u);
  const shim = spawnSync(
    process.execPath,
    [join(moved, "src/sessions/blood/task-shim.mjs"), join(dir, "unused.sock")],
    {
      cwd: dir,
      env: { HOME: dir, PATH: "/usr/bin:/bin" },
      input: "",
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.equal(shim.status, 0, shim.stderr);
  if (process.platform !== "win32") {
    const brokerCheck = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
        import { defaultBrokerFingerprint } from "./src/local-daemon/broker-main.ts";
        import { LocalDaemon } from "./src/local-daemon/index.ts";
        const fp = defaultBrokerFingerprint();
        if (!/^[0-9a-f]{12}$/u.test(fp)) throw new Error("Invalid broker fingerprint: " + fp);
        const daemon = new LocalDaemon({
          dataDir: process.env.HOME, primaryId: "host", store: { run: () => ({changes: 0}) },
          warn: () => {},
          options: { backend: "node", fingerprint: fp },
        });
        if (daemon.fingerprint !== fp) throw new Error("Mismatched LocalDaemon fingerprint");
      `,
      ],
      {
        cwd: moved,
        env: { HOME: dir, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.equal(brokerCheck.status, 0, brokerCheck.stderr);
  }
});

test("desktop launch keeps the first startup error before a long stack trace", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-launch-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  cpSync(
    resolve(import.meta.dirname, "../apps/host/desktop-launch.mjs"),
    join(dir, "desktop-launch.mjs"),
  );
  writeFileSync(
    join(dir, "supervisor.mjs"),
    `
    console.error("Error [ERR_MODULE_NOT_FOUND]: cannot find host/src/store");
    console.error("    at loader".repeat(600));
    process.exitCode = 1;
  `,
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript,globalThis.fetch=async()=>({ok:false})",
      "desktop-launch.mjs",
    ],
    { cwd: dir, encoding: "utf8", env: { HOME: dir }, timeout: 10_000 },
  );
  assert.equal(result.status, 1, result.stderr);
  const frame = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.equal(frame.failure, "start");
  assert.match(frame.detail, /ERR_MODULE_NOT_FOUND.*host\/src\/store/u);
  assert.ok(frame.detail.length < 6000);
});

test("checks the embedded Wasm and both PTY prebuilds before signing", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-blood-runtime-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const modules = join(dir, "node_modules");
  const core = join(modules, "@yuki/native/src");
  mkdirSync(core, { recursive: true });
  assert.throws(() => assertBloodRuntime(dir), /core\.gen/u);
  writeFileSync(join(core, "core.gen.mjs"), "module");
  assert.throws(() => assertBloodRuntime(dir), /frame\.gen/u);
  writeFileSync(join(core, "frame.gen.mjs"), "module");
  mkdirSync(join(modules, ".pnpm"));
  for (const arch of ["arm64", "x64"]) {
    const name = `node-pty-darwin-${arch}`;
    assert.throws(() => assertBloodRuntime(dir), /Missing node-pty/u);
    const bin = join(
      modules,
      ".pnpm",
      `@lydell+${name}@1.0`,
      "node_modules",
      "@lydell",
      name,
      "prebuilds",
      `darwin-${arch}`,
    );
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pty.node"), "module");
    assert.throws(() => assertBloodRuntime(dir), /spawn-helper/u);
    writeFileSync(join(bin, "spawn-helper"), "helper", { mode: 0o755 });
  }
  assertBloodRuntime(dir);
});

test("bundles Universal yuki-server + libsqlite3.dylib into host/bin and verifies arm64 + x86_64 via lipo", async (t) => {
  const { resolveBloodUniversalInputs } = await import("./mac-release.mjs");
  const dir = mkdtempSync(join(tmpdir(), "yuki-blood-universal-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const srcDir = join(dir, "src");
  const bundle = join(dir, "Yuki.app");
  const resources = join(bundle, "Contents", "Resources");
  mkdirSync(srcDir, { recursive: true });

  const arm64Slice = join(srcDir, "yuki-server-arm64");
  const x64Slice = join(srcDir, "yuki-server-x64");
  const universalServer = join(srcDir, "yuki-server");
  const universalSqlite = join(srcDir, "libsqlite3.dylib");
  const notMachO = join(srcDir, "not-macho.txt");
  writeFileSync(arm64Slice, MACH_O_64_LE);
  writeFileSync(x64Slice, MACH_O_64_LE);
  writeFileSync(universalSqlite, MACH_O_FAT);
  writeFileSync(notMachO, "#!/bin/sh\n");

  const lipoCalls = [];
  const fakeLipo = (cmd, args) => {
    lipoCalls.push({ cmd, args });
    if (args[0] === "-create") {
      const outIdx = args.indexOf("-output");
      writeFileSync(args[outIdx + 1], MACH_O_FAT);
    }
  };

  createUniversalBinary([arm64Slice, x64Slice], universalServer, {
    exec: fakeLipo,
  });
  assert.equal(lipoCalls.length, 2);
  assert.deepEqual(lipoCalls[0], {
    cmd: "lipo",
    args: ["-create", arm64Slice, x64Slice, "-output", universalServer],
  });
  assert.deepEqual(lipoCalls[1], {
    cmd: "lipo",
    args: [universalServer, "-verify_arch", ...UNIVERSAL_MACOS_ARCHES],
  });

  // Rejects non-Mach-O or missing binary before calling lipo.
  assert.throws(
    () => verifyUniversalBinary(notMachO, { exec: fakeLipo }),
    /not a valid Mach-O/u,
  );
  assert.throws(
    () =>
      embedBloodBinaries({
        resources,
        bloodSqlite: universalSqlite,
        exec: fakeLipo,
      }),
    /without yuki-server/u,
  );

  // Bundles both Universal yuki-server and libsqlite3.dylib into host/bin.
  lipoCalls.length = 0;
  const embedded = embedBloodBinaries({
    resources,
    bloodServer: universalServer,
    bloodSqlite: universalSqlite,
    verifyUniversal: true,
    exec: fakeLipo,
  });
  const layout = hostLayout(resources);
  assert.equal(embedded.bundled, true);
  assert.equal(embedded.bloodServer, layout.bloodServer);
  assert.equal(embedded.bloodSqlite, layout.bloodSqlite);
  assert.deepEqual(
    lipoCalls.map((c) => c.args),
    [
      [universalServer, "-verify_arch", "arm64", "x86_64"],
      [universalSqlite, "-verify_arch", "arm64", "x86_64"],
    ],
  );

  // Validation passes with verifyUniversal and rejects orphan libsqlite3.dylib.
  lipoCalls.length = 0;
  const checked = assertEmbeddedBloodBinaries(bundle, {
    requireBlood: true,
    verifyUniversal: true,
    exec: fakeLipo,
  });
  assert.equal(checked.bundled, true);
  assert.deepEqual(
    lipoCalls.map((c) => c.args),
    [
      [layout.bloodServer, "-verify_arch", "arm64", "x86_64"],
      [layout.bloodSqlite, "-verify_arch", "arm64", "x86_64"],
    ],
  );

  rmSync(layout.bloodServer);
  assert.throws(
    () => assertEmbeddedBloodBinaries(bundle),
    /without.*yuki-server/u,
  );
  rmSync(layout.bloodSqlite);
  assert.equal(assertEmbeddedBloodBinaries(bundle).bundled, false);
  assert.throws(
    () => assertEmbeddedBloodBinaries(bundle, { requireBlood: true }),
    /missing.*yuki-server/u,
  );

  // resolveBloodUniversalInputs enforces pairing & resolves paths.
  assert.deepEqual(resolveBloodUniversalInputs({}), {
    bloodServer: undefined,
    bloodSqlite: undefined,
  });
  assert.throws(
    () =>
      resolveBloodUniversalInputs({
        YUKI_BLOOD_UNIVERSAL_SQLITE: universalSqlite,
      }),
    /requires YUKI_BLOOD_UNIVERSAL_BIN/u,
  );
  assert.deepEqual(
    resolveBloodUniversalInputs({
      YUKI_BLOOD_UNIVERSAL_BIN: universalServer,
      YUKI_BLOOD_UNIVERSAL_SQLITE: universalSqlite,
    }),
    {
      bloodServer: resolve(universalServer),
      bloodSqlite: resolve(universalSqlite),
    },
  );
});

test("resignBundle signs yuki-server and libsqlite3.dylib with Hardened Runtime and ZERO JIT entitlements while keeping Node rollback runtime entitlements isolated", async (t) => {
  const { NODE_RUNTIME_ENTITLEMENTS, resignBundle } = await import(
    "./mac-release.mjs"
  );
  const dir = mkdtempSync(join(tmpdir(), "yuki-resign-blood-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const bundle = join(dir, "Yuki.app");
  const resources = join(bundle, "Contents", "Resources");
  const entDir = join(dir, "entitlements");
  mkdirSync(entDir, { recursive: true });

  const layout = hostLayout(resources);
  for (const [file, bytes] of [
    [layout.node("arm64"), MACH_O_64_LE],
    [layout.node("x64"), MACH_O_64_LE],
    [layout.bloodServer, MACH_O_FAT],
    [layout.bloodSqlite, MACH_O_FAT],
  ]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { mode: 0o555 });
  }

  const calls = [];
  const fakeExec = (cmd, ...args) => {
    calls.push({ cmd, args });
  };
  const devId = "Developer ID Application: Yuki Test (TEAM123456)";
  resignBundle({
    bundle,
    identity: devId,
    entitlementsDir: entDir,
    exec: fakeExec,
  });

  // 4 embedded Mach-O binaries + 1 outer Yuki.app bundle = 5 codesign invocations,
  // with outer bundle signed LAST (inside-out signing).
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1).args.at(-1), bundle);

  const byTarget = new Map(calls.map((c) => [c.args.at(-1), c.args]));

  // Both embedded Node 24 binaries retain NODE_RUNTIME_ENTITLEMENTS for rollback / worker use.
  for (const arch of ["arm64", "x64"]) {
    const nodeArgs = byTarget.get(layout.node(arch));
    assert.ok(nodeArgs, `expected codesign for node ${arch}`);
    assert.ok(nodeArgs.includes("--options") && nodeArgs.includes("runtime"));
    assert.ok(nodeArgs.includes("--timestamp"));
    const entIdx = nodeArgs.indexOf("--entitlements");
    assert.notEqual(entIdx, -1, `node ${arch} must keep Node entitlements`);
    const plist = readFileSync(nodeArgs[entIdx + 1], "utf8");
    assert.equal(plist, NODE_RUNTIME_ENTITLEMENTS);
  }

  // Native Blood yuki-server and libsqlite3.dylib MUST have Hardened Runtime + timestamp
  // and ZERO entitlements (no allow-jit, no allow-unsigned-executable-memory, no disable-library-validation)!
  for (const bloodTarget of [layout.bloodServer, layout.bloodSqlite]) {
    const bloodArgs = byTarget.get(bloodTarget);
    assert.ok(bloodArgs, `expected codesign for ${bloodTarget}`);
    assert.deepEqual(bloodArgs, [
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--sign",
      devId,
      bloodTarget,
    ]);
    assert.equal(
      bloodArgs.includes("--entitlements"),
      false,
      `${bloodTarget} must NOT receive JIT or disable-library-validation entitlements`,
    );
  }
});
