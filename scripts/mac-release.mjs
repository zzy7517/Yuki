#!/usr/bin/env node
// Build on the GitHub macOS runner. Publishing the result is a separate step.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { RELEASES, VERSION, installArchiveToCache } from "./nsh.mjs";
import { releaseConfig, stableVersion } from "./mac-release-config.mjs";
import { writeAssets } from "./client-assets.mjs";
import { assertEmbedded, embedDesktopHost } from "./mac-desktop-host.mjs";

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

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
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

function options(commit) {
  if (process.argv[2] === "--adhoc") {
    return adhocConfig(process.env.VERSION, Number(process.env.BUILD));
  }
  const temp = required("RUNNER_TEMP");
  const key = realpathSync(join(temp, "yuki.secret"));
  if (key.startsWith(root + sep)) {
    throw new Error("Keep the signing key outside the checkout");
  }
  const publicKey = readFileSync(join(temp, "yuki.pub"), "utf8").trim();
  if (publicKey === readFileSync(key, "utf8").trim()) {
    throw new Error("The public and private keys must be different");
  }
  const smoke = process.argv[2] === "--smoke";
  const identity = smoke ? undefined : required("YUKI_MAC_IDENTITY");
  if (identity && !identity.startsWith("Developer ID Application: ")) {
    throw new Error("Use a Developer ID Application identity");
  }
  return {
    temp,
    key,
    identity,
    smoke,
    ...releaseConfig({
      version: process.env.VERSION,
      build: Number(process.env.BUILD),
      commit,
      repository: process.env.YUKI_MAC_RELEASE_REPO,
      publicKey,
    }),
  };
}

async function main() {
  if (process.platform !== "darwin") {
    throw new Error("Build and notarize on a Mac");
  }
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  if (git("status", "--porcelain")) {
    throw new Error("Use a clean release checkout");
  }
  const commit = git("rev-parse", "HEAD");
  const { tag, assets, config, archives, zip, identity, temp, key, smoke } =
    options(commit);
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
    await embedDesktopHost({
      root,
      bundle,
      cacheDir: join(temp, "yuki-node-runtime"),
    });
    assertEmbedded(bundle);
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
    }
    run("codesign", "--verify", "--deep", "--strict", bundle);
    // nsh made archives before stapling. Only ship the stapled bytes.
    const dist = join(dir, "release");
    mkdirSync(dist);
    run("ditto", "-c", "-k", "--keepParent", bundle, join(dist, zip));
    if (!key) {
      if (git("rev-parse", "HEAD") !== commit || git("status", "--porcelain")) {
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
    if (git("rev-parse", "HEAD") !== commit || git("status", "--porcelain")) {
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
