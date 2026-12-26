import { expect, it } from "vitest";
import { reviewRepo } from "../src/hosted-review";
import { workspacePullRequest } from "../src/workspace-ops";

const input = {
  root: "/checkout",
  branch: "topic",
  repo: "github.com/team/demo",
};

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
