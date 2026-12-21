import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { adhocConfig, stage } from "./mac-release.mjs";

const root = resolve(import.meta.dirname, "..");

const version = "1.2.0";
const build = 2;
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();

test("ad hoc packages stage the requested version without enabling updates", async (t) => {
  for (const invalid of ["../1.0.0", "v1.0.0", "01.0.0", ""]) {
    assert.throws(() => adhocConfig(invalid, build));
  }
  assert.throws(() => adhocConfig(version, 0));
  const { config, zip } = adhocConfig("0.0.1", build);
  assert.equal(zip, "Yuki-0.0.1-universal-adhoc.zip");
  const dir = mkdtempSync(join(root, "apps/client/.adhoc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
