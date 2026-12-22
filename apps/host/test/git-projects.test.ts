/*
 * Cross-machine Git projects: sanitized repository identity, unbound creation, checkout
 * discovery and verification, shallow clone, per-machine config, in-place conversion from
 * local projects, read-only fetch baseline without touching the main checkout, and dispatch
 * validation.
 */
import {
  canonicalRepoKey,
  remoteUrlForProtocol,
  sanitizeGitRemote,
  type CloneView,
  type ProjectResults,
  type TaskResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareGitRemoteBase } from "../src/git-remotes";
import { gitHere } from "../src/tasks/workspace";
import { section, until } from "./client";
import { CLAUDE, World, refused, registryOf } from "./world";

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
    rmSync(dirs.pop()!, { recursive: true, force: true });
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
      expect(project.repos![0]!.canonicalKey).toBe("github.com/org/yuki");
      expect(project.repos![0]!.defaultBranch).toBe("main");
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

      const repoId = project.repos![0]!.id;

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
      expect(createdTask.tasks[0]!.projectId).toBe(project.id);
      expect(createdTask.tasks[0]!.machineId).toBe(bound.checkout.machineId);

      await refused(
        world.call("projects", "unbindCheckout", {
          projectId: project.id,
          repoId,
        }),
        "directory_in_use",
      );

      // Once task is cancelled, unbinding succeeds
      await world.call("tasks", "update", {
        taskId: createdTask.tasks[0]!.id,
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
      expect(converted.mode).toBe("git");
      expect(converted.machineId).toBeNull();
      expect(converted.repos?.[0]?.canonicalKey).toBe("github.com/org/app");
      expect(converted.checkouts?.[0]?.directory.path).toBe(repoDir);
      expect(
        world.host.product.tasks.board.find(taskBefore.tasks[0]!.id)?.projectId,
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
      const { project: directGit } = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: secondDir, asGit: true },
      );
      expect(directGit.mode).toBe("git");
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
