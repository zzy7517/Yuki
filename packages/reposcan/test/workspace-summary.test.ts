import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitEnv } from "../src/git";
import {
  CHANGES_MAX,
  COUNT_LINES_MAX,
  UNCOUNTED_MAX,
  workspaceStatus,
  type WorkspaceOpsDeps,
} from "../src/workspace-ops";

let root = "";
function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: gitEnv({ ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }),
  });
}

function write(path: string, data: string) {
  writeFileSync(join(root, path), data);
}

const deps: WorkspaceOpsDeps = {
  async git(args) {
    return { ok: true, stdout: git(...args), said: "" };
  },
};

async function read(ops = deps) {
  const reply = await workspaceStatus({ root, scope: "summary" }, ops);
  if ("error" in reply) {
    throw new Error(reply.error);
  }
  return reply.status;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yuki-summary-"));
  git("init", "-q", "-b", "topic");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  write("a", "base\n");
  git("add", "a");
  git("commit", "-qm", "base");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("reports the net change from the comparison base through disk without double-counting the same file", async () => {
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  write("a", "base\nnew\n");
  git("commit", "-qam", "add a line");
  const headSha = git("rev-parse", "HEAD").trim();
  expect(await read()).toMatchObject({
    headSha,
    changes: [],
    summary: { files: 1, plus: 1, minus: 0, scope: "branch", complete: true },
  });

  write("a", "base\n");
  git("add", "a");
  expect(await read()).toMatchObject({
    plus: 0,
    minus: 1,
    summary: { files: 0, plus: 0, minus: 0, scope: "branch", complete: true },
  });

  git("config", "status.showUntrackedFiles", "no");
  write("a", "final\n");
  write("draft", "another\nline");
  const { summary } = await read();
  expect(summary).toEqual({
    files: 2,
    plus: 3,
    minus: 1,
    scope: "branch",
    complete: true,
  });
  expect(git("show", ":a")).toBe("base\n");
});

it("falls back to a working summary without a base and preserves binary and empty files", async () => {
  write("a", "updated\n");
  write("bin", "\0binary");
  write("empty", "");
  const { summary } = await read();
  expect(summary).toEqual({
    files: 3,
    plus: 1,
    minus: 1,
    complete: true,
    scope: "working",
  });
});

it("marks capped line counts and skipped untracked files as partial", async () => {
  write("large", "line\n".repeat(COUNT_LINES_MAX + 1));
  const large = await read();
  expect(large.summary).toMatchObject({ files: 1, complete: false });
  write("large", "one\n");
  for (let i = 0; i < UNCOUNTED_MAX; i++) {
    write(String(i), "one\n");
  }
  const many = await read();
  expect(many.summary).toMatchObject({
    files: UNCOUNTED_MAX + 1,
    complete: false,
  });
});

it("counts the full branch even when the file list is capped", async () => {
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const files = CHANGES_MAX + 1;
  for (let i = 0; i < files; i++) {
    write(String(i), "line\n");
  }
  git("add", ".");
  git("commit", "-qm", "add files");
  const { comparison, summary } = await read();
  expect(comparison?.committed?.changes).toHaveLength(CHANGES_MAX);
  expect(comparison?.committed?.truncated).toBe(true);
  expect(summary).toEqual({
    scope: "branch",
    files,
    plus: files,
    minus: 0,
    complete: true,
  });
});

it("keeps both status rows when a staged deletion is untracked, but counts one path", async () => {
  git("rm", "--cached", "a");
  const status = await read();
  expect(status.changes).toMatchObject([
    { path: "a", change: "deleted" },
    { path: "a", change: "untracked" },
  ]);
  expect(status.summary).toMatchObject({ files: 1, complete: false });
});

it("counts a staged rename as one path without reporting its full text twice", async () => {
  git("mv", "a", "b");
  const working = await read();
  expect(working.summary).toEqual({
    scope: "working",
    files: 1,
    plus: 0,
    minus: 0,
    complete: true,
  });
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const { summary } = await read();
  expect(summary).toEqual({
    scope: "branch",
    files: 1,
    plus: 0,
    minus: 0,
    complete: true,
  });
});

it("reuses clean ranges and preserves working counts when the optional net diff fails", async () => {
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  write("a", "base\nnew\n");
  git("commit", "-qam", "new line");
  write("draft", "draft\n");
  let netReads = 0;
  const failing: WorkspaceOpsDeps = {
    async git(args) {
      if (args.includes("--raw") && args.at(-3) === "-z") {
        netReads += 1;
        return { ok: false, said: "could not read diff", stdout: "" };
      }
      return { ok: true, stdout: git(...args), said: "" };
    },
  };
  const clean = await read(failing);
  expect(clean.summary).toMatchObject({ files: 2, plus: 2, scope: "branch" });
  expect(netReads).toBe(0);
  write("a", "base\n");
  const partial = await read(failing);
  expect(netReads).toBe(1);
  expect(partial.summary).toMatchObject({
    files: 2,
    plus: 1,
    minus: 1,
    scope: "working",
  });
  expect(partial.comparison?.committed?.changes).toHaveLength(1);
});
