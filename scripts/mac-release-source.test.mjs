import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "mac-release-source.mjs");

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "mac-source-"));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  git("commit", "--allow-empty", "-qm", "release");
  const commit = git("rev-parse", "HEAD");
  git("tag", "v1.2.3");
  git("tag", "-a", "v1.2.4", "-m", "annotated");
  git("commit", "--allow-empty", "-qm", "later");
  const main = git("rev-parse", "HEAD");
  const resolve = (ref, sha = commit, event = "push") =>
    execFileSync(process.execPath, [script], {
      cwd,
      stdio: "pipe",
      encoding: "utf8",
      env: {
        ...env,
        GITHUB_REF: ref,
        GITHUB_SHA: sha,
        GITHUB_EVENT_NAME: event,
      },
    }).trim();
  return { git, commit, main, resolve };
}

test("use the tag's commit even after main advances, including annotated tags", (t) => {
  const { git, commit, resolve } = fixture(t);
  assert.equal(resolve("refs/tags/v1.2.3"), `version=1.2.3\ncommit=${commit}`);
  assert.equal(
    resolve("refs/tags/v1.2.4", git("rev-parse", "v1.2.4")),
    `version=1.2.4\ncommit=${commit}`,
  );
});

test("reject malformed, removed, moved and unmerged tags", (t) => {
  const { git, commit, main, resolve } = fixture(t);
  for (const ref of [
    "refs/heads/main",
    "refs/tags/v1.0",
    "refs/tags/v1.0.1-beta",
    "refs/tags/v01.2.3",
    "refs/tags/1.2.3",
  ]) {
    assert.throws(() => resolve(ref), /Expected a stable release tag/u);
  }
  assert.throws(() => resolve("refs/tags/v1.2.3", main), /tag changed/u);
  git("tag", "-d", "v1.2.3");
  assert.throws(() => resolve("refs/tags/v1.2.3"), /rev-parse/u);
  git("checkout", "-q", "--detach", commit);
  git("commit", "--allow-empty", "-qm", "outside main");
  git("tag", "v1.2.5");
  const other = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  assert.throws(
    () => resolve("refs/tags/v1.2.5", other),
    /release commit is on main/u,
  );
});

test("manual smoke builds only accept main", (t) => {
  const { main, resolve } = fixture(t);
  assert.equal(
    resolve("refs/heads/main", main, "workflow_dispatch"),
    `version=0.0.0\ncommit=${main}`,
  );
  assert.throws(
    () => resolve("refs/tags/v1.2.3", main, "workflow_dispatch"),
    /Expected a stable release tag/u,
  );
});
