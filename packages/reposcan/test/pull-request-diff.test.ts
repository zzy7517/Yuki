import { expect, it } from "vitest";
import { workspacePullRequestDiff } from "../src/workspace-ops";

const url = "https://github.com/other/api/pull/42";
const head = "a".repeat(40);
const base = "b".repeat(40);
const patch = "@@ -6,2 +6,2 @@ function foo\n-old\n+new\n context";
const meta = {
  html_url: url,
  number: 42,
  head: { sha: head },
  base: { sha: base },
  changed_files: 1,
};
const file = {
  filename: "src/index.ts",
  patch,
  additions: 1,
  deletions: 1,
  status: "modified",
};

function read(link: string, ...replies: unknown[]) {
  const calls: string[][] = [];
  const result = workspacePullRequestDiff(
    { root: "/unrelated", url: link },
    {
      git: async () => {
        throw new Error("must not depend on local Git");
      },
      exec: async (command, args, cwd) => {
        calls.push([command, ...args, cwd]);
        return { ok: true, stdout: JSON.stringify(replies.shift() ?? null) };
      },
    },
  );
  return { calls, result };
}

it("reads the selected GitHub PR from another repository without switching checkouts", async () => {
  const { result, calls } = read(url, meta, [file], meta);
  expect(await result).toMatchObject({
    url,
    headSha: head,
    baseSha: base,
    truncated: false,
    diffs: [
      {
        path: file.filename,
        change: "modified",
        plus: 1,
        minus: 1,
        hunks: [
          {
            newStart: 6,
            lines: [
              { kind: "del", text: "old" },
              { kind: "add", text: "new" },
              { kind: "context", text: "context" },
            ],
          },
        ],
      },
    ],
  });
  expect(calls).toHaveLength(3);
  expect(calls[1]).toEqual([
    "gh",
    "api",
    "--hostname",
    "github.com",
    "repos/other/api/pulls/42/files?per_page=100",
    "/unrelated",
  ]);
});

it("reads nested GitLab MR paths and preserves renames and incomplete coverage", async () => {
  const link = "https://gitlab.com/team/group/web/-/merge_requests/12";
  const mr = {
    web_url: link,
    iid: 12,
    diff_refs: { head_sha: head, base_sha: base },
    changes_count: "3",
  };
  const { result, calls } = read(
    link,
    mr,
    [
      {
        old_path: "old.ts",
        new_path: "new.ts",
        renamed_file: true,
        diff: patch,
      },
      { new_path: "long.ts", diff: "", too_large: true },
    ],
    mr,
  );
  expect(await result).toMatchObject({
    url: link,
    truncated: true,
    diffs: [
      { path: "new.ts", from: "old.ts", change: "renamed" },
      { path: "long.ts", truncated: true },
    ],
  });
  expect(calls[1]).toEqual([
    "glab",
    "api",
    "--hostname",
    "gitlab.com",
    "projects/team%2Fgroup%2Fweb/merge_requests/12/diffs?per_page=100",
    "/unrelated",
  ]);
});

it("does not follow untrusted hosts or accept a different PR or a moving revision", async () => {
  for (const bad of [
    "https://attacker.invalid/a/b/pull/3",
    "https://github.com/../a/b/pull/1",
    "https://user@github.com/o/r/pull/9",
  ]) {
    const { result, calls } = read(bad);
    expect(await result).toEqual({ error: "unsupported" });
    expect(calls).toHaveLength(0);
  }
  expect(await read(url, { ...meta, html_url: `${url}0` }).result).toEqual({
    error: "unavailable",
  });
  expect(await read(url, { ...meta, number: 9 }, [file], meta).result).toEqual({
    error: "unavailable",
  });
  expect(
    await read(url, meta, [file], { ...meta, changed_files: 2 }).result,
  ).toEqual({ error: "changed" });
  expect(
    await read(url, meta, [file], { ...meta, head: { sha: base } }).result,
  ).toEqual({ error: "changed" });
  expect(
    await read(url, meta, [file], { ...meta, base: { sha: head } }).result,
  ).toEqual({ error: "changed" });
});

it("reads later pages before checking the final revision, including a change after file 100", async () => {
  const many = { ...meta, changed_files: 101 };
  const first = Array.from({ length: 100 }, (_, i) => ({
    ...file,
    filename: `${i}.ts`,
  }));
  const { result, calls } = read(url, many, first, [file], many);
  const answer = await result;
  expect(answer).toMatchObject({ truncated: false });
  expect("diffs" in answer && answer.diffs.at(-1)?.path).toBe(file.filename);
  expect(calls[2]).toContain(
    "repos/other/api/pulls/42/files?per_page=100&page=2",
  );
});

it("marks missing patches, clipped patches and duplicate paths incomplete", async () => {
  const many = { ...meta, changed_files: 4 };
  const { result } = read(
    url,
    many,
    [
      file,
      file,
      { ...file, filename: "no.patch", patch: null },
      { ...file, filename: "clipped", patch: "@@ -1 +1 @@\n-one" },
    ],
    many,
  );
  expect(await result).toMatchObject({
    truncated: true,
    diffs: [
      { path: file.filename },
      { path: "no.patch", truncated: true },
      { path: "clipped", truncated: true },
    ],
  });
});
