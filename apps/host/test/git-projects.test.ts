/*
 * Cross-machine Git projects: sanitized repository identity, unbound creation, checkout
 * discovery and verification, shallow clone, per-machine config, in-place conversion from
 * local projects, read-only fetch baseline without touching the main checkout, and dispatch
 * validation.
 */
import { sqlNullableText, rowOf, sqlText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import {
  canonicalRepoKey,
  remoteUrlForProtocol,
  sanitizeGitRemote,
  type CloneView,
  type ConversationResults,
  type ProjectResults,
  type TaskResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  classifyRemoteBranchFailure,
  listMachineRemoteBranches,
  parseLsRemoteHeads,
  prepareGitRemoteBase,
  queryRemoteBranches,
} from "../src/git-remotes";
import { bundleOf } from "../src/ssh/deploy";
import { TaskStore } from "../src/tasks/store";
import { gitHere } from "../src/tasks/workspace";
import { toolsAt } from "./tools";
import { yard } from "./sshyard";
import {
  CLAUDE,
  World,
  refused,
  registryOf,
  runtimeOf,
  section,
  until,
} from "./world";

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeRepoWithRemote(
  dir: string,
  remoteUrl: string,
  branch = "main",
): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", branch);
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "First");
  git(dir, "remote", "add", "origin", remoteUrl);
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(expectPresent(dirs.pop()), { recursive: true, force: true });
  }
});

describe("Git remote sanitization and canonical identity", () => {
  it("normalizes HTTPS, SSH SCP, ssh://, and GitHub shorthand to one canonical key", () => {
    expect(canonicalRepoKey("org/yuki")).toBe("github.com/org/yuki");
    expect(canonicalRepoKey("https://github.com/Org/Yuki.git")).toBe(
      "github.com/org/yuki",
    );
    expect(canonicalRepoKey("git@github.com:Org/Yuki.git")).toBe(
      "github.com/org/yuki",
    );
    expect(canonicalRepoKey("ssh://git@github.com:22/org/yuki")).toBe(
      "github.com/org/yuki",
    );
    expect(remoteUrlForProtocol("git@github.com:org/yuki.git", "https")).toBe(
      "https://github.com/org/yuki.git",
    );
    expect(remoteUrlForProtocol("https://github.com/org/yuki.git", "ssh")).toBe(
      "git@github.com:org/yuki.git",
    );
  });

  it("rejects embedded credentials, file:// URLs, external helpers, and option-like inputs", () => {
    expect(
      sanitizeGitRemote("https://user:secret@github.com/org/yuki.git"),
    ).toMatchObject({ ok: false, code: "remote_has_credentials" });
    expect(
      sanitizeGitRemote("https://ghp_token123@github.com/org/yuki.git"),
    ).toMatchObject({ ok: false, code: "remote_has_credentials" });
    expect(
      sanitizeGitRemote("ssh://git:pw@github.com/org/yuki.git"),
    ).toMatchObject({ ok: false, code: "remote_has_credentials" });
    expect(
      sanitizeGitRemote("https://github.com/org/yuki.git?token=abc"),
    ).toMatchObject({ ok: false, code: "remote_has_credentials" });
    expect(sanitizeGitRemote("file:///tmp/repo")).toMatchObject({
      ok: false,
      code: "unsupported_protocol",
    });
    expect(sanitizeGitRemote("ext::sh -c id")).toMatchObject({
      ok: false,
      code: "unsupported_protocol",
    });
    expect(sanitizeGitRemote("--upload-pack=evil")).toMatchObject({
      ok: false,
      code: "invalid_remote",
    });
  });
});

describe("Git projects host operations", () => {
  it("reserves an unpushed task branch across projects and checkouts of the same repository", async () => {
    const lab = await yard({});
    const { world } = lab;
    try {
      const { host } = await lab.lab({ name: "dev" });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const repos = ["first", "second"].map((name) => ({
        remoteUrl: `https://127.0.0.1:1/org/${name}.git`,
      }));
      const { project } = await world.call<ProjectResults["createGit"]>(
        "projects",
        "createGit",
        { repos },
      );
      const bind = async (
        index: number,
        path: string,
        machineId?: string,
        owner = project,
      ): Promise<string> => {
        const repo = owner.repos?.[index];
        assert.isDefined(repo);
        makeRepoWithRemote(path, repo.remoteUrl);
        const { checkout } = await world.call<ProjectResults["bindCheckout"]>(
          "projects",
          "bindCheckout",
          {
            projectId: owner.id,
            repoId: repo.id,
            path,
            machineId,
          },
        );
        return checkout.directory.id;
      };
      const other = await bind(0, tempDir("yuki-local-first-"));
      const local = await bind(1, tempDir("yuki-local-repo-"));
      const remote = await bind(1, join(lab.home, "branches"), host.machineId);
      const store = new TaskStore(world.host.store);
      const task = store.create({
        title: "Login",
        projectId: project.id,
        directoryIds: [other, local],
        workspaceMode: "worktree",
      });
      store.setWorktree(
        task.id,
        other,
        join(world.dataDir, "first"),
        "yuki/fix-login",
      );
      store.setWorktree(
        task.id,
        local,
        join(world.dataDir, "tree"),
        "yuki/fix-login-2",
      );
      const child = store.create({
        title: "Verify",
        projectId: project.id,
        baseBranch: task.number,
        directoryIds: [remote],
        workspaceMode: "worktree",
      });
      expect(child.baseBranch).toBe("yuki/fix-login-2");
      expect(store.reservedBranches(remote, child.id)).toEqual([
        "yuki/fix-login-2",
      ]);
      expect(store.reservedBranches(local, task.id)).toEqual([]);
      const { project: another } = await world.call<
        ProjectResults["createGit"]
      >("projects", "createGit", {
        repos: [{ remoteUrl: "ssh://git@127.0.0.1:1/org/second.git" }],
      });
      expect(another.repos?.[0]?.canonicalKey).toBe(
        project.repos?.[1]?.canonicalKey,
      );
      const separate = await bind(
        0,
        tempDir("yuki-second-project-"),
        undefined,
        another,
      );
      expect(store.reservedBranches(separate, child.id)).toEqual([
        "yuki/fix-login-2",
      ]);
    } finally {
      await lab.close();
    }
  }, 30_000);

  it("checks duplicates on the selected Git machine for tiers, named agents and explicit runtimes", async () => {
    const runtime = "acp.dispatch";
    const lab = await yard({
      runtimes: registryOf(
        CLAUDE,
        runtimeOf(runtime, (turn) => {
          turn.say("Done.");
        }),
      ),
    });
    const { world } = lab;
    try {
      const { host } = await lab.lab({ name: "dev" });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const agent = await world.agent("Ada");
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: agent.id });
      const path = tempDir("yuki-dispatch-git-");
      const remoteUrl = "https://127.0.0.1:1/org/dispatch.git";
      makeRepoWithRemote(path, remoteUrl);
      const { project } = await world.call<ProjectResults["createGit"]>(
        "projects",
        "createGit",
        { repos: [{ remoteUrl }] },
      );
      const { checkout } = await world.call<ProjectResults["bindCheckout"]>(
        "projects",
        "bindCheckout",
        { projectId: project.id, repoId: project.repos?.[0]?.id, path },
      );
      // The preferred machine lacks a checkout. An explicit choice must bypass it.
      const remotePath = join(lab.home, "dispatch");
      makeRepoWithRemote(remotePath, remoteUrl);
      const remoteBinding = {
        projectId: project.id,
        repoId: project.repos?.[0]?.id,
        machineId: host.machineId,
      };
      await world.call("projects", "bindCheckout", {
        ...remoteBinding,
        path: remotePath,
      });
      const configured = await world.call<ProjectResults["unbindCheckout"]>(
        "projects",
        "unbindCheckout",
        remoteBinding,
      );
      expect(configured.project.machineConfigs?.[0]?.machineId).toBe(
        host.machineId,
      );
      await world.call("tasks", "setSettings", {
        dispatchTiers: { normal: [{ runtime }] },
      });
      const server = await world.host.product.tasks.serveConversationTools(
        agent.id,
        globalLeader.conversationId,
      );
      assert.isDefined(server);
      try {
        const tools = toolsAt(server.server);
        const args = {
          title: "Check placement",
          goal: "Inspect",
          acceptance: "Verified",
          status: "backlog",
          project: project.id,
        };
        const remote = await tools.call("draft_task", {
          ...args,
          tier: "normal",
          machine: host.machineId,
        });
        expect(remote.refused).toBe(true);
        expect(remote.text).toContain(
          `No usable Worker for tier normal on machine ${host.machineId}`,
        );
        // Drafts leave last_used_at untouched. Exercise all three choices before
        // task creation changes the default to the machine with a checkout.
        for (const selection of [
          { assignee: "Ada", model: "review" },
          { runtime, machine: checkout.machineId },
        ]) {
          const draft = await tools.call("draft_task", {
            ...args,
            ...selection,
          });
          expect(draft.refused, draft.text).toBe(false);
          expect(draft.text).toContain("Drafted");
        }
        await world.call("tasks", "setSettings", { createTasksDirectly: true });
        const local = await tools.call("draft_task", {
          ...args,
          tier: "normal",
          machine: checkout.machineId,
        });
        expect(local.text).toContain("tier=normal");
        expect(local.refused).toBe(false);
        expect(world.host.product.tasks.board.list()).toMatchObject([
          {
            machineId: checkout.machineId,
            dispatch: {
              tier: "normal",
              runtime,
              model: null,
              thinkingLevel: null,
            },
          },
        ]);
        const named = { ...args, assignee: "Ada", model: "review" };
        const duplicate = await tools.call("draft_task", named);
        expect(duplicate.refused).toBe(true);
        expect(duplicate.text).toContain("already open with this title");
        const allowed = await tools.call("draft_task", {
          ...named,
          allow_duplicate: true,
        });
        expect(allowed.refused).toBe(false);
        expect(world.host.product.tasks.board.list()).toContainEqual(
          expect.objectContaining({
            machineId: checkout.machineId,
            assigneeAgentId: agent.id,
            modelOverride: "claude:review",
          }),
        );
      } finally {
        await server.close();
      }
    } finally {
      await lab.close();
    }
  }, 30_000);

  it("creates an unbound Git project, blocks unbound dispatch, discovers & binds matching checkouts, and enforces remote validation", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      const agent = await world.agent("Ada");
      const root = tempDir("yuki-git-proj-");
      const matchingDir = join(root, "projects", "yuki-ssh");
      const otherDir = join(root, "projects", "other-repo");
      const plainDir = join(root, "projects", "notes");
      makeRepoWithRemote(matchingDir, "git@github.com:org/yuki.git");
      makeRepoWithRemote(otherDir, "https://github.com/org/other.git");
      mkdirSync(plainDir, { recursive: true });

      // 1. Create unbound Git project using HTTPS / shorthand
      const { project } = await world.call<ProjectResults["createGit"]>(
        "projects",
        "createGit",
        {
          repos: [{ remoteUrl: "org/yuki", defaultBranch: "main" }],
        },
      );
      expect(project.mode).toBe("git");
      expect(project.machineId).toBeNull();
      expect(project.name).toBe("yuki");
      expect(project.repos).toHaveLength(1);
      expect(expectPresent(expectPresent(project.repos)[0]).canonicalKey).toBe(
        "github.com/org/yuki",
      );
      expect(expectPresent(expectPresent(project.repos)[0]).defaultBranch).toBe(
        "main",
      );
      expect(project.checkouts).toEqual([]);

      // Credentialed URL is refused
      await refused(
        world.call("projects", "createGit", {
          repos: [{ remoteUrl: "https://user:pass@github.com/org/secret.git" }],
        }),
        "remote_has_credentials",
      );

      // 2. Dispatching before binding fails with machine_checkout_missing
      await refused(
        world.call("tasks", "create", {
          projectId: project.id,
          tasks: [{ title: "Do work", assignee: agent.id }],
        }),
        "machine_checkout_missing",
      );

      const repoId = expectPresent(expectPresent(project.repos)[0]).id;

      // 3. Binding a mismatched remote or plain folder is rejected
      await refused(
        world.call("projects", "bindCheckout", {
          projectId: project.id,
          repoId,
          path: otherDir,
        }),
        "remote_mismatch",
      );

      await refused(
        world.call("projects", "bindCheckout", {
          projectId: project.id,
          repoId,
          path: plainDir,
        }),
        "not_git_repository",
      );

      // 4. Binding the matching SSH checkout succeeds despite project storing HTTPS
      const bound = await world.call<ProjectResults["bindCheckout"]>(
        "projects",
        "bindCheckout",
        {
          projectId: project.id,
          repoId,
          path: matchingDir,
        },
      );
      expect(bound.project.checkouts).toHaveLength(1);
      expect(bound.checkout.directory.path).toBe(matchingDir);
      expect(bound.checkout.remoteName).toBe("origin");

      // 5. Discover checkouts finds the known directory on this machine
      const discovered = await world.call<ProjectResults["discoverCheckouts"]>(
        "projects",
        "discoverCheckouts",
        { projectId: project.id },
      );
      expect(
        discovered.candidates.some((one) => one.path === matchingDir),
      ).toBe(true);

      // 6. Per-machine config updates default executor
      const configured = await world.call<ProjectResults["setMachineConfig"]>(
        "projects",
        "setMachineConfig",
        {
          projectId: project.id,
          defaultAgentId: agent.id,
          rustAcceleration: "disabled",
        },
      );
      expect(configured.project.machineConfigs?.[0]?.defaultAgentId).toBe(
        agent.id,
      );
      expect(configured.project.machineConfigs?.[0]?.rustAcceleration).toBe(
        "disabled",
      );

      // 7. Create a task on the bound machine; unbind is blocked while active
      const createdTask = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          status: "backlog",
          tasks: [{ title: "Run on bound checkout", assignee: agent.id }],
        },
      );
      expect(expectPresent(createdTask.tasks[0]).projectId).toBe(project.id);
      expect(expectPresent(createdTask.tasks[0]).machineId).toBe(
        bound.checkout.machineId,
      );

      await refused(
        world.call("projects", "unbindCheckout", {
          projectId: project.id,
          repoId,
        }),
        "directory_in_use",
      );

      // Once task is cancelled, unbinding succeeds
      await world.call("tasks", "update", {
        taskId: expectPresent(createdTask.tasks[0]).id,
        status: "cancelled",
      });
      const unbound = await world.call<ProjectResults["unbindCheckout"]>(
        "projects",
        "unbindCheckout",
        {
          projectId: project.id,
          repoId,
        },
      );
      expect(unbound.project.checkouts).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("supports converting a local Git project in place and creating Git projects via projects.add({ asGit: true })", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      const agent = await world.agent("Ada");
      const root = tempDir("yuki-convert-");
      const repoDir = join(root, "app");
      const plainDir = join(root, "notes");
      makeRepoWithRemote(repoDir, "https://github.com/org/app.git");
      mkdirSync(plainDir, { recursive: true });

      // Add as local project first, create a task in it, then convert in place
      const { project: local } = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: repoDir },
      );
      expect(local.mode).toBe("local");
      await world.call("projects", "setDirectoryDefaultBranch", {
        projectId: local.id,
        directoryId: expectPresent(local.primaryDirectoryId),
        defaultBranch: "develop",
      });
      const taskBefore = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: local.id,
          status: "backlog",
          tasks: [{ title: "Keep me", assignee: agent.id }],
        },
      );

      const { project: converted } = await world.call<
        ProjectResults["convertToGit"]
      >("projects", "convertToGit", { projectId: local.id });
      expect(converted.id).toBe(local.id);
      expect(converted.repos?.[0]?.defaultBranch).toBe("develop");
      expect(converted.mode).toBe("git");
      expect(
        world.host.store.readOne(
          rowOf({ default_branch: sqlNullableText }),
          "SELECT default_branch FROM project_directory WHERE project_id = ? AND directory_id = ?",
          local.id,
          expectPresent(local.primaryDirectoryId),
        )?.default_branch,
      ).toBeNull();
      expect(
        world.host.store.readOne(
          rowOf({ git_default_branch: sqlText }),
          "SELECT git_default_branch FROM directory WHERE id = ?",
          expectPresent(local.primaryDirectoryId),
        )?.git_default_branch,
      ).toBe("main");
      expect(converted.machineId).toBeNull();
      expect(converted.repos?.[0]?.canonicalKey).toBe("github.com/org/app");
      expect(converted.checkouts?.[0]?.directory.path).toBe(repoDir);
      expect(
        world.host.product.tasks.board.find(
          expectPresent(taskBefore.tasks[0]).id,
        )?.projectId,
      ).toBe(local.id);

      // Plain folder cannot be converted
      const { project: plain } = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: plainDir },
      );
      await refused(
        world.call("projects", "convertToGit", { projectId: plain.id }),
        "not_git_repository",
      );

      // Adding directly with asGit: true creates a Git project bound immediately
      const secondDir = join(root, "second");
      makeRepoWithRemote(secondDir, "git@github.com:org/second.git");
      git(secondDir, "checkout", "-q", "-b", "topic");
      const { project: directGit } = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: secondDir, asGit: true },
      );
      expect(directGit.mode).toBe("git");
      expect(directGit.repos?.[0]?.defaultBranch).toBeNull();
      expect(directGit.repos?.[0]?.canonicalKey).toBe("github.com/org/second");
      expect(directGit.checkouts?.[0]?.directory.path).toBe(secondDir);
    } finally {
      await world.stop();
    }
  });

  it("performs read-only fetch to origin/<defaultBranch> without touching uncommitted changes in main checkout, and supports shallow clone", async () => {
    const root = tempDir("yuki-shallow-");
    const bare = join(root, "origin.git");
    const seed = join(root, "seed");
    const checkout = join(root, "checkout");
    const shallowDest = join(root, "shallow-clone");

    // Build a local bare origin with two commits on main
    git(root, "init", "--quiet", "--bare", bare);
    mkdirSync(seed, { recursive: true });
    git(seed, "init", "--quiet", "-b", "main");
    writeFileSync(join(seed, "file.txt"), "v1\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "v1");
    git(seed, "remote", "add", "origin", bare);
    git(seed, "push", "--quiet", "-u", "origin", "main");
    git(bare, "symbolic-ref", "HEAD", "refs/heads/main");

    // Shallow clone (--depth 1) into checkout via file:// so git honors --depth
    git(
      root,
      "clone",
      "--quiet",
      "--depth",
      "1",
      "--branch",
      "main",
      `file://${bare}`,
      checkout,
    );
    expect(git(checkout, "rev-parse", "--is-shallow-repository")).toBe("true");

    // Dirty the checkout working tree
    writeFileSync(join(checkout, "file.txt"), "local dirty edit\n");

    // Advance remote origin to v2
    writeFileSync(join(seed, "file.txt"), "v2 from remote\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "v2");
    git(seed, "push", "--quiet", "origin", "main");
    const remoteTip = git(seed, "rev-parse", "HEAD");

    // prepareGitRemoteBase fetches origin/main read-only without touching dirty checkout
    const runner = gitHere("git");
    const resolved = await prepareGitRemoteBase(runner.ask, {
      checkoutPath: checkout,
      remoteName: "origin",
      defaultBranch: "main",
    });
    expect(resolved.baseRef).toBe("origin/main");
    expect(resolved.fetchFailed).toBeUndefined();
    expect(git(checkout, "rev-parse", "origin/main")).toBe(remoteTip);
    // Main checkout working tree is completely untouched!
    expect(readFileSync(join(checkout, "file.txt"), "utf8")).toBe(
      "local dirty edit\n",
    );

    // Also verify places.clone supports shallow: true through the host wire
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      await world.follow("places");
      const parent = tempDir("yuki-clone-parent-");
      const { clone } = await world.call<{ clone: CloneView }>(
        "places",
        "clone",
        {
          url: `file://${bare}`,
          parent,
          name: "shallow-repo",
          branch: "main",
          shallow: true,
        },
      );
      await until(() => {
        const list =
          section<CloneView[]>(world.client, "places", "clones") ?? [];
        const entry = list.find((c) => c.id === clone.id);
        return entry !== undefined && entry.status === "done";
      }, "shallow clone to finish");
      expect(existsSync(join(parent, "shallow-repo", "file.txt"))).toBe(true);
      expect(
        git(
          join(parent, "shallow-repo"),
          "rev-parse",
          "--is-shallow-repository",
        ),
      ).toBe("true");
    } finally {
      await world.stop();
    }
    void shallowDest;
  });
});

const repoRoot = join(import.meta.dirname, "..", "..", "..");

function makeBareWithBranches(
  root: string,
  name: string,
  branches: readonly string[],
  defaultBranch: string,
): string {
  const bare = join(root, `${name}.git`);
  const seed = join(root, `${name}-seed`);
  git(root, "init", "--quiet", "--bare", bare);
  mkdirSync(seed, { recursive: true });
  git(seed, "init", "--quiet", "-b", defaultBranch);
  writeFileSync(join(seed, "README.md"), `# ${name}\n`);
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "initial");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "--quiet", "origin", defaultBranch);
  for (const branch of branches) {
    if (branch === defaultBranch) {
      continue;
    }
    git(seed, "checkout", "--quiet", "-b", branch, defaultBranch);
    writeFileSync(
      join(seed, `${branch.replaceAll("/", "-")}.txt`),
      `${branch}\n`,
    );
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", `branch ${branch}`);
    git(seed, "push", "--quiet", "origin", branch);
  }
  git(bare, "symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`);
  return bare;
}

describe("Remote branch parsing, safety, and cross-machine listing", () => {
  beforeAll(async () => {
    await bundleOf(repoRoot)();
  }, 120_000);

  it("parses ls-remote symref and heads with default branch first, deduplicated and sorted", () => {
    const out = [
      "ref: refs/heads/develop\tHEAD",
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tHEAD",
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/release/2.0",
      "cccccccccccccccccccccccccccccccccccccccc\trefs/heads/develop",
      "dddddddddddddddddddddddddddddddddddddddd\trefs/heads/feat/branch-picker",
      "cccccccccccccccccccccccccccccccccccccccc\trefs/heads/develop",
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\trefs/tags/v1.0.0",
      "ffffffffffffffffffffffffffffffffffffffff\trefs/heads/main",
    ].join("\n");

    expect(parseLsRemoteHeads(out)).toEqual({
      defaultBranch: "develop",
      branches: ["develop", "feat/branch-picker", "main", "release/2.0"],
    });
    expect(parseLsRemoteHeads("")).toEqual({
      defaultBranch: null,
      branches: [],
    });
  });

  it("classifies timeout, auth, not-found, unreachable, and scrubs credentials in detail", () => {
    expect(
      classifyRemoteBranchFailure({
        ok: false,
        why: "timeout",
        said: "list remote branches (no answer in 15000 ms)",
      }).code,
    ).toBe("remote_branch_timeout");

    expect(
      classifyRemoteBranchFailure({
        ok: false,
        why: "refused",
        said: "Permission denied (publickey).\nfatal: Could not read from remote repository.",
      }).code,
    ).toBe("remote_branch_auth");

    const authWithCreds = classifyRemoteBranchFailure({
      ok: false,
      why: "refused",
      said: "fatal: Authentication failed for 'https://alice:topsecret@git.example/org/repo.git'",
    });
    expect(authWithCreds.code).toBe("remote_branch_auth");
    expect(authWithCreds.detail).not.toContain("topsecret");
    expect(authWithCreds.detail).toContain("https://***@git.example");

    expect(
      classifyRemoteBranchFailure({
        ok: false,
        why: "refused",
        said: "remote: Repository not found.\nfatal: repository 'https://github.com/org/private.git/' not found",
      }).code,
    ).toBe("remote_branch_not_found");

    expect(
      classifyRemoteBranchFailure({
        ok: false,
        why: "refused",
        said: "fatal: unable to access 'https://git.internal/org/repo.git/': Could not resolve host: git.internal",
      }).code,
    ).toBe("remote_branch_unreachable");

    expect(
      classifyRemoteBranchFailure({
        ok: false,
        why: "missing",
        said: "git could not be run",
      }).code,
    ).toBe("no_git");
  });

  it("rejects option-like remote targets and passes -- separator and protocol.ext.allow=never", async () => {
    const calls: (readonly string[])[] = [];
    const fakeGit = async (args: readonly string[]) => {
      calls.push(args);
      return {
        ok: true as const,
        stdout:
          "ref: refs/heads/main\tHEAD\n1111111111111111111111111111111111111111\trefs/heads/main\n",
      };
    };

    const bad = await queryRemoteBranches(fakeGit, {
      cwd: "/tmp",
      target: "--upload-pack=sh -c id",
    });
    expect(bad.ok).toBe(false);
    expect(calls).toHaveLength(0);

    const good = await queryRemoteBranches(fakeGit, {
      cwd: "/tmp",
      target: "origin",
    });
    expect(good).toEqual({
      ok: true,
      branches: ["main"],
      defaultBranch: "main",
    });
    expect(calls[0]).toEqual([
      "-c",
      "protocol.ext.allow=never",
      "ls-remote",
      "--symref",
      "--",
      "origin",
      "HEAD",
      "refs/heads/*",
    ]);
  });

  it("falls back from HTTPS auth failure to SSH URL on the same machine, but stops early on timeout", async () => {
    const seenTargets: string[] = [];
    const authFallbackGit = async (args: readonly string[]) => {
      const target = expectPresent(args[args.indexOf("--") + 1]);
      seenTargets.push(target);
      if (target.startsWith("https://")) {
        return {
          ok: false as const,
          why: "refused" as const,
          said: "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
        };
      }
      return {
        ok: true as const,
        stdout:
          "ref: refs/heads/main\tHEAD\n1111111111111111111111111111111111111111\trefs/heads/main\n2222222222222222222222222222222222222222\trefs/heads/feat/ssh-fallback\n",
      };
    };

    const ok = await listMachineRemoteBranches(authFallbackGit, {
      fallbackCwd: "/tmp",
      repoRemoteUrl: "https://github.com/org/private.git",
    });
    expect(ok).toEqual({
      ok: true,
      branches: ["main", "feat/ssh-fallback"],
      defaultBranch: "main",
    });
    expect(seenTargets).toEqual([
      "https://github.com/org/private.git",
      "git@github.com:org/private.git",
    ]);

    const timeoutTargets: string[] = [];
    const timeoutGit = async (args: readonly string[]) => {
      timeoutTargets.push(expectPresent(args[args.indexOf("--") + 1]));
      return {
        ok: false as const,
        why: "timeout" as const,
        said: "list remote branches (no answer in 15000 ms)",
      };
    };
    const timedOut = await listMachineRemoteBranches(timeoutGit, {
      fallbackCwd: "/tmp",
      repoRemoteUrl: "https://github.com/org/slow.git",
      checkout: { path: "/tmp/repo", remoteName: "origin" },
    });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.failure.code).toBe("remote_branch_timeout");
    }
    expect(timeoutTargets).toEqual(["origin"]);
  });

  it("lists remote branches read-only from a bound local checkout without modifying dirty files", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      const root = tempDir("yuki-branches-local-");
      const bare = makeBareWithBranches(
        root,
        "demo",
        ["main", "develop", "feat/search", "release/1.0"],
        "main",
      );
      const checkout = join(root, "checkout");
      const remoteUrl = "https://127.0.0.1:1/org/demo.git";
      makeRepoWithRemote(checkout, remoteUrl);
      writeFileSync(join(checkout, "README.md"), "dirty local work\n");

      const { project } = await world.call<ProjectResults["createGit"]>(
        "projects",
        "createGit",
        { repos: [{ remoteUrl }] },
      );
      const repoId = expectPresent(expectPresent(project.repos)[0]).id;
      await world.call<ProjectResults["bindCheckout"]>(
        "projects",
        "bindCheckout",
        { projectId: project.id, repoId, path: checkout },
      );
      // Rewrite the remote URL locally after binding so real `git ls-remote` queries the local bare repo offline.
      git(checkout, "config", `url.${bare}.insteadOf`, remoteUrl);

      const listed = await world.call<ProjectResults["listRemoteBranches"]>(
        "projects",
        "listRemoteBranches",
        { projectId: project.id, repoId },
      );
      expect(listed.repoId).toBe(repoId);
      expect(listed.defaultBranch).toBe("main");
      expect(listed.branches).toEqual([
        "main",
        "develop",
        "feat/search",
        "release/1.0",
      ]);
      expect(readFileSync(join(checkout, "README.md"), "utf8")).toBe(
        "dirty local work\n",
      );

      // Local non-git project and unknown repoId are rejected
      const localDir = join(root, "plain-local");
      mkdirSync(localDir, { recursive: true });
      const { project: localProj } = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: localDir },
      );
      await refused(
        world.call("projects", "listRemoteBranches", {
          projectId: localProj.id,
          repoId: "r-any",
        }),
        "not_git_project",
      );
      await refused(
        world.call("projects", "listRemoteBranches", {
          projectId: project.id,
          repoId: "r-missing",
        }),
        "unknown_repo",
      );
    } finally {
      await world.stop();
    }
  });

  it("queries remote branches via an online bound SSH machine when primary is unbound, and reports offline bound machine clearly", async () => {
    const bareRoot = tempDir("yuki-branches-ssh-bare-");
    const remoteUrl = "https://127.0.0.1:1/org/intl-moderation.git";
    const bare = makeBareWithBranches(
      bareRoot,
      "intl-moderation",
      ["main", "staging", "feat/ssh-remote-branches"],
      "main",
    );

    const lab = await yard({}, (remoteHome) => {
      const remoteRepo = join(remoteHome, "intl-moderation");
      makeRepoWithRemote(remoteRepo, remoteUrl);
    });
    try {
      const added = await lab.lab({ name: "dev" });
      await lab.connect(added.host.id);
      await lab.standing(added.host.id, "connected");

      const { project } = await lab.world.call<ProjectResults["createGit"]>(
        "projects",
        "createGit",
        { repos: [{ remoteUrl }] },
      );
      const repoId = expectPresent(expectPresent(project.repos)[0]).id;

      // Bind checkout ONLY on remote SSH machine `dev` (primary remains unbound!)
      const remoteRepo = join(lab.home, "intl-moderation");
      await lab.world.call<ProjectResults["bindCheckout"]>(
        "projects",
        "bindCheckout",
        {
          projectId: project.id,
          repoId,
          machineId: added.host.machineId,
          path: remoteRepo,
        },
      );
      // Point the bound remote checkout at our local bare repo so `dev`'s daemon queries real git offline.
      git(remoteRepo, "config", `url.${bare}.insteadOf`, remoteUrl);

      // Querying without specifying machineId prefers the bound online SSH machine `dev`
      const listed = await lab.world.call<ProjectResults["listRemoteBranches"]>(
        "projects",
        "listRemoteBranches",
        { projectId: project.id, repoId },
      );
      expect(listed).toEqual({
        repoId,
        defaultBranch: "main",
        branches: ["main", "feat/ssh-remote-branches", "staging"],
        machineId: added.host.machineId,
      });

      // Disconnect `dev`: explicit machineId refuses with machine_offline, and default query reports remote_branch_bound_offline
      await lab.disconnect(added.host.id);
      await lab.standing(added.host.id, "disconnected");

      await refused(
        lab.world.call("projects", "listRemoteBranches", {
          projectId: project.id,
          repoId,
          machineId: added.host.machineId,
        }),
        "machine_offline",
      );

      await expect(
        lab.world.call("projects", "listRemoteBranches", {
          projectId: project.id,
          repoId,
        }),
      ).rejects.toMatchObject({
        problem: {
          code: "remote_branch_bound_offline",
          params: { machines: "dev" },
        },
      });
    } finally {
      await lab.close();
    }
  }, 30_000);

  it("returns classified auth error when scripted git fails authentication", async () => {
    const binDir = tempDir("yuki-fake-git-");
    const fakeGit = join(binDir, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        'echo "Permission denied (publickey)." >&2',
        'echo "fatal: Could not read from remote repository." >&2',
        "exit 128",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);

    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      git: fakeGit,
    });
    try {
      const { project } = await world.call<ProjectResults["createGit"]>(
        "projects",
        "createGit",
        { repos: [{ remoteUrl: "git@127.0.0.1:org/secret.git" }] },
      );
      const repoId = expectPresent(expectPresent(project.repos)[0]).id;
      await expect(
        world.call("projects", "listRemoteBranches", {
          projectId: project.id,
          repoId,
        }),
      ).rejects.toMatchObject({
        problem: {
          code: "remote_branch_auth",
          params: { detail: expect.stringContaining("Permission denied") },
        },
      });
    } finally {
      await world.stop();
    }
  });
});
