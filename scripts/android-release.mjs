#!/usr/bin/env node
// Build an Android APK on CI (or locally with Android SDK + JDK).
// Publishing the result to GitHub Releases is a separate step.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { writeAssets } from "./client-assets.mjs";
import { stableVersion } from "./mac-release-config.mjs";
import { cleanCheckoutHead } from "./release-checkout.mjs";
import {
  installArchiveToCache,
  isPinnedArchive,
  RELEASES,
  VERSION,
} from "./nsh.mjs";

const root = resolve(import.meta.dirname, "..");

/** Prebuilt Android runtime archive published with the pinned nsh version. */
export const ANDROID_RUNTIME = {
  archive: "nsh-android.tar.gz",
  sha256: "4684cd0e68c5d2620d7906829942a6c2854c7e9c6095bf5af72810ef7eb69fec",
};

const VALID_ABIS = new Set(["arm64-v8a", "armeabi-v7a", "x86_64"]);

function run(command, ...args) {
  execFileSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
}

export function parseAbis(raw) {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const list = (Array.isArray(raw) ? raw : String(raw).split(","))
    .map((item) => item.trim())
    .filter(Boolean);
  if (list.length === 0) {
    return undefined;
  }
  const seen = new Set();
  for (const abi of list) {
    if (!VALID_ABIS.has(abi)) {
      throw new Error(`Unsupported Android ABI: ${abi}`);
    }
    if (seen.has(abi)) {
      throw new Error(`Duplicate Android ABI: ${abi}`);
    }
    seen.add(abi);
  }
  return list;
}

export function androidConfig(version, build, { abis, debug = false } = {}) {
  if (
    typeof version !== "string" ||
    !stableVersion.test(version) ||
    !Number.isSafeInteger(build) ||
    build < 1 ||
    build > 2_147_483_647
  ) {
    throw new Error("Expected a stable version and positive build number");
  }
  const parsedAbis = parseAbis(abis);
  return {
    config: { version, build },
    apk: debug
      ? `Yuki-${version}-android-debug.apk`
      : `Yuki-${version}-android.apk`,
    abis: parsedAbis,
    debug,
  };
}

export function signingOptions(env, repoRoot, { debug = false } = {}) {
  if (debug) {
    return null;
  }
  const keystoreRaw = env.ANDROID_KEYSTORE_PATH?.trim();
  const alias = env.ANDROID_KEY_ALIAS?.trim();
  const password = (
    env.NSH_KEYSTORE_PASSWORD ?? env.ANDROID_KEYSTORE_PASSWORD
  )?.trim();
  if (!keystoreRaw) {
    throw new Error("Missing ANDROID_KEYSTORE_PATH");
  }
  if (!alias) {
    throw new Error("Missing ANDROID_KEY_ALIAS");
  }
  if (!password) {
    throw new Error("Missing NSH_KEYSTORE_PASSWORD");
  }
  if (!existsSync(keystoreRaw)) {
    throw new Error(`Android keystore not found: ${keystoreRaw}`);
  }
  const keystore = realpathSync(keystoreRaw);
  const resolvedRoot = realpathSync(repoRoot);
  if (keystore === resolvedRoot || keystore.startsWith(resolvedRoot + sep)) {
    throw new Error("Keep the Android signing keystore outside the checkout");
  }
  return { keystore, alias, password };
}

export function packageArgs({ entry, out, abis, signing }) {
  const args = [
    "package",
    join(entry, "App.tsx"),
    "--target",
    "android",
    "--out",
    out,
  ];
  if (abis && abis.length > 0) {
    args.push("--abi", abis.join(","));
  }
  if (signing) {
    args.push("--keystore", signing.keystore, "--key-alias", signing.alias);
  }
  return args;
}

export function verifyRuntimeDir(runtimeRoot) {
  const dex = join(runtimeRoot, "android", "release", "classes.dex");
  if (!existsSync(dex)) {
    throw new Error(`Android runtime is missing ${dex}`);
  }
  return runtimeRoot;
}

function compareVersions(a, b) {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return a.localeCompare(b);
}

export function findBuildTool(sdkRoot, name) {
  if (!sdkRoot) {
    return undefined;
  }
  const buildToolsDir = join(sdkRoot, "build-tools");
  if (!existsSync(buildToolsDir)) {
    return undefined;
  }
  const versions = readdirSync(buildToolsDir).sort(compareVersions);
  for (let i = versions.length - 1; i >= 0; i--) {
    const candidate = join(buildToolsDir, versions[i], name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function downloadReleaseArchive(archive, dest) {
  run(
    "curl",
    "-fsSL",
    "--proto",
    "=https",
    "--retry",
    "3",
    "-o",
    dest,
    `https://github.com/longbridge/nsh/releases/download/v${VERSION}/${archive}`,
  );
}

// Fetch and verify both the host nsh CLI and the pinned Android runtime so
// packaging never cross-compiles or trusts unverified archives.
function androidTools(dir) {
  const hostKey = `${process.platform}-${process.arch}`;
  const hostRelease = RELEASES[hostKey];
  if (!hostRelease) {
    throw new Error(`No pinned nsh CLI for ${hostKey}`);
  }
  const cliArchive = join(dir, hostRelease.archive);
  downloadReleaseArchive(hostRelease.archive, cliArchive);
  const nshBin = installArchiveToCache({
    toolsDir: join(dir, "cli"),
    archivePath: cliArchive,
    release: hostRelease,
  });

  const runtimeArchive = join(dir, ANDROID_RUNTIME.archive);
  downloadReleaseArchive(ANDROID_RUNTIME.archive, runtimeArchive);
  if (!isPinnedArchive(runtimeArchive, ANDROID_RUNTIME)) {
    throw new Error(
      `${ANDROID_RUNTIME.archive} checksum does not match pinned nsh ${VERSION}`,
    );
  }
  const runtimeStage = join(dir, "android-runtime");
  mkdirSync(runtimeStage, { recursive: true });
  run("tar", "-xzf", runtimeArchive, "-C", runtimeStage);
  rmSync(runtimeArchive, { force: true });
  const runtimeRoot = verifyRuntimeDir(join(runtimeStage, "nsh", "runtime"));

  return (args, signing) =>
    execFileSync(nshBin, args, {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        NSH_RUNTIME: runtimeRoot,
        ...(signing ? { NSH_KEYSTORE_PASSWORD: signing.password } : {}),
      },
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
  await writeAssets(dir);
  return app;
}

async function main() {
  const debug = process.argv.includes("--debug");
  const commit = cleanCheckoutHead(root);
  if (commit === null) {
    throw new Error("Use a clean release checkout");
  }
  const { config, apk, abis } = androidConfig(
    process.env.VERSION,
    Number(process.env.BUILD),
    { abis: process.env.ANDROID_ABIS, debug },
  );
  const signing = signingOptions(process.env, root, { debug });
  const out = join(root, "apps/client/dist-android");
  mkdirSync(out, { recursive: true });
  const dir = mkdtempSync(join(out, ".stage-"));
  try {
    const entry = await stage(dir, commit, config);
    const nsh = androidTools(dir);
    const build = join(dir, "build");
    mkdirSync(build, { recursive: true });
    nsh(packageArgs({ entry, out: build, abis, signing }), signing);
    const builtApk = join(build, "Yuki.apk");
    if (!existsSync(builtApk) || statSync(builtApk).size === 0) {
      throw new Error(`Expected non-empty APK at ${builtApk}`);
    }
    const sdkRoot = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
    const apksigner = findBuildTool(
      sdkRoot,
      process.platform === "win32" ? "apksigner.bat" : "apksigner",
    );
    if (apksigner) {
      run(apksigner, "verify", "--print-certs", builtApk);
    }
    if (cleanCheckoutHead(root) !== commit) {
      throw new Error("Checkout changed while packaging");
    }
    const dest = join(out, apk);
    renameSync(builtApk, dest);
    const sha256 = createHash("sha256")
      .update(readFileSync(dest))
      .digest("hex");
    console.log(`Android APK ready at ${dest} (sha256:${sha256})`);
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
