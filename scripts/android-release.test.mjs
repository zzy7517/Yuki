import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import {
  ANDROID_RUNTIME,
  androidConfig,
  findBuildTool,
  packageArgs,
  signingOptions,
  stage,
  verifyRuntimeDir,
} from "./android-release.mjs";

const root = resolve(import.meta.dirname, "..");
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();

test("release preflight rejects untracked sources hidden by git status", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-release-checkout-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", args, { cwd: dir, env });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Tests");
  git("config", "user.email", "tests@example.invalid");
  git("config", "status.showUntrackedFiles", "no");
  writeFileSync(join(dir, ".gitignore"), "*.tmp\n");
  git("add", ".gitignore");
  git("commit", "-qm", "Base");

  // Point the real CLI at the fixture. Invalid version data stops a clean build before staging.
  const preflight = () =>
    execFileSync(
      process.execPath,
      [join(import.meta.dirname, "android-release.mjs"), "--debug"],
      {
        stdio: "pipe",
        env: {
          ...env,
          GIT_DIR: join(dir, ".git"),
          GIT_WORK_TREE: dir,
          VERSION: "invalid",
          BUILD: "0",
        },
      },
    );
  writeFileSync(join(dir, "ignored.tmp"), "output");
  assert.throws(preflight, /Expected a stable version/u);
  writeFileSync(join(dir, "untracked.ts"), "draft");
  assert.throws(preflight, /Use a clean release checkout/u);
});

test("androidConfig validates stable version, build number and ABIs", () => {
  for (const invalid of ["../1.0.0", "v1.0.0", "01.0.0", "1.0.0-beta", ""]) {
    assert.throws(() => androidConfig(invalid, 1));
  }
  for (const badBuild of [0, -1, 1.5, 2_147_483_648, Number.NaN]) {
    assert.throws(() => androidConfig("1.2.3", badBuild));
  }
  assert.throws(() => androidConfig("1.2.3", 1, { abis: "mips64" }));
  assert.throws(() =>
    androidConfig("1.2.3", 1, { abis: "arm64-v8a,arm64-v8a" }),
  );

  const release = androidConfig("1.2.3", 42);
  assert.deepEqual(release.config, { version: "1.2.3", build: 42 });
  assert.equal(release.apk, "Yuki-1.2.3-android.apk");
  assert.equal(release.abis, undefined);

  const singleAbi = androidConfig("1.2.3", 42, {
    abis: "arm64-v8a",
    debug: true,
  });
  assert.equal(singleAbi.apk, "Yuki-1.2.3-android-debug.apk");
  assert.deepEqual(singleAbi.abis, ["arm64-v8a"]);
});

test("signingOptions fails closed when release credentials are missing or inside checkout", (t) => {
  const outside = mkdtempSync(join(tmpdir(), "yuki-android-key-"));
  t.after(() => {
    rmSync(outside, { recursive: true, force: true });
  });
  const outsideKey = join(outside, "release.p12");
  writeFileSync(outsideKey, "fake-p12");

  const inside = mkdtempSync(join(root, "apps/client/.android-key-"));
  t.after(() => {
    rmSync(inside, { recursive: true, force: true });
  });
  const insideKey = join(inside, "release.p12");
  writeFileSync(insideKey, "fake-p12");

  assert.equal(signingOptions({}, root, { debug: true }), null);

  assert.throws(
    () =>
      signingOptions(
        { ANDROID_KEY_ALIAS: "yuki", NSH_KEYSTORE_PASSWORD: "secret" },
        root,
      ),
    /ANDROID_KEYSTORE_PATH/u,
  );
  assert.throws(
    () =>
      signingOptions(
        { ANDROID_KEYSTORE_PATH: outsideKey, NSH_KEYSTORE_PASSWORD: "secret" },
        root,
      ),
    /ANDROID_KEY_ALIAS/u,
  );
  assert.throws(
    () =>
      signingOptions(
        { ANDROID_KEYSTORE_PATH: outsideKey, ANDROID_KEY_ALIAS: "yuki" },
        root,
      ),
    /NSH_KEYSTORE_PASSWORD/u,
  );
  assert.throws(
    () =>
      signingOptions(
        {
          ANDROID_KEYSTORE_PATH: join(outside, "missing.p12"),
          ANDROID_KEY_ALIAS: "yuki",
          NSH_KEYSTORE_PASSWORD: "secret",
        },
        root,
      ),
    /not found/u,
  );
  assert.throws(
    () =>
      signingOptions(
        {
          ANDROID_KEYSTORE_PATH: insideKey,
          ANDROID_KEY_ALIAS: "yuki",
          NSH_KEYSTORE_PASSWORD: "secret",
        },
        root,
      ),
    /outside the checkout/u,
  );

  const ok = signingOptions(
    {
      ANDROID_KEYSTORE_PATH: outsideKey,
      ANDROID_KEY_ALIAS: "yuki",
      ANDROID_KEYSTORE_PASSWORD: "secret-password",
    },
    root,
  );
  assert.equal(ok.alias, "yuki");
  assert.equal(ok.password, "secret-password");
  assert.ok(ok.keystore.endsWith("release.p12"));
});

test("packageArgs passes target, keystore and alias without leaking password on CLI", () => {
  const args = packageArgs({
    entry: "/tmp/stage/apps/client",
    out: "/tmp/stage/build",
    abis: ["arm64-v8a"],
    signing: {
      keystore: "/tmp/keys/yuki.p12",
      alias: "yuki",
      password: "super-secret-value",
    },
  });
  assert.deepEqual(args, [
    "package",
    "/tmp/stage/apps/client/App.tsx",
    "--target",
    "android",
    "--out",
    "/tmp/stage/build",
    "--abi",
    "arm64-v8a",
    "--keystore",
    "/tmp/keys/yuki.p12",
    "--key-alias",
    "yuki",
  ]);
  assert.ok(!args.includes("super-secret-value"));
  assert.ok(!args.includes("--keystore-password"));
});

test("stage exports client with requested Android version, build and generated icon", async (t) => {
  const dir = mkdtempSync(join(root, "apps/client/.android-stage-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const { config } = androidConfig("2.3.4", 17);
  const app = await stage(dir, commit, config);
  const staged = JSON.parse(readFileSync(join(app, "nsh.json"), "utf8"));
  assert.equal(staged.version, "2.3.4");
  assert.equal(staged.build, 17);
  assert.equal(staged.android?.usesCleartextTraffic, true);
  assert.equal(staged.icon?.android, "assets/Yuki-Logo.png");
  assert.equal(staged.updater, undefined);
  assert.ok(existsSync(join(app, "assets/Yuki-Logo.png")));
  assert.ok(existsSync(join(app, "assets/qr-decoder.txt")));
});

test("verifyRuntimeDir and findBuildTool check runtime layout and pick newest build-tools", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-android-runtime-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  assert.match(ANDROID_RUNTIME.sha256, /^[0-9a-f]{64}$/u);
  assert.throws(() => verifyRuntimeDir(dir), /classes\.dex/u);
  mkdirSync(join(dir, "android", "release"), { recursive: true });
  writeFileSync(join(dir, "android", "release", "classes.dex"), "dex");
  assert.equal(verifyRuntimeDir(dir), dir);

  const sdk = join(dir, "sdk");
  mkdirSync(join(sdk, "build-tools", "9.0.0"), { recursive: true });
  mkdirSync(join(sdk, "build-tools", "35.0.1"), { recursive: true });
  mkdirSync(join(sdk, "build-tools", "34.0.0"), { recursive: true });
  writeFileSync(join(sdk, "build-tools", "9.0.0", "apksigner"), "");
  writeFileSync(join(sdk, "build-tools", "35.0.1", "apksigner"), "");
  writeFileSync(join(sdk, "build-tools", "34.0.0", "apksigner"), "");
  assert.equal(
    findBuildTool(sdk, "apksigner"),
    join(sdk, "build-tools", "35.0.1", "apksigner"),
  );
});
