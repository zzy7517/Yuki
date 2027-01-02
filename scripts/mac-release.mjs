#!/usr/bin/env node
// Build on the GitHub macOS runner. Publishing the result is a separate step.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { RELEASES, VERSION, installArchiveToCache } from "./nsh.mjs";
import { releaseConfig, stableVersion } from "./mac-release-config.mjs";
import { cleanCheckoutHead } from "./release-checkout.mjs";
import { writeAssets } from "./client-assets.mjs";
import {
  assertEmbedded,
  assertEmbeddedRemoteBins,
  checkHostEntry,
  embedDesktopHost,
  findMachOBinaries,
  hostLayout,
  refreshRemoteBinsManifest,
} from "./mac-desktop-host.mjs";

const root = resolve(import.meta.dirname, "..");

function run(command, ...args) {
  execFileSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
}

// The prebuilt CLI ships a runner for its own architecture. Use both pinned
// distributions so a missing Rust target never changes what we sign.
function universalTools(dir) {
  const runtime = join(dir, "runtime");
  const runner = join("macos", "nsh-macos-app");
  const bins = {};
  const inputs = ["arm64", "x64"].map((arch) => {
    const release = RELEASES[`darwin-${arch}`];
    const archivePath = join(dir, release.archive);
    run(
      "curl",
      "-fsSL",
      "--proto",
      "=https",
      "--retry",
      "3",
      "-o",
      archivePath,
      `https://github.com/longbridge/nsh/releases/download/v${VERSION}/${release.archive}`,
    );
    const toolsDir = join(dir, arch);
    bins[arch] = installArchiveToCache({ toolsDir, archivePath, release });
    return join(toolsDir, `nsh-v${VERSION}`, "nsh", "runtime", runner);
  });
  mkdirSync(join(runtime, "macos"), { recursive: true });
  const binary = join(runtime, runner);
  run("lipo", "-create", ...inputs, "-output", binary);
  run("lipo", binary, "-verify_arch", "arm64", "x86_64");
  return (...args) =>
    execFileSync(bins[process.arch], args, {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, NSH_RUNTIME: runtime },
    });
}

export async function stage(dir, commit, config) {
  const app = join(dir, "apps/client");
  const tar = join(dir, "source.tar");
  run("git", "archive", "-o", tar, commit, "apps/client");
  run("tar", "-xf", tar, "-C", dir);
  symlinkSync(
    join(root, "apps/client/node_modules"),
    join(app, "node_modules"),
    "dir",
  );
  const file = join(app, "nsh.json");
  const original = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...original, ...config }));
  if (config.updater) {
    writeFileSync(
      join(app, "src/services/mac-release.ts"),
      `export const macCommit = "${commit}";\n`,
    );
  }
  await writeAssets(dir);
  return app;
}

export function adhocConfig(version, build) {
  if (
    typeof version !== "string" ||
    !stableVersion.test(version) ||
    !Number.isSafeInteger(build) ||
    build < 1 ||
    build > 2_147_483_647
  ) {
    throw new Error("Expected a stable version and positive build number");
  }
  return {
    config: { version, build },
    zip: `Yuki-${version}-universal-adhoc.zip`,
  };
}

/** Hardened Runtime entitlements required by the embedded Node 24 binaries. */
export const NODE_RUNTIME_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>
`;

function ensureOwnerWritable(filePath) {
  const mode = lstatSync(filePath).mode & 0o777;
  if ((mode & 0o200) === 0) {
    chmodSync(filePath, mode | 0o200);
  }
}

/**
 * Resolve optional prebuilt Universal (`arm64` + `x86_64`) Blood server, SQLite,
 * and OpenSSL 3 (`libcrypto.3.dylib` + `libssl.3.dylib`) artifacts from the
 * environment for `Yuki.app/Contents/Resources/host/bin/`.
 */
export function resolveBloodUniversalInputs(env = process.env) {
  const rawBin = env.YUKI_BLOOD_UNIVERSAL_BIN?.trim();
  const rawSqlite = env.YUKI_BLOOD_UNIVERSAL_SQLITE?.trim();
  const rawCrypto = env.YUKI_BLOOD_UNIVERSAL_CRYPTO?.trim();
  const rawSsl = env.YUKI_BLOOD_UNIVERSAL_SSL?.trim();
  const bloodServer = rawBin ? resolve(rawBin) : undefined;
  const bloodSqlite = rawSqlite ? resolve(rawSqlite) : undefined;
  const bloodCrypto = rawCrypto ? resolve(rawCrypto) : undefined;
  const bloodSsl = rawSsl ? resolve(rawSsl) : undefined;
  if ((bloodSqlite || bloodCrypto || bloodSsl) && !bloodServer) {
    throw new Error(
      "YUKI_BLOOD_UNIVERSAL_{SQLITE,CRYPTO,SSL} requires YUKI_BLOOD_UNIVERSAL_BIN",
    );
  }
  if ((bloodCrypto && !bloodSsl) || (!bloodCrypto && bloodSsl)) {
    throw new Error(
      "YUKI_BLOOD_UNIVERSAL_CRYPTO and YUKI_BLOOD_UNIVERSAL_SSL must be set together",
    );
  }
  return { bloodServer, bloodSqlite, bloodCrypto, bloodSsl };
}

/**
 * Resolve optional prebuilt cross-platform remote Blood `yuki-server` binaries
 * directory (`<dir>/<triple>/yuki-server`) for `Yuki.app/Contents/Resources/host/remote-bins/`.
 */
export function resolveRemoteBinsInput(env = process.env) {
  const rawDir = env.YUKI_REMOTE_BINS_DIR?.trim();
  return rawDir ? resolve(rawDir) : undefined;
}

/**
 * Resolve optional prebuilt LodyAI adapters directory (`<dir>/<runtime>/`)
 * for `Yuki.app/Contents/Resources/host/adapters/`.
 */
export function resolveAdaptersInput(env = process.env) {
  const rawDir = env.YUKI_ADAPTERS_DIR?.trim();
  return rawDir ? resolve(rawDir) : undefined;
}

/**
 * Re-sign `Yuki.app` from the inside out after embedding Node, `@yuki/host`,
 * and optional Universal Blood binaries (`host/bin/yuki-server`,
 * `host/bin/libsqlite3.dylib`), preserving any entitlements `nsh package`
 * attached to the outer app bundle.
 *
 * Security invariant (S5 §5.3): `NODE_RUNTIME_ENTITLEMENTS` (JIT / unsigned
 * executable memory / disable-library-validation) is STRICTLY scoped to
 * `host/node/{arm64,x64}/bin/node`. Native AOT `yuki-server` and
 * `libsqlite3.dylib` are signed with Hardened Runtime (`--options runtime
 * --timestamp`) and ZERO JIT or library-validation relaxation entitlements.
 */
export function resignBundle({
  bundle,
  identity,
  entitlementsDir,
  exec = run,
}) {
  const resources = join(bundle, "Contents", "Resources");
  const layout = hostLayout(resources);
  const nodeBinaries = new Set([layout.node("arm64"), layout.node("x64")]);
  const zeroJitBloodBinaries = new Set([
    layout.bloodServer,
    layout.bloodSqlite,
    layout.bloodCrypto,
    layout.bloodSsl,
  ]);
  const embedded = findMachOBinaries(resources);
  if (embedded.length === 0) {
    throw new Error(`No embedded Mach-O binaries found under ${resources}`);
  }

  const signIdentity = identity ?? "-";
  let nodeEntitlementsPath;
  if (identity) {
    if (!entitlementsDir) {
      throw new Error("Missing entitlementsDir for Developer ID re-signing");
    }
    nodeEntitlementsPath = join(entitlementsDir, "node-entitlements.plist");
    writeFileSync(nodeEntitlementsPath, NODE_RUNTIME_ENTITLEMENTS);
  }

  for (const binary of embedded) {
    ensureOwnerWritable(binary);
    const args = ["--force"];
    if (identity) {
      args.push("--options", "runtime", "--timestamp");
      if (nodeBinaries.has(binary) && !zeroJitBloodBinaries.has(binary)) {
        args.push("--entitlements", nodeEntitlementsPath);
      }
    }
    args.push("--sign", signIdentity, binary);
    exec("codesign", ...args);
  }

  // `codesign` mutates packaged `darwin-*` Mach-O payloads inside
  // `host/remote-bins/`. Refresh `manifest.json` SHA-256 & byte sizes BEFORE
  // sealing the outer `Yuki.app` bundle so both `CodeResources` and runtime
  // `ssh_bin_try_packaged()` integrity checks match the signed bytes.
  if (existsSync(layout.remoteBins)) {
    refreshRemoteBinsManifest(layout.host);
  }

  const bundleArgs = ["--force"];
  if (identity) {
    bundleArgs.push("--options", "runtime", "--timestamp");
  }
  bundleArgs.push(
    "--preserve-metadata=entitlements",
    "--sign",
    signIdentity,
    bundle,
  );
  exec("codesign", ...bundleArgs);
}

export function resolveOptions(
  commit,
  { argv = process.argv, env = process.env } = {},
) {
  const req = (name) => {
    const value = env[name]?.trim();
    if (!value) {
      throw new Error(`Missing ${name}`);
    }
    return value;
  };
  if (argv[2] === "--adhoc") {
    return {
      temp: env.RUNNER_TEMP?.trim() || tmpdir(),
      ...adhocConfig(env.VERSION, Number(env.BUILD)),
    };
  }
  const temp = req("RUNNER_TEMP");
  const key = realpathSync(join(temp, "yuki.secret"));
  if (key.startsWith(root + sep)) {
    throw new Error("Keep the signing key outside the checkout");
  }
  const publicKey = readFileSync(join(temp, "yuki.pub"), "utf8").trim();
  if (publicKey === readFileSync(key, "utf8").trim()) {
    throw new Error("The public and private keys must be different");
  }
  const smoke = argv[2] === "--smoke";
  const identity = smoke ? undefined : req("YUKI_MAC_IDENTITY");
  if (identity && !identity.startsWith("Developer ID Application: ")) {
    throw new Error("Use a Developer ID Application identity");
  }
  return {
    temp,
    key,
    identity,
    smoke,
    ...releaseConfig({
      version: env.VERSION,
      build: Number(env.BUILD),
      commit,
      repository: env.YUKI_MAC_RELEASE_REPO,
      publicKey,
    }),
  };
}

async function main() {
  if (process.platform !== "darwin") {
    throw new Error("Build and notarize on a Mac");
  }
  const commit = cleanCheckoutHead(root);
  if (commit === null) {
    throw new Error("Use a clean release checkout");
  }
  const { tag, assets, config, archives, zip, identity, temp, key, smoke } =
    resolveOptions(commit);
  const out = join(root, "apps/client/dist-macos");
  mkdirSync(out, { recursive: true });
  const dir = mkdtempSync(join(out, ".stage-"));
  try {
    const entry = await stage(dir, commit, config);
    const nsh = universalTools(dir);
    const build = join(dir, "build");
    const bundle = join(build, "Yuki.app");
    nsh(
      "package",
      join(entry, "App.tsx"),
      "--target",
      "macos",
      "--arch",
      "universal",
      "--sign",
      identity ?? "-",
      "--out",
      build,
    );
    run(
      "lipo",
      join(bundle, "Contents/MacOS/Yuki"),
      "-verify_arch",
      "arm64",
      "x86_64",
    );
    const { bloodServer, bloodSqlite, bloodCrypto, bloodSsl } =
      resolveBloodUniversalInputs();
    const remoteBinsDir = resolveRemoteBinsInput();
    const adaptersDir = resolveAdaptersInput();
    const runArray = (cmd, args) => run(cmd, ...args);
    await embedDesktopHost({
      root,
      bundle,
      cacheDir: join(temp, "yuki-node-runtime"),
      bloodServer,
      bloodSqlite,
      bloodCrypto,
      bloodSsl,
      remoteBinsDir,
      adaptersDir,
      verifyUniversal: true,
      exec: runArray,
    });
    const layout = assertEmbedded(bundle, {
      verifyUniversal: true,
      requireRemoteBins: Boolean(remoteBinsDir),
      requireAdapters: Boolean(adaptersDir),
      exec: runArray,
    });
    resignBundle({ bundle, identity, entitlementsDir: dir });
    run("codesign", "--verify", "--deep", "--strict", bundle);
    assertEmbeddedRemoteBins(layout.host, {
      requireRemoteBins: Boolean(remoteBinsDir),
    });
    checkHostEntry(layout.node(process.arch), layout.runtime, dir, {
      expectBloodServer: Boolean(bloodServer),
    });
    if (identity) {
      const submission = join(dir, "Yuki.zip");
      run("ditto", "-c", "-k", "--keepParent", bundle, submission);
      run(
        "xcrun",
        "notarytool",
        "submit",
        submission,
        "--keychain-profile",
        "yuki",
        "--keychain",
        join(temp, "yuki.keychain-db"),
        "--wait",
      );
      run("xcrun", "stapler", "staple", bundle);
      run("xcrun", "stapler", "validate", bundle);
      run("codesign", "--verify", "--deep", "--strict", bundle);
    }
    // nsh made archives before stapling. Only ship the stapled bytes.
    const dist = join(dir, "release");
    mkdirSync(dist);
    run("ditto", "-c", "-k", "--keepParent", bundle, join(dist, zip));
    if (!key) {
      if (cleanCheckoutHead(root) !== commit) {
        throw new Error("Checkout changed while packaging");
      }
      renameSync(join(dist, zip), join(out, zip));
      return;
    }
    const files = archives.map(({ name }) => join(dist, name));
    run("tar", "-czf", files[0], "-C", build, "Yuki.app");
    copyFileSync(files[0], files[1]);
    nsh(
      "update-manifest",
      "--entry",
      entry,
      "--key",
      key,
      "--base-url",
      assets,
      "--out",
      dist,
      ...files,
    );
    if (cleanCheckoutHead(root) !== commit) {
      throw new Error("Checkout changed while packaging");
    }
    if (smoke) {
      console.log("Test package verified. Discarding the ad hoc build.");
      return;
    }
    renameSync(dist, join(out, tag));
    console.log(`Signed release ready at ${join(out, tag)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
