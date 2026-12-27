import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { hostLayout } from "./mac-desktop-host.mjs";
import {
  adhocConfig,
  resignBundle,
  resolveOptions,
  stage,
} from "./mac-release.mjs";

const root = resolve(import.meta.dirname, "..");

const version = "1.2.0";
const build = 2;
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const MACH_O_64_LE = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
const LINUX_ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);

test("ad hoc packages stage the requested version without enabling updates", async (t) => {
  for (const invalid of ["../1.0.0", "v1.0.0", "01.0.0", ""]) {
    assert.throws(() => adhocConfig(invalid, build));
  }
  assert.throws(() => adhocConfig(version, 0));
  const { config, zip } = adhocConfig("0.0.1", build);
  assert.equal(zip, "Yuki-0.0.1-universal-adhoc.zip");
  const dir = mkdtempSync(join(root, "apps/client/.adhoc-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const app = await stage(dir, commit, config);
  const staged = JSON.parse(readFileSync(join(app, "nsh.json"), "utf8"));
  assert.equal(staged.version, "0.0.1");
  assert.equal(staged.build, build);
  assert.equal(staged.updater, undefined);
  assert.doesNotMatch(
    readFileSync(join(app, "src/services/mac-release.ts"), "utf8"),
    new RegExp(commit, "u"),
  );
});

test("ad hoc options provide a valid temp dir for the Node runtime cache", () => {
  const fromRunner = resolveOptions(commit, {
    argv: ["node", "scripts/mac-release.mjs", "--adhoc"],
    env: { VERSION: "0.1.0", BUILD: "2", RUNNER_TEMP: "/tmp/runner-temp" },
  });
  assert.equal(fromRunner.temp, "/tmp/runner-temp");
  assert.equal(
    join(fromRunner.temp, "yuki-node-runtime"),
    "/tmp/runner-temp/yuki-node-runtime",
  );
  assert.equal(fromRunner.identity, undefined);
  assert.equal(fromRunner.key, undefined);
  assert.equal(fromRunner.zip, "Yuki-0.1.0-universal-adhoc.zip");

  const fallback = resolveOptions(commit, {
    argv: ["node", "scripts/mac-release.mjs", "--adhoc"],
    env: { VERSION: "0.1.0", BUILD: "2" },
  });
  assert.equal(fallback.temp, tmpdir());
});

test("ad hoc re-signing signs embedded Mach-O binaries inside-out before sealing Yuki.app", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-adhoc-sign-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const bundle = join(dir, "Yuki.app");
  const layout = hostLayout(join(bundle, "Contents", "Resources"));
  const armNode = layout.node("arm64");
  const x64Node = layout.node("x64");
  const addon = join(
    layout.runtime,
    "node_modules/.pnpm/@libsql+darwin-x64@0.5.29/node_modules/@libsql/darwin-x64/index.node",
  );
  const linuxAddon = join(
    layout.runtime,
    "node_modules/.pnpm/pi-tui/linux-platform.node",
  );

  for (const [file, bytes] of [
    [armNode, MACH_O_64_LE],
    [x64Node, MACH_O_64_LE],
    [addon, MACH_O_64_LE],
    [linuxAddon, LINUX_ELF],
    [layout.launcher, Buffer.from("#!/bin/sh\nexit 0\n")],
  ]) {
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, bytes);
  }
  chmodSync(addon, 0o555);
  symlinkSync(armNode, join(resolve(armNode, ".."), "node-symlink"));

  const calls = [];
  resignBundle({
    bundle,
    identity: undefined,
    exec: (cmd, ...args) => {
      calls.push([cmd, ...args]);
    },
  });

  assert.notEqual(lstatSync(addon).mode & 0o200, 0);
  assert.deepEqual(calls, [
    ["codesign", "--force", "--sign", "-", addon],
    ["codesign", "--force", "--sign", "-", armNode],
    ["codesign", "--force", "--sign", "-", x64Node],
    [
      "codesign",
      "--force",
      "--preserve-metadata=entitlements",
      "--sign",
      "-",
      bundle,
    ],
  ]);
});
