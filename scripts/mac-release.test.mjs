import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { releaseConfig } from "./mac-release-config.mjs";
import { stage } from "./mac-release.mjs";

const root = resolve(import.meta.dirname, "..");
const repository = "example/yuki-downloads";
const version = "1.2.0";
const build = 2;
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();

test("require a GitHub repository, stable version, commit and signing key", () => {
  for (const invalid of [
    { repository: undefined, feed: "https://example.invalid/releases" },
    { repository: "a/.." },
    { repository: "example/name?token" },
    { repository: "https://example.invalid" },
    { version: "0.2.0-rc.1" },
    { build: 0 },
    { commit: "main" },
    { publicKey: "" },
  ]) {
    assert.throws(() =>
      releaseConfig({
        version,
        build,
        repository,
        commit,
        publicKey: "key",
        ...invalid,
      }),
    );
  }
});

test("pin GitHub assets to the source commit", () => {
  const { config, assets } = releaseConfig({
    version,
    build,
    commit,
    repository,
    publicKey: "key",
  });
  assert.deepEqual(config.updater, { github: repository, publicKey: "key" });
  assert.equal(
    assets,
    `https://github.com/${repository}/releases/download/v${version}-${commit}`,
  );
});

test("nsh stages a release and signs the exact platform paths, refusing a different key", async () => {
  const tools = join(root, ".tools");
  mkdirSync(tools, { recursive: true });
  const dir = mkdtempSync(join(tools, "mac-release-test-"));
  const nsh = (...args) =>
    execFileSync(process.execPath, ["scripts/nsh.mjs", ...args], {
      cwd: root,
      stdio: "pipe",
    });
  try {
    const key = join(dir, "test");
    nsh("keygen", key);
    const { config, tag, assets } = releaseConfig({
      version,
      build,
      repository,
      commit,
      publicKey: readFileSync(`${key}.pub`, "utf8"),
    });
    const app = await stage(dir, commit, config);
    const json = JSON.parse(readFileSync(join(app, "nsh.json"), "utf8"));
    assert.equal(json.updater.github, repository);
    assert.equal(json.build, build);
    assert.ok(
      readFileSync(join(app, "src/services/mac-release.ts"), "utf8").includes(
        commit,
      ),
    );
    const files = ["aarch64", "x86_64"].map((arch) => {
      const archive = join(dir, `Yuki-${version}-macos-${arch}.tar.gz`);
      writeFileSync(archive, "test archive");
      return archive;
    });
    const sign = (secret) =>
      nsh(
        "update-manifest",
        "--entry",
        app,
        "--key",
        secret,
        "--base-url",
        assets,
        "--out",
        dir,
        ...files,
      );
    sign(`${key}.secret`);
    const manifest = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
    assert.equal(manifest.version, version);
    assert.equal(tag, `v${version}-${commit}`);
    for (const arch of ["aarch64", "x86_64"]) {
      assert.equal(
        manifest.platforms[`macos-${arch}`].url,
        `https://github.com/${repository}/releases/download/${tag}/Yuki-${version}-macos-${arch}.tar.gz`,
      );
    }
    assert.ok(readFileSync(join(dir, "latest.json.sig"), "utf8").trim());
    nsh("keygen", `${key}-other`);
    assert.throws(() => sign(`${key}-other.secret`), /not the key/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
