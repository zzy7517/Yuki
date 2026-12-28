import { expect, it } from "vitest";
import { reviewRepo } from "../src/hosted-review";
import { canonicalReviewUrl, workspacePullRequest } from "../src/workspace-ops";

const input = {
  root: "/checkout",
  branch: "topic",
  repo: "github.com/team/demo",
};

const linked = {
  root: input.root,
  scope: "s",
  canonicalKey: input.repo,
  linkedUrl: "https://github.com/other/app/pull/42",
};
const checkout = async (args: readonly string[]) => ({
  ok: true,
  stdout: args[0] === "branch" ? "main" : "git@github.com:team/demo.git",
  said: "",
});

it("normalizes PR and nested MR URLs without accepting credentials or rewritten paths", () => {
  expect(
    canonicalReviewUrl("https://GitHub.com/Other/App/pull/42/?a=1#diff"),
  ).toBe(linked.linkedUrl);
  const mr = "https://git.example.org/a/team/app/-/merge_requests/5";
  expect(canonicalReviewUrl(mr)).toBe(mr);
  for (const url of [
    "http://github.com/other/app/pull/42",
    "https://user:secret@github.com/other/app/pull/42",
    "https://github.com/a/../other/app/pull/42",
    "https://github.com/other/app/pull/0",
    "https://github.com/other/app/pull/9007199254740992",
    "https://github.com/other/app/-/merge_requests/42",
    "https://gitlab.com/other/app/pull/42",
    `${linked.linkedUrl}/files`,
  ]) {
    expect(canonicalReviewUrl(url), url).toBeUndefined();
  }
});

it("reads a linked PR by exact identity independently of the checkout branch", async () => {
  const item = { number: 42, url: linked.linkedUrl, state: "CLOSED" };
  const read = async (row: unknown) =>
    workspacePullRequest(linked, {
      git: checkout,
      exec: async (cmd, args) => {
        expect(cmd).toBe("gh");
        expect(args.slice(0, 3)).toEqual(["pr", "view", "42"]);
        expect(args.at(-1)).toBe("github.com/other/app");
        return { ok: true, stdout: JSON.stringify(row) };
      },
    });
  expect(await read({ ...item, isCrossRepository: true })).toEqual({
    pullRequest: { ...item, state: "closed" },
  });
  expect(await read({ ...item, number: 43 })).toEqual({ pullRequest: null });
  expect(
    await read({ ...item, url: "https://github.com/team/demo/pull/42" }),
  ).toEqual({ pullRequest: null });

  const linkedUrl = "https://gitlab.com/sub/team/app/-/merge_requests/5";
  const mr = { iid: 5, web_url: linkedUrl, state: "opened", draft: true };
  const result = await workspacePullRequest(
    { ...linked, linkedUrl },
    {
      git: checkout,
      exec: async (cmd, args) => {
        expect(cmd).toBe("glab");
        expect(args.at(-1)).toBe("https://gitlab.com/sub/team/app");
        return { ok: true, stdout: JSON.stringify(mr) };
      },
    },
  );
  expect(result.pullRequest).toEqual({
    number: 5,
    url: linkedUrl,
    state: "draft",
  });
});

it("skips linked lookups for untrusted hosts, mixed targets and mismatched checkouts", async () => {
  for (const request of [
    { ...linked, linkedUrl: "https://github.com.evil.org/x/y/pull/1" },
    { ...linked, branch: "topic" },
    { ...linked, canonicalKey: "github.com/other/project" },
  ]) {
    const result = await workspacePullRequest(request, {
      git: checkout,
      exec: async () => {
        throw new Error("Unexpected provider call");
      },
    });
    expect(result.pullRequest).toBeNull();
  }
});

it("pins the target, drops credentials and refuses unsupported URLs", () => {
  expect(reviewRepo("git@github.com:team/demo.git")).toBe(input.repo);
  expect(reviewRepo("https://user:secret@gitlab.com/team/sub/demo.git")).toBe(
    "gitlab.com/team/sub/demo",
  );
  expect(reviewRepo("file:///tmp/demo")).toBeUndefined();
});

it("never badges an unrelated same-name branch or another project's link", async () => {
  const row = {
    headRefName: "topic",
    isCrossRepository: false,
    number: 14,
    url: "https://github.com/team/demo/pull/14",
    state: "MERGED",
  };
  const rows = [
    {
      ...row,
      number: 20,
      state: "OPEN",
      isCrossRepository: true,
      url: "https://github.com/team/demo/pull/20",
    },
    {
      ...row,
      number: 19,
      state: "OPEN",
      url: "https://github.com/other/demo/pull/19",
    },
    {
      ...row,
      number: 18,
      state: "OPEN",
      headRefName: "other",
      url: "https://github.com/team/demo/pull/18",
    },
    row,
  ];
  const result = await workspacePullRequest(
    { root: input.root, scope: "s", branch: input.branch },
    {
      git: async () => ({
        ok: true,
        stdout: "git@github.com:team/demo.git",
        said: "",
      }),
      exec: async () => ({ ok: true, stdout: JSON.stringify(rows) }),
    },
  );
  expect(result.pullRequest).toMatchObject({ number: 14, state: "merged" });
});

it("skips badge lookup if the bound remote now identifies another repository", async () => {
  let called = false;
  const result = await workspacePullRequest(
    {
      root: input.root,
      scope: "s",
      branch: input.branch,
      remoteName: "team",
      canonicalKey: "github.com/team/demo",
    },
    {
      git: async () => ({
        ok: true,
        stdout: "git@github.com:team/other.git",
        said: "",
      }),
      exec: async () => {
        called = true;
        return { ok: true, stdout: "[]" };
      },
    },
  );
  expect(result.pullRequest).toBeNull();
  expect(called).toBe(false);
});
it("resolves renamed GitHub repos via cached gh repo view while rejecting unconfirmed or cross-host redirects", async () => {
  let repoViews = 0;
  let lastRepoArg = "";
  const exec = async (cmd: string, args: readonly string[]) => {
    if (cmd === "gh" && args[0] === "repo") {
      repoViews += 1;
      return {
        ok: true,
        stdout: JSON.stringify({ url: "https://github.com/zzy7517/Yuki" }),
      };
    }
    lastRepoArg = args[args.indexOf("--repo") + 1] ?? "";
    const head = args.find((a) => a.startsWith("--head="));
    const rows =
      head === "--head=yuki/task-442"
        ? [
            {
              number: 999,
              url: "https://github.com/zzy7517/Yuki/pull/999",
              state: "OPEN",
              headRefName: "yuki/task-442",
              isCrossRepository: true,
            },
            {
              number: 374,
              url: "https://github.com/zzy7517/Yuki/pull/374",
              state: "OPEN",
              title: "Memory",
              headRefName: "yuki/task-442",
              isCrossRepository: false,
            },
          ]
        : [
            {
              number: 370,
              url: "https://github.com/zzy7517/Yuki/pull/370",
              state: "MERGED",
              headRefName: "yuki/task-433",
              isCrossRepository: false,
            },
          ];
    return { ok: true, stdout: JSON.stringify(rows) };
  };
  const deps = {
    git: async () => ({
      ok: true,
      stdout: "git@github.com:zzy7517/Setsuna.git",
      said: "",
    }),
    exec,
  };

  expect(
    await workspacePullRequest(
      { root: input.root, scope: "s", branch: "yuki/task-442" },
      deps,
    ),
  ).toEqual({
    pullRequest: {
      number: 374,
      url: "https://github.com/zzy7517/Yuki/pull/374",
      state: "open",
      title: "Memory",
    },
  });
  expect(
    await workspacePullRequest(
      { root: input.root, scope: "s", branch: "yuki/task-433" },
      deps,
    ),
  ).toMatchObject({ pullRequest: { number: 370, state: "merged" } });
  expect(repoViews).toBe(1);
  expect(lastRepoArg).toBe("github.com/zzy7517/Yuki");

  // Reject both cross-host redirects and unconfirmed same-host repo mismatches.
  for (const [remote, viewUrl, prUrl] of [
    [
      "git@github.com:team/demo.git",
      "https://evil.example/team/demo",
      "https://evil.example/team/demo/pull/5",
    ],
    [
      "git@github.com:team/another.git",
      "https://github.com/team/another",
      "https://github.com/team/demo/pull/47",
    ],
  ] as const) {
    expect(
      await workspacePullRequest(
        { root: input.root, scope: "s", branch: "topic" },
        {
          git: async () => ({ ok: true, stdout: remote, said: "" }),
          exec: async (_cmd, args) => ({
            ok: true,
            stdout:
              args[0] === "repo"
                ? JSON.stringify({ url: viewUrl })
                : JSON.stringify([
                    {
                      number: Number(prUrl.split("/").at(-1)),
                      url: prUrl,
                      state: "OPEN",
                      headRefName: "topic",
                      isCrossRepository: false,
                    },
                  ]),
          }),
        },
      ),
    ).toEqual({ pullRequest: null });
  }
});
