/*
 * Open pull request tracking: parsing `gh` JSON, collecting without duplicates, and dropping
 * closed ones from the open list after a status refresh.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "../src/store";
import {
  applyPullRequestStatus,
  githubRepoFromRemote,
  OpenPullRequests,
  openPullRequestsOnly,
  parseGhPrListJson,
  parseGhPrViewJson,
  pruneClosedPullRequests,
  type CommandRunner,
} from "../src/tasks/pull-requests";
import type { TaskRecord } from "../src/tasks/store";
import type { ProjectRecord } from "../src/projects";

describe("githubRepoFromRemote", () => {
  it("reads HTTPS and SSH remotes", () => {
    expect(
      githubRepoFromRemote("https://github.com/octo/Hello-World.git"),
    ).toBe("octo/Hello-World");
    expect(githubRepoFromRemote("git@github.com:octo/Hello-World.git")).toBe(
      "octo/Hello-World",
    );
    expect(
      githubRepoFromRemote("ssh://git@github.com/octo/Hello-World.git"),
    ).toBe("octo/Hello-World");
    expect(githubRepoFromRemote("https://gitlab.com/a/b.git")).toBeNull();
  });
});

describe("parseGhPrListJson", () => {
  it("parses open rows and fills repo from the default", () => {
    const rows = parseGhPrListJson(
      JSON.stringify([
        {
          number: 18,
          title: "Open PRs",
          body: "list + scan\n\nmore",
          url: "https://github.com/acme/app/pull/18",
          state: "OPEN",
        },
        {
          number: 19,
          title: "closed already",
          body: "",
          url: "https://github.com/acme/app/pull/19",
          state: "CLOSED",
        },
      ]),
      "acme/app",
    );
    expect(rows).toEqual([
      {
        repo: "acme/app",
        number: 18,
        title: "Open PRs",
        body: "list + scan\n\nmore",
        url: "https://github.com/acme/app/pull/18",
        state: "OPEN",
      },
    ]);
  });

  it("returns nothing for bad JSON", () => {
    expect(parseGhPrListJson("not-json", "a/b")).toEqual([]);
  });
});

describe("parseGhPrViewJson", () => {
  it("reads state updates", () => {
    expect(
      parseGhPrViewJson(
        JSON.stringify({
          state: "MERGED",
          title: "done",
          body: "",
          url: "https://github.com/acme/app/pull/18",
        }),
      ),
    ).toEqual({
      state: "MERGED",
      title: "done",
      body: null,
      url: "https://github.com/acme/app/pull/18",
    });
  });
});

describe("status refresh", () => {
  it("marks merged/closed and leaves them out of the open list", () => {
    const held = {
      id: "acme/app#18",
      repo: "acme/app",
      number: 18,
      title: "Open PRs",
      body: "x",
      url: "https://github.com/acme/app/pull/18",
      state: "OPEN" as const,
      discoveredAt: 1_000,
      checkedAt: 1_000,
    };
    const merged = applyPullRequestStatus(
      held,
      {
        state: "MERGED",
        title: "Open PRs",
        body: "x",
        url: held.url,
      },
      3_000,
    );
    expect(merged.state).toBe("MERGED");
    expect(openPullRequestsOnly([merged])).toEqual([]);
    expect(pruneClosedPullRequests([merged], 3_000)).toHaveLength(1);
    expect(
      pruneClosedPullRequests([merged], 3_000 + 8 * 24 * 60 * 60 * 1000),
    ).toEqual([]);
  });
});

describe("OpenPullRequests store", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function tracker(run: CommandRunner) {
    const dir = mkdtempSync(join(tmpdir(), "yuki-prs-"));
    dirs.push(dir);
    const db = openDatabase(join(dir, "yuki.sqlite"));
    applyMigrations(
      db,
      loadMigrations(
        fileURLToPath(new URL("../src/migrations/", import.meta.url)),
      ),
    );
    const store = new Store(db);
    const directory = {
      id: "p1",
      machineId: "m1",
      path: "/repo",
      git: true,
      position: 0,
      createdAt: 0,
      updatedAt: 0,
    };
    const project: ProjectRecord = {
      id: "p1",
      machineId: "m1",
      name: "app",
      kind: "project",
      ownerAgentId: null,
      leaderAgentId: null,
      shareReports: false,
      archived: false,
      description: "",
      directories: [directory],
      primary: directory,
      createdAt: 0,
      updatedAt: 0,
    };
    const tasks: TaskRecord[] = [
      {
        id: "t1",
        workspaces: [
          {
            directoryId: "p1",
            path: "/worktrees/t1",
            branch: "yuki/task-1",
          },
        ],
      } as TaskRecord,
    ];
    const warnings: string[] = [];
    const open = new OpenPullRequests({
      store,
      tasks: () => tasks,
      projects: () => [project],
      primaryMachineId: "m1",
      now: () => 5_000,
      warn: (message) => warnings.push(message),
      run,
    });
    return { open, warnings, tasks };
  }

  it("collects open PRs and drops them after a merged status look", async () => {
    let views = 0;
    const run: CommandRunner = async (command, args) => {
      if (command === "git" && args[0] === "remote")
        return {
          code: 0,
          stdout: "git@github.com:acme/app.git\n",
          stderr: "",
        };
      if (command === "gh" && args[0] === "pr" && args[1] === "list")
        return {
          code: 0,
          stdout: JSON.stringify(
            views === 0
              ? [
                  {
                    number: 18,
                    title: "Open PRs",
                    body: "scan",
                    url: "https://github.com/acme/app/pull/18",
                    state: "OPEN",
                  },
                ]
              : [],
          ),
          stderr: "",
        };
      if (command === "gh" && args[0] === "pr" && args[1] === "view") {
        views += 1;
        return {
          code: 0,
          stdout: JSON.stringify({
            state: views === 1 ? "OPEN" : "MERGED",
            title: "Open PRs",
            body: "scan",
            url: "https://github.com/acme/app/pull/18",
          }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected ${command}` };
    };
    const { open } = tracker(run);
    const first = await open.scan();
    expect(first.discovered).toBe(1);
    expect(open.list()).toHaveLength(1);
    expect(open.list()[0]!.id).toBe("acme/app#18");
    const again = await open.scan();
    expect(again.discovered).toBe(0);
    expect(again.refreshed).toBe(1);
    expect(open.list()).toEqual([]);
  });

  it("treats a missing gh as a soft failure", async () => {
    const run: CommandRunner = async (command) => {
      if (command === "git")
        return {
          code: 0,
          stdout: "git@github.com:acme/app.git\n",
          stderr: "",
        };
      return { code: 127, stdout: "", stderr: "", missing: true };
    };
    const { open, warnings } = tracker(run);
    await expect(open.scan()).resolves.toMatchObject({
      discovered: 0,
      refreshed: 0,
    });
    expect(open.list()).toEqual([]);
    expect(warnings.some((one) => one.includes("gh is not on PATH"))).toBe(
      true,
    );
  });

  it("keeps a PR found while a refresh is in flight, and git ignores GIT_DIR", async () => {
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = "/tmp/other-repo";
    let release: (() => void) | undefined;
    let views = 0;
    const entered = new Promise<void>((resolve) => {
      release = resolve;
    });
    let unblock: (() => void) | undefined;
    const run: CommandRunner = async (command, args, options) => {
      if (command === "git") {
        expect(options?.env?.GIT_DIR).toBeUndefined();
        expect(options?.env?.GIT_WORK_TREE).toBeUndefined();
        expect(options?.env?.LC_ALL).toBe("C");
        return {
          code: 0,
          stdout: "git@github.com:acme/app.git\n",
          stderr: "",
        };
      }
      if (command === "gh" && args[1] === "list") {
        const head = args[args.indexOf("--head") + 1];
        const number = head === "yuki/task-2" ? 19 : 18;
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              number,
              title: number === 19 ? "Newer" : "Open PRs",
              body: "scan",
              url: `https://github.com/acme/app/pull/${number}`,
              state: "OPEN",
            },
          ]),
          stderr: "",
        };
      }
      if (command === "gh" && args[1] === "view") {
        views += 1;
        if (views === 2) {
          release?.();
          await new Promise<void>((resolve) => {
            unblock = resolve;
          });
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            state: "OPEN",
            title: "Retitled",
            body: "scan",
            url: "https://github.com/acme/app/pull/18",
          }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected ${command}` };
    };
    try {
      const { open, tasks } = tracker(run);
      await open.scan();
      expect(open.list().map((one) => one.id)).toEqual(["acme/app#18"]);
      const pending = open.scan();
      await entered;
      tasks.push({
        id: "t2",
        workspaces: [
          {
            directoryId: "p1",
            path: "/worktrees/t2",
            branch: "yuki/task-2",
          },
        ],
      } as TaskRecord);
      await open.scanTask("t2");
      unblock?.();
      await pending;
      expect(
        open
          .list()
          .map((one) => one.id)
          .sort(),
      ).toEqual(["acme/app#18", "acme/app#19"]);
      expect(open.list().find((one) => one.number === 18)?.title).toBe(
        "Retitled",
      );
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });
});
