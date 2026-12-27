/*
 * The dependencies a worktree is given, cloned rather than installed over again: which directories
 * a project installs in, what its lockfile names a kept tree, and what a kept tree is worth.
 *
 * The install is this test's own — a `pnpm` of a few lines put on the PATH — so what is read here
 * is what `deps.ts` makes of an install that finished, of one that did not, and of a lockfile that
 * changed under a tree that was kept from the old one.
 */
import { expectPresent } from "../../../test/expect-present";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEPS_INSTALL_TIMEOUT_MS,
  type DepsInput,
  depsRoot,
  evictStale,
  findInstallPoints,
  insideWorktree,
  listCachedDeps,
  lockfileKey,
  MAX_KEPT_PER_DIRECTORY,
  prepareDeps,
} from "../src/deps";

const dirs: string[] = [];
let savedPath: string | undefined;

/** A directory of this test's, taken away afterwards. */
function somewhere(name: string): string {
  const base = mkdtempSync(join(tmpdir(), `yuki-deps-${name}-`));
  dirs.push(base);
  return base;
}

/** A project that installs, with a `pnpm` that makes a `node_modules` and says it finished. */
function project(name: string): string {
  const at = somewhere(name);
  // The same manifest every time: what a kept tree is a function of is these files' bytes, not
  // where the checkout happens to be.
  writeFileSync(join(at, "package.json"), `{ "name": "the-project" }\n`);
  writeFileSync(join(at, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  return at;
}

/**
 * The one kept tree of a project that installs at its own root: its directory's segment is empty, so
 * the entry's name is the lockfiles' alone, after the `@` that parts them.
 */
async function keptTree(cache: string, project: string): Promise<string> {
  return join(cache, "project", `@${await lockfileKey(project)}`);
}

/** The lock an install of that tree is done under. */
async function keptLock(cache: string, project: string): Promise<string> {
  return `${await keptTree(cache, project)}.lock`;
}

/** A `pnpm` of this test's, first on the PATH: it answers with what `body` says. */
function scriptPnpm(body: string): void {
  const bin = somewhere("bin");
  const file = join(bin, "pnpm");
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
}

/** Emulate a volume without reflinks and optionally intervene while a copy is in flight. */
function scriptCp(beforeCopy = ""): void {
  const real = execFileSync("sh", ["-c", "command -v cp"], {
    encoding: "utf8",
  }).trim();
  const bin = somewhere("cp-bin");
  const file = join(bin, "cp");
  writeFileSync(
    file,
    `#!/bin/sh
${beforeCopy}
case "$2" in
  --reflink=always)
    mkdir -p "$4"
    : > "$4/by-the-manager.txt"
    exit 1 ;;
  --reflink=auto) exec "${real}" -a --reflink=never "$3" "$4" ;;
esac
exec "${real}" "$@"
`,
  );
  chmodSync(file, 0o755);
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
}

beforeEach(() => {
  savedPath = process.env.PATH;
});

afterEach(() => {
  process.env.PATH = savedPath;
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const warnings: string[] = [];
const warn = (message: string): void => {
  warnings.push(message);
};

describe("the directories a project installs in", () => {
  it("finds the project's own lockfile, and a monorepo's below it", async () => {
    const at = somewhere("points");
    writeFileSync(join(at, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const front = join(at, "app", "front");
    mkdirSync(front, { recursive: true });
    writeFileSync(join(front, "yarn.lock"), "# yarn\n");
    const found = await findInstallPoints(at);
    expect(found).toEqual([
      { directory: ".", command: "pnpm install", lockfile: "pnpm-lock.yaml" },
    ]);
  });

  it("finds a nested lockfile when the project has none of its own", async () => {
    const at = somewhere("nested");
    const front = join(at, "app", "front");
    mkdirSync(front, { recursive: true });
    writeFileSync(join(front, "package-lock.json"), "{}\n");
    expect(await findInstallPoints(at)).toEqual([
      {
        directory: join("app", "front"),
        command: "npm install",
        lockfile: "package-lock.json",
      },
    ]);
  });

  it("does not look into an install's own tree or vendored/build directories", async () => {
    const at = somewhere("skip");
    for (const dir of [
      join(at, "node_modules", "someone"),
      join(at, "vendor", "pkg"),
      join(at, "dist", "bundle"),
      join(at, "build", "out"),
      join(at, ".venv", "lib"),
    ]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package-lock.json"), "{}\n");
    }
    expect(await findInstallPoints(at)).toEqual([]);
  });

  it("reads a directory with two lockfiles by the first the host knows", async () => {
    const at = somewhere("two");
    writeFileSync(join(at, "package-lock.json"), "{}\n");
    writeFileSync(join(at, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    expect(await findInstallPoints(at)).toEqual([
      { directory: ".", command: "pnpm install", lockfile: "pnpm-lock.yaml" },
    ]);
  });
});

describe("what a kept tree is a function of", () => {
  it("is the same for two directories made the same way", async () => {
    const one = project("one");
    const other = project("other");
    expect(await lockfileKey(one)).toBe(await lockfileKey(other));
  });

  it("changes when the lockfile does", async () => {
    const at = project("changed");
    const before = await lockfileKey(at);
    writeFileSync(
      join(at, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n# raised\n",
    );
    expect(await lockfileKey(at)).not.toBe(before);
  });

  it("is not the same as a directory that has no lockfile", async () => {
    const withOne = project("with");
    const without = somewhere("without");
    writeFileSync(join(without, "package.json"), `{ "name": "the-project" }\n`);
    expect(await lockfileKey(without)).not.toBe(await lockfileKey(withOne));
  });
});

async function warmCache(
  projectPath: string,
): Promise<Omit<DepsInput, "worktreePath">> {
  const input = {
    projectPath,
    cacheRoot: somewhere("cache"),
    projectId: "project",
    warn,
  };
  mkdirSync(join(projectPath, "node_modules"));
  writeFileSync(join(projectPath, "node_modules", "package"), "kept");
  expect(await prepareDeps({ ...input, worktreePath: projectPath })).toEqual({
    kind: "installed",
    directories: 1,
  });
  return input;
}

describe("giving a worktree its dependencies", () => {
  it("does nothing for a project that installs nothing", async () => {
    const at = somewhere("none");
    const cache = join(somewhere("cache-parent"), ".deps");
    const outcome = await prepareDeps({
      projectPath: at,
      worktreePath: at,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(outcome).toEqual({ kind: "none" });
    expect(existsSync(cache)).toBe(false);
  });

  it("installs once, and clones what it kept into the next worktree", async () => {
    scriptPnpm(
      `mkdir -p node_modules\nprintf installed > node_modules/by-the-manager.txt`,
    );
    const first = project("first");
    const second = project("second");
    const cache = somewhere("cache");

    const one = await prepareDeps({
      projectPath: first,
      worktreePath: first,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(one).toEqual({ kind: "installed", directories: 1 });
    expect(
      readFileSync(join(first, "node_modules", "by-the-manager.txt"), "utf8"),
    ).toBe("installed");
    // Kept, with the marker that says the install finished.
    const kept = await keptTree(cache, first);
    expect(existsSync(join(kept, ".yuki-deps.json"))).toBe(true);

    const two = await prepareDeps({
      projectPath: second,
      worktreePath: second,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(two).toEqual({ kind: "cloned", directories: 1 });
    expect(
      readFileSync(join(second, "node_modules", "by-the-manager.txt"), "utf8"),
    ).toBe("installed");
  });

  it("does not read a kept tree whose install never said it finished", async () => {
    const first = project("unmarked-first");
    const second = project("unmarked-second");
    const cache = somewhere("cache");
    scriptPnpm(
      `mkdir -p node_modules\nprintf installed > node_modules/by-the-manager.txt`,
    );

    await prepareDeps({
      projectPath: first,
      worktreePath: first,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    // The marker is what says an install finished: without it the entry is nobody's.
    const marker = join(await keptTree(cache, first), ".yuki-deps.json");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const two = await prepareDeps({
      projectPath: second,
      worktreePath: second,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(two).toEqual({ kind: "installed", directories: 1 });
  });

  it.each(["same", "changed"])(
    "ignores an old hollow cache when the lockfile is %s",
    async (lockfile) => {
      const first = project("legacy");
      const input = await warmCache(first);
      const entry = await keptTree(input.cacheRoot, first);
      const marker = join(entry, ".yuki-deps.json");
      writeFileSync(
        marker,
        JSON.stringify({
          directory: ".",
          lockfile: "pnpm-lock.yaml",
          command: "pnpm install",
          keptAt: new Date().toISOString(),
        }),
      );
      writeFileSync(join(entry, "node_modules", "package"), "");
      expect(await prepareDeps({ ...input, worktreePath: first })).toEqual({
        kind: "none",
      });
      const second = project("after-upgrade");
      if (lockfile === "changed") {
        writeFileSync(join(second, "pnpm-lock.yaml"), "changed");
      }
      const next = { ...input, worktreePath: second };
      // LayerFS can only use a completed snapshot. A cold worktree must start clean.
      expect(await prepareDeps({ ...next, cachedOnly: true })).toEqual({
        kind: "none",
      });
      expect(existsSync(join(second, "node_modules"))).toBe(false);
      scriptPnpm(
        "mkdir node_modules || exit 1\nprintf fresh > node_modules/package",
      );
      expect(await prepareDeps(next)).toEqual({
        kind: "installed",
        directories: 1,
      });
      const third = project("after-rebuild");
      if (lockfile === "changed") {
        writeFileSync(join(third, "pnpm-lock.yaml"), "changed");
      }
      expect(await prepareDeps({ ...input, worktreePath: third })).toEqual({
        kind: "cloned",
        directories: 1,
      });
      expect(readFileSync(join(third, "node_modules", "package"), "utf8")).toBe(
        "fresh",
      );
    },
  );

  it("installs again for a lockfile it has not kept", async () => {
    const first = project("raised-first");
    const second = project("raised-second");
    const cache = somewhere("cache");
    scriptPnpm(
      `mkdir -p node_modules\nprintf installed > node_modules/by-the-manager.txt`,
    );

    await prepareDeps({
      projectPath: first,
      worktreePath: first,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    // The same project, a dependency raised: a different tree, and nothing kept for it.
    writeFileSync(
      join(second, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n# a dependency raised\n",
    );

    const two = await prepareDeps({
      projectPath: second,
      worktreePath: second,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(two).toEqual({ kind: "installed", directories: 1 });
  });

  it("leaves the installed tree alone when the install fails", async () => {
    scriptPnpm(`printf 'no network\\n' >&2\nexit 1`);
    const at = project("fails");
    const cache = somewhere("cache");
    warnings.length = 0;

    const outcome = await prepareDeps({
      projectPath: at,
      worktreePath: at,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(outcome).toEqual({ kind: "none" });
    expect(warnings.join("\n")).toContain("did not finish");
    expect(existsSync(join(at, "node_modules"))).toBe(false);
  });

  it("takes from the kept tree without the worktree's copy reaching it", async () => {
    scriptPnpm(
      `mkdir -p node_modules\nprintf installed > node_modules/by-the-manager.txt`,
    );
    const first = project("shared-first");
    const second = project("shared-second");
    const cache = somewhere("cache");

    await prepareDeps({
      projectPath: first,
      worktreePath: first,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    await prepareDeps({
      projectPath: second,
      worktreePath: second,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });

    // Taken away, as a finished task's worktree is: what was kept stays for the task after it.
    rmSync(join(second, "node_modules"), { recursive: true, force: true });
    const keptFile = join(
      await keptTree(cache, first),
      "node_modules",
      "by-the-manager.txt",
    );
    expect(readFileSync(keptFile, "utf8")).toBe("installed");

    // Written into, the same: a kept tree is not a worktree's to change.
    writeFileSync(join(first, "node_modules", "by-the-manager.txt"), "changed");
    expect(readFileSync(keptFile, "utf8")).toBe("installed");
  });

  it("clones the whole tree where the filesystem cannot share its bytes", async () => {
    scriptPnpm(
      `mkdir -p node_modules\nprintf installed > node_modules/by-the-manager.txt`,
    );
    // A volume with no reflink of its own, as `ext4` and `tmpfs` have none: `cp` makes the
    // destination's files and fails, and only the plain copy it falls back to is the tree.
    scriptCp();
    const first = project("plain-first");
    const second = project("plain-second");
    const cache = somewhere("cache");

    const one = await prepareDeps({
      projectPath: first,
      worktreePath: first,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(one).toEqual({ kind: "installed", directories: 1 });
    // Kept is the tree that was installed, not the empty files a reflink attempt left.
    expect(
      readFileSync(
        join(
          await keptTree(cache, first),
          "node_modules",
          "by-the-manager.txt",
        ),
        "utf8",
      ),
    ).toBe("installed");

    const two = await prepareDeps({
      projectPath: second,
      worktreePath: second,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(two).toEqual({ kind: "cloned", directories: 1 });
    expect(
      readFileSync(join(second, "node_modules", "by-the-manager.txt"), "utf8"),
    ).toBe("installed");
    // Copied over the tree, not into it: nothing of the failed attempt is left beside the file.
    expect(readdirSync(join(second, "node_modules"))).toEqual([
      "by-the-manager.txt",
    ]);
  });

  it.skipIf(process.platform !== "linux")(
    "keeps a package with a read-only subdirectory without nesting the tree",
    async () => {
      const first = project("readonly");
      const cache = somewhere("cache");
      const kept = await keptTree(cache, first);
      const pkg = join(first, "node_modules", "pkg");
      mkdirSync(join(pkg, "lib"), { recursive: true });
      writeFileSync(join(pkg, "index.js"), "installed");
      chmodSync(pkg, 0o555);
      // Even an empty directory under a read-only parent can survive a failed copy.
      scriptCp(`if [ "$2" = "--reflink=always" ]; then
  mkdir -p "$4/pkg/lib"
  chmod 555 "$4/pkg"
  exit 1
fi`);
      try {
        const result = await prepareDeps({
          projectPath: first,
          worktreePath: first,
          cacheRoot: cache,
          projectId: "project",
          warn,
        });
        expect(result).toEqual({ kind: "installed", directories: 1 });
        expect(readdirSync(join(kept, "node_modules"))).toEqual(["pkg"]);
        expect(
          readFileSync(join(kept, "node_modules/pkg/index.js"), "utf8"),
        ).toBe("installed");
      } finally {
        for (const path of [
          pkg,
          join(kept, "node_modules/pkg"),
          join(kept, "node_modules/node_modules/pkg"),
        ]) {
          if (existsSync(path)) chmodSync(path, 0o755);
        }
      }
    },
  );

  it("leaves a dangling dependency link alone even when the cache is warm", async () => {
    const first = project("link-first");
    const second = project("link-second");
    const input = await warmCache(first);
    const target = join(second, "node_modules");
    symlinkSync("../missing", target);
    expect(await prepareDeps({ ...input, worktreePath: second })).toEqual({
      kind: "none",
    });
    expect(readlinkSync(target)).toBe("../missing");
  });

  it.each(["hit", "seed"])(
    "preserves a concurrent install during a cache %s",
    async (mode) => {
      const first = project("race-first");
      const second = project("race-second");
      const input = await warmCache(first);
      if (mode === "seed") {
        writeFileSync(join(second, "pnpm-lock.yaml"), "changed");
      }
      const target = join(second, "node_modules");
      scriptPnpm("printf ran > installer");
      // A different installer wins the destination while the copy is in flight.
      scriptCp(`mkdir "${target}" && printf local > "${target}/mine"
${mode === "hit" ? "exit 1" : ""}`);
      const result = await prepareDeps({ ...input, worktreePath: second });
      expect(readdirSync(target)).toEqual(["mine"]);
      expect(result).toEqual({ kind: "none" });
      expect(existsSync(join(second, "installer"))).toBe(false);
    },
  );

  it("does not publish a partial copy or mark it complete", async () => {
    const first = project("partial");
    const cache = somewhere("cache");
    const input = {
      projectPath: first,
      worktreePath: first,
      cacheRoot: cache,
      projectId: "project",
      warn,
    };
    const modules = join(first, "node_modules");
    mkdirSync(modules);
    writeFileSync(join(modules, "package"), "installed");
    scriptCp(`mkdir -p "$4"
: > "$4/package"
exit 1`);
    expect(await prepareDeps(input)).toEqual({ kind: "none" });
    expect(
      existsSync(join(await keptTree(cache, first), ".yuki-deps.json")),
    ).toBe(false);
    expect(readFileSync(join(modules, "package"), "utf8")).toBe("installed");
  });

  it("cleans up a failed read-only copy without following package links", async () => {
    const input = await warmCache(project("readonly-first"));
    const second = project("readonly-second");
    const outside = somewhere("link-target");
    chmodSync(outside, 0o555);
    scriptCp(`mkdir -p "$4/pkg"
ln -s "${outside}" "$4/pkg/link"
chmod 555 "$4/pkg"
exit 1`);
    try {
      expect(await prepareDeps({ ...input, worktreePath: second })).toEqual({
        kind: "none",
      });
      expect(readdirSync(second).sort()).toEqual([
        "package.json",
        "pnpm-lock.yaml",
      ]);
      expect(statSync(outside).mode & 0o777).toBe(0o555);
    } finally {
      chmodSync(outside, 0o755);
      for (const name of readdirSync(second)) {
        const dir = join(second, name, "pkg");
        if (existsSync(dir)) {
          chmodSync(dir, 0o755);
        }
      }
    }
  });

  it("can discard a read-only seed after a failed install and evict its cache", async () => {
    const first = project("readonly-seed");
    const input = await warmCache(first);
    const kept = join(await keptTree(input.cacheRoot, first), "node_modules");
    const second = project("failed-install");
    const target = join(second, "node_modules");
    writeFileSync(join(second, "pnpm-lock.yaml"), "changed");
    scriptPnpm("test -f node_modules/package && touch seeded\nexit 1");
    chmodSync(kept, 0o555);
    try {
      await prepareDeps({ ...input, worktreePath: second });
      expect(existsSync(join(second, "seeded"))).toBe(true);
      expect(existsSync(target)).toBe(false);
      expect(await evictStale(input.cacheRoot, 0)).toBe(1);
    } finally {
      for (const dir of [kept, target]) {
        if (existsSync(dir)) chmodSync(dir, 0o755);
      }
    }
  });

  it("leaves a replacement alone when the installer fails after seeding", async () => {
    const first = project("replace-first");
    const second = project("replace-second");
    const input = await warmCache(first);
    writeFileSync(join(second, "pnpm-lock.yaml"), "changed");
    scriptPnpm(`mv node_modules previous || exit 2
mkdir node_modules
printf local > node_modules/mine
exit 1`);
    expect(await prepareDeps({ ...input, worktreePath: second })).toEqual({
      kind: "none",
    });
    expect(readFileSync(join(second, "node_modules", "mine"), "utf8")).toBe(
      "local",
    );
  });

  it("installs once for two tasks of one project that start together", async () => {
    // Slow enough that the second task finds the lock taken rather than the tree kept.
    scriptPnpm(
      `mkdir -p node_modules\nsleep 0.5\nprintf installed > node_modules/by-the-manager.txt`,
    );
    const first = project("racing-first");
    const second = project("racing-second");
    const cache = somewhere("cache");

    const outcomes = await Promise.all([
      prepareDeps({
        projectPath: first,
        worktreePath: first,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
      prepareDeps({
        projectPath: second,
        worktreePath: second,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ]);

    // One install, one clone: the task that came second waited for the first's install instead of
    // making the same tree beside it.
    expect(outcomes.map((one) => one.kind).sort()).toEqual([
      "cloned",
      "installed",
    ]);
    for (const at of [first, second]) {
      expect(
        readFileSync(join(at, "node_modules", "by-the-manager.txt"), "utf8"),
      ).toBe("installed");
    }
    // And the lock is given up, not left for the task after them.
    const lock = await keptLock(cache, first);
    expect(existsSync(lock)).toBe(false);
  });

  it("takes the lock a task that died left behind", async () => {
    scriptPnpm(
      `mkdir -p node_modules\nprintf installed > node_modules/by-the-manager.txt`,
    );
    const at = project("died");
    const cache = somewhere("cache");
    mkdirSync(join(cache, "project"), { recursive: true });
    const lock = await keptLock(cache, at);
    writeFileSync(lock, "the task that held this never finished\n");
    const hours = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(lock, hours, hours);

    const outcome = await prepareDeps({
      projectPath: at,
      worktreePath: at,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(outcome).toEqual({ kind: "installed", directories: 1 });
    expect(existsSync(lock)).toBe(false);
  });

  it("clones when the marker is there even if the lock was left behind", async () => {
    // Keeper wrote the marker and died before release: waiters must clone, not install again, and
    // must clear the lock so a later raised lockfile is not blocked by it.
    scriptPnpm(
      `mkdir -p node_modules\nprintf installed > node_modules/by-the-manager.txt`,
    );
    const first = project("marker-lock-first");
    const second = project("marker-lock-second");
    const cache = somewhere("cache");
    await prepareDeps({
      projectPath: first,
      worktreePath: first,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    const lock = await keptLock(cache, first);
    writeFileSync(lock, "the keeper never released\n");

    const outcome = await prepareDeps({
      projectPath: second,
      worktreePath: second,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(outcome).toEqual({ kind: "cloned", directories: 1 });
    expect(
      readFileSync(join(second, "node_modules", "by-the-manager.txt"), "utf8"),
    ).toBe("installed");
    expect(existsSync(lock)).toBe(false);
  });

  it("installs once for three tasks that start together, the other two cloning", async () => {
    // Slow enough that both waiters find the lock taken; once the marker is written they must both
    // clone without one of them holding the lock across its copy (which would push the other into
    // a second install).
    scriptPnpm(
      `mkdir -p node_modules\nsleep 0.8\nprintf installed > node_modules/by-the-manager.txt`,
    );
    const trees = [
      project("triple-a"),
      project("triple-b"),
      project("triple-c"),
    ];
    const cache = somewhere("cache");

    const outcomes = await Promise.all(
      trees.map((at) =>
        prepareDeps({
          projectPath: at,
          worktreePath: at,
          cacheRoot: cache,
          projectId: "project",
          warn,
        }),
      ),
    );

    expect(outcomes.map((one) => one.kind).sort()).toEqual([
      "cloned",
      "cloned",
      "installed",
    ]);
    for (const at of trees) {
      expect(
        readFileSync(join(at, "node_modules", "by-the-manager.txt"), "utf8"),
      ).toBe("installed");
    }
    const firstTree = expectPresent(trees[0]);
    const lock = await keptLock(cache, firstTree);
    expect(existsSync(lock)).toBe(false);
  });

  it("keeps a tree of its own for each directory that installs the same lockfile", async () => {
    // A monorepo whose two apps pin the same versions: one set of lockfile bytes, two installs that
    // are not the same tree, since what a package's own script writes depends on where it runs.
    scriptPnpm(
      `mkdir -p node_modules\nprintf "$(basename "$PWD")" > node_modules/by-the-manager.txt`,
    );
    const at = somewhere("two-apps");
    for (const one of ["a", "b"]) {
      mkdirSync(join(at, "apps", one), { recursive: true });
      writeFileSync(
        join(at, "apps", one, "package.json"),
        `{ "name": "the-project" }\n`,
      );
      writeFileSync(
        join(at, "apps", one, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n",
      );
    }
    const cache = somewhere("cache");

    const outcome = await prepareDeps({
      projectPath: at,
      worktreePath: at,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(outcome).toEqual({ kind: "installed", directories: 2 });
    for (const one of ["a", "b"]) {
      expect(
        readFileSync(
          join(at, "apps", one, "node_modules", "by-the-manager.txt"),
          "utf8",
        ),
      ).toBe(one);
    }
    // Two kept trees under one project, each named after the directory it was kept from.
    const key = await lockfileKey(join(at, "apps", "a"));
    expect(readdirSync(join(cache, "project")).sort()).toEqual([
      `apps+a@${key}`,
      `apps+b@${key}`,
    ]);
  });

  it("does not clone a tree kept from another directory", async () => {
    scriptPnpm(
      `mkdir -p node_modules\nprintf installed > node_modules/by-the-manager.txt`,
    );
    const at = project("named-first");
    const cache = somewhere("cache");

    await prepareDeps({
      projectPath: at,
      worktreePath: at,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    // A tree whose marker names a directory that is not this one is nobody's here: it is installed
    // and kept again rather than cloned into a place it was never installed for.
    const marker = join(await keptTree(cache, at), ".yuki-deps.json");
    const contents: unknown = JSON.parse(readFileSync(marker, "utf8"));
    expect.assert(typeof contents === "object" && contents !== null);
    writeFileSync(
      marker,
      JSON.stringify({ ...contents, directory: "apps/elsewhere" }),
    );
    rmSync(join(at, "node_modules"), { recursive: true, force: true });

    const outcome = await prepareDeps({
      projectPath: at,
      worktreePath: at,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    expect(outcome).toEqual({ kind: "installed", directories: 1 });
  });
});

describe("taking away what nothing asks for", () => {
  it("evicts a tree whose marker is old, and keeps a recent one", async () => {
    const cache = somewhere("cache");
    const old = join(cache, "project", "old");
    const recent = join(cache, "project", "recent");
    for (const at of [old, recent]) {
      mkdirSync(join(at, "node_modules"), { recursive: true });
      writeFileSync(join(at, ".yuki-deps.json"), "{}\n");
    }
    const long = 40 * 24 * 60 * 60 * 1000;
    const old_ = new Date(Date.now() - long * 2);
    utimesSync(join(old, ".yuki-deps.json"), old_, old_);

    expect(await evictStale(cache, long)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  it("leaves a tree an install is holding where it is", async () => {
    const cache = somewhere("cache");
    const held = join(cache, "project", "held");
    mkdirSync(join(held, "node_modules"), { recursive: true });
    // An install still cloning into its entry: no marker yet, and the lock in its hand.
    writeFileSync(`${held}.lock`, "a task is installing here\n");

    expect(await evictStale(cache, 0)).toBe(0);
    expect(existsSync(held)).toBe(true);

    rmSync(`${held}.lock`);
    expect(await evictStale(cache, 0)).toBe(1);
    expect(existsSync(held)).toBe(false);
  });

  it("takes away a tree whose install died holding the lock", async () => {
    const cache = somewhere("cache");
    const held = join(cache, "project", "held");
    mkdirSync(join(held, "node_modules"), { recursive: true });
    const lock = `${held}.lock`;
    writeFileSync(lock, "the task that held this never finished\n");
    // Older than an install may run, plus the slack `hold` allows before it takes a dead lock.
    const dead = new Date(
      Date.now() - (DEPS_INSTALL_TIMEOUT_MS + 6 * 60 * 1000),
    );
    utimesSync(lock, dead, dead);

    expect(await evictStale(cache, 0)).toBe(1);
    expect(existsSync(held)).toBe(false);
    expect(existsSync(lock)).toBe(false);
  });

  it("drops a dead lock and keeps the tree it had already finished", async () => {
    const cache = somewhere("cache");
    const kept = join(cache, "project", "kept");
    mkdirSync(join(kept, "node_modules"), { recursive: true });
    writeFileSync(join(kept, ".yuki-deps.json"), "{}\n");
    const lock = `${kept}.lock`;
    writeFileSync(lock, "the keeper never released\n");
    const dead = new Date(
      Date.now() - (DEPS_INSTALL_TIMEOUT_MS + 6 * 60 * 1000),
    );
    utimesSync(lock, dead, dead);

    const month = 40 * 24 * 60 * 60 * 1000;
    expect(await evictStale(cache, month)).toBe(0);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it("evicts an entry whose install never finished", async () => {
    const cache = somewhere("cache");
    const half = join(cache, "project", "half");
    mkdirSync(join(half, "node_modules"), { recursive: true });
    expect(await evictStale(cache, 0)).toBe(1);
    expect(existsSync(half)).toBe(false);
  });

  it("says nothing was evicted where there is no cache at all", async () => {
    expect(await evictStale(join(somewhere("absent"), ".deps"), 0)).toBe(0);
  });

  it("evicts excess snapshots per directory by LRU while keeping other directories", async () => {
    const cache = somewhere("cache-lru");
    const now = Date.now();
    const makeEntry = (
      name: string,
      directory: string | undefined,
      ageMs: number,
    ) => {
      const at = join(cache, "project", name);
      mkdirSync(join(at, "node_modules"), { recursive: true });
      writeFileSync(
        join(at, ".yuki-deps.json"),
        `${JSON.stringify(directory === undefined ? {} : { directory })}\n`,
      );
      const t = new Date(now - ageMs);
      utimesSync(join(at, ".yuki-deps.json"), t, t);
      return at;
    };

    // 4 root entries (including 1 legacy unnamed root entry) + 2 nested entries.
    const legacy = makeEntry("legacy0000000001", undefined, 40_000);
    const rootOld = makeEntry("@0000000000000002", ".", 30_000);
    const rootMid = makeEntry("@0000000000000003", ".", 20_000);
    const rootNew = makeEntry("@0000000000000004", ".", 10_000);
    const frontA = makeEntry("app+front@00000001", "app/front", 35_000);
    const frontB = makeEntry("app+front@00000002", "app/front", 15_000);

    const month = 30 * 24 * 60 * 60 * 1000;
    expect(await evictStale(cache, month, now, 2)).toBe(2);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(rootOld)).toBe(false);
    expect(existsSync(rootMid)).toBe(true);
    expect(existsSync(rootNew)).toBe(true);
    expect(existsSync(frontA)).toBe(true);
    expect(existsSync(frontB)).toBe(true);
  });
});

describe("incremental sibling seeding and per-directory pruning", () => {
  it("seeds a changed lockfile install from the latest sibling and cleans up on failure", async () => {
    const first = project("seed-first");
    const second = project("seed-second");
    const third = project("seed-third");
    const cache = somewhere("cache-seed");

    // 1. Initial install creates a base package file in node_modules.
    scriptPnpm(
      `mkdir -p node_modules\nprintf base-pkg > node_modules/shared.txt\nprintf v1 > node_modules/ver.txt`,
    );
    expect(
      await prepareDeps({
        projectPath: first,
        worktreePath: first,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "installed", directories: 1 });

    // 2. Second worktree raises lockfile: installer asserts shared.txt was already seeded!
    writeFileSync(
      join(second, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n# bump v2\n",
    );
    scriptPnpm(
      `test -f node_modules/shared.txt || { echo "missing seed" >&2; exit 2; }\nprintf v2 > node_modules/ver.txt`,
    );
    expect(
      await prepareDeps({
        projectPath: second,
        worktreePath: second,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "installed", directories: 1 });
    expect(
      readFileSync(join(second, "node_modules", "shared.txt"), "utf8"),
    ).toBe("base-pkg");
    expect(readFileSync(join(second, "node_modules", "ver.txt"), "utf8")).toBe(
      "v2",
    );

    // 3. Third worktree raises lockfile again, but install fails: seeded node_modules MUST be removed.
    writeFileSync(
      join(third, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n# bump v3 fails\n",
    );
    scriptPnpm(`exit 1`);
    expect(
      await prepareDeps({
        projectPath: third,
        worktreePath: third,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "none" });
    expect(existsSync(join(third, "node_modules"))).toBe(false);
  });

  it("refreshes LRU mtime on clone and prunes overflow immediately on keep", async () => {
    const cache = somewhere("cache-prune");
    scriptPnpm(`mkdir -p node_modules\nprintf ok > node_modules/ok.txt`);

    const makeWorktree = (label: string) => {
      const wt = project(`prune-${label}`);
      writeFileSync(
        join(wt, "pnpm-lock.yaml"),
        `lockfileVersion: '9.0'\n# ${label}\n`,
      );
      return wt;
    };

    const wts = Array.from({ length: MAX_KEPT_PER_DIRECTORY + 1 }, (_, idx) =>
      makeWorktree(`v${String(idx + 1)}`),
    );
    const entries: string[] = [];

    for (let i = 0; i < MAX_KEPT_PER_DIRECTORY; i++) {
      const wt = expectPresent(wts[i]);
      await prepareDeps({
        projectPath: wt,
        worktreePath: wt,
        cacheRoot: cache,
        projectId: "project",
        warn,
      });
      const entry = await keptTree(cache, wt);
      entries.push(entry);
      // Stagger mtimes cleanly so ordering is deterministic: v1 oldest, v2 middle, v3 newest.
      const t = new Date(Date.now() - (MAX_KEPT_PER_DIRECTORY - i) * 60_000);
      utimesSync(join(entry, ".yuki-deps.json"), t, t);
    }

    // Clone v1 into a fresh worktree: its marker mtime is refreshed so v2 becomes the LRU victim!
    const cloneV1 = makeWorktree("v1");
    expect(
      await prepareDeps({
        projectPath: cloneV1,
        worktreePath: cloneV1,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "cloned", directories: 1 });

    // Installing v4 pushes the directory over MAX_KEPT_PER_DIRECTORY and immediately prunes v2.
    const wt4 = expectPresent(wts[MAX_KEPT_PER_DIRECTORY]);
    await prepareDeps({
      projectPath: wt4,
      worktreePath: wt4,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    const entry4 = await keptTree(cache, wt4);

    const remaining = readdirSync(join(cache, "project")).filter(
      (name) => !name.endsWith(".lock"),
    );
    expect(remaining).toHaveLength(MAX_KEPT_PER_DIRECTORY);
    expect(existsSync(expectPresent(entries[0]))).toBe(true); // v1 survived because clone refreshed its LRU!
    expect(existsSync(expectPresent(entries[1]))).toBe(false); // v2 was least recently used -> pruned!
    expect(existsSync(expectPresent(entries[2]))).toBe(true);
    expect(existsSync(entry4)).toBe(true);
  });
});

describe("where a worktree's dependencies may go", () => {
  it("keeps the cache inside the worktrees directory, on its filesystem", () => {
    // Beside the worktrees, not under the data directory: a clone is only cheap when it is on the
    // same filesystem as the worktree it is cloned into.
    expect(depsRoot("/worktrees")).toBe("/worktrees/.deps");
  });

  it("takes the worktree itself and a directory below it", () => {
    expect(insideWorktree("/worktree", ".")).toBe(true);
    expect(insideWorktree("/worktree", "app/front")).toBe(true);
  });

  it("refuses a way out of it", () => {
    expect(insideWorktree("/worktree", "..")).toBe(false);
    expect(insideWorktree("/worktree", "../elsewhere")).toBe(false);
    expect(insideWorktree("/worktree", "")).toBe(false);
  });
});

describe("workspace sub-package dependencies", () => {
  function workspaceProject(name: string): string {
    const at = project(name);
    writeFileSync(
      join(at, "pnpm-workspace.yaml"),
      "packages:\n  - apps/*\n  - packages/*\n",
    );
    mkdirSync(join(at, "apps", "client"), { recursive: true });
    writeFileSync(
      join(at, "apps", "client", "package.json"),
      '{ "name": "@app/client" }\n',
    );
    mkdirSync(join(at, "packages", "shared"), { recursive: true });
    writeFileSync(
      join(at, "packages", "shared", "package.json"),
      '{ "name": "@app/shared" }\n',
    );
    mkdirSync(join(at, "tools", "standalone"), { recursive: true });
    writeFileSync(
      join(at, "tools", "standalone", "package.json"),
      '{ "name": "standalone" }\n',
    );
    writeFileSync(
      join(at, "tools", "standalone", "yarn.lock"),
      "# separate lockfile\n",
    );
    return at;
  }

  it("keeps and clones workspace sub-package node_modules, strips in-tree .pnpm-store from cache, and skips v2 markers", async () => {
    scriptPnpm(`
mkdir -p node_modules/.pnpm/jsqr@1.4.0/node_modules/jsqr
printf 'export default 1;\n' > node_modules/.pnpm/jsqr@1.4.0/node_modules/jsqr/index.js
mkdir -p node_modules/.pnpm-store/v11
printf 'blob' > node_modules/.pnpm-store/v11/blob
mkdir -p apps/client/node_modules
ln -s ../../../node_modules/.pnpm/jsqr@1.4.0/node_modules/jsqr apps/client/node_modules/jsqr
mkdir -p packages/shared/node_modules
printf 'shared-dep' > packages/shared/node_modules/helper.txt
mkdir -p tools/standalone/node_modules
printf 'separate' > tools/standalone/node_modules/only-here.txt
`);
    const first = workspaceProject("ws-first");
    const second = workspaceProject("ws-second");
    const cache = somewhere("ws-cache");

    expect(
      await prepareDeps({
        projectPath: first,
        worktreePath: first,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "installed", directories: 1 });

    // Original worktree keeps whatever the installer placed, while cache omits in-tree .pnpm-store
    // and excludes independent nested lockfile projects.
    expect(
      existsSync(join(first, "node_modules", ".pnpm-store", "v11", "blob")),
    ).toBe(true);
    const entry = await keptTree(cache, first);
    expect(existsSync(join(entry, "node_modules", ".pnpm-store"))).toBe(false);
    expect(existsSync(join(entry, "workspaces", "tools", "standalone"))).toBe(
      false,
    );

    expect(
      await prepareDeps({
        projectPath: second,
        worktreePath: second,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "cloned", directories: 1 });

    expect(
      readlinkSync(join(second, "apps", "client", "node_modules", "jsqr")),
    ).toBe("../../../node_modules/.pnpm/jsqr@1.4.0/node_modules/jsqr");
    expect(
      readFileSync(
        join(second, "apps", "client", "node_modules", "jsqr", "index.js"),
        "utf8",
      ),
    ).toBe("export default 1;\n");
    expect(
      readFileSync(
        join(second, "packages", "shared", "node_modules", "helper.txt"),
        "utf8",
      ),
    ).toBe("shared-dep");
    expect(existsSync(join(second, "node_modules", ".pnpm-store"))).toBe(false);
    expect(
      existsSync(join(second, "tools", "standalone", "node_modules")),
    ).toBe(false);

    // Pre-upgrade v2 markers only cached root node_modules and must be ignored.
    const markerPath = join(entry, ".yuki-deps.json");
    const parsed: unknown = JSON.parse(readFileSync(markerPath, "utf8"));
    expect.assert(typeof parsed === "object" && parsed !== null);
    writeFileSync(markerPath, JSON.stringify({ ...parsed, version: 2 }));
    expect(await listCachedDeps(cache, "project")).toEqual([]);
    const third = workspaceProject("ws-third");
    expect(
      await prepareDeps({
        projectPath: third,
        worktreePath: third,
        cacheRoot: cache,
        projectId: "project",
        cachedOnly: true,
        warn,
      }),
    ).toEqual({ kind: "none" });
    expect(existsSync(join(third, "node_modules"))).toBe(false);
    expect(existsSync(join(third, "apps", "client", "node_modules"))).toBe(
      false,
    );
  });

  it("seeds and rolls back workspace sub-package node_modules when a sibling-seeded install fails", async () => {
    scriptPnpm(`
mkdir -p node_modules apps/client/node_modules
printf 'root-v1' > node_modules/root.txt
printf 'client-v1' > apps/client/node_modules/client.txt
`);
    const first = workspaceProject("ws-seed-first");
    const second = workspaceProject("ws-seed-second");
    const cache = somewhere("ws-seed-cache");

    expect(
      await prepareDeps({
        projectPath: first,
        worktreePath: first,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "installed", directories: 1 });

    writeFileSync(
      join(second, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n# bump\n",
    );
    scriptPnpm(
      `test -f apps/client/node_modules/client.txt && touch saw-client-seed\nexit 1`,
    );
    expect(
      await prepareDeps({
        projectPath: second,
        worktreePath: second,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "none" });
    expect(existsSync(join(second, "saw-client-seed"))).toBe(true);
    expect(existsSync(join(second, "node_modules"))).toBe(false);
    expect(existsSync(join(second, "apps", "client", "node_modules"))).toBe(
      false,
    );
  });

  it("relocates pnpm workspace state paths when cloning and when reusing pre-seeded worktrees", async () => {
    const first = workspaceProject("ws-state-first");
    const second = workspaceProject("ws-state-second");
    const third = workspaceProject("ws-state-third");
    const cache = somewhere("ws-state-cache");
    scriptPnpm(`
mkdir -p node_modules apps/client/node_modules
cat > node_modules/.pnpm-workspace-state-v1.json <<EOF
{
  "projects": {
    "$PWD": { "name": "root" },
    "$PWD/apps/client": { "name": "@app/client" }
  },
  "validation": {
    "files": {
      "$PWD/pnpm-lock.yaml": { "size": 10, "digest": "abc" }
    }
  }
}
EOF
`);

    expect(
      await prepareDeps({
        projectPath: first,
        worktreePath: first,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "installed", directories: 1 });

    // Cloned worktree gets its own relocated paths in .pnpm-workspace-state-v1.json.
    expect(
      await prepareDeps({
        projectPath: second,
        worktreePath: second,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "cloned", directories: 1 });
    const secondState = JSON.parse(
      readFileSync(
        join(second, "node_modules", ".pnpm-workspace-state-v1.json"),
        "utf8",
      ),
    ) as {
      projects: Record<string, unknown>;
      validation: { files: Record<string, unknown> };
    };
    const secondReal = realpathSync(second);
    expect(Object.keys(secondState.projects).sort()).toEqual([
      secondReal,
      join(secondReal, "apps", "client"),
    ]);
    expect(Object.keys(secondState.validation.files)).toEqual([
      join(secondReal, "pnpm-lock.yaml"),
    ]);

    // Pre-seeded worktree (like a LayerFS fork mounted at a different path from its seed dir)
    // also gets its workspace state paths relocated on prepareDeps.
    mkdirSync(join(third, "node_modules"), { recursive: true });
    writeFileSync(
      join(third, "node_modules", ".pnpm-workspace-state-v1.json"),
      JSON.stringify({
        projects: {
          "/seed/tmp-dir": { name: "root" },
          "/seed/tmp-dir/apps/client": { name: "@app/client" },
        },
        validation: {
          files: {
            "/seed/tmp-dir/pnpm-lock.yaml": { size: 10, digest: "abc" },
          },
        },
      }),
    );
    await prepareDeps({
      projectPath: third,
      worktreePath: third,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    const thirdState = JSON.parse(
      readFileSync(
        join(third, "node_modules", ".pnpm-workspace-state-v1.json"),
        "utf8",
      ),
    ) as {
      projects: Record<string, unknown>;
      validation: { files: Record<string, unknown> };
    };
    const thirdReal = realpathSync(third);
    expect(Object.keys(thirdState.projects).sort()).toEqual([
      thirdReal,
      join(thirdReal, "apps", "client"),
    ]);
    expect(Object.keys(thirdState.validation.files)).toEqual([
      join(thirdReal, "pnpm-lock.yaml"),
    ]);
  });

  it("backfills missing workspace sub-package node_modules on an occupied root when v3 cache lockfile matches, and skips on mismatch or unreadable state", async () => {
    const first = workspaceProject("ws-backfill-first");
    const preUpgrade = workspaceProject("ws-backfill-pre");
    const mismatched = workspaceProject("ws-backfill-mismatch");
    const corrupt = workspaceProject("ws-backfill-corrupt");
    const cache = somewhere("ws-backfill-cache");
    scriptPnpm(`
mkdir -p node_modules apps/client/node_modules packages/shared/node_modules
printf 'root-v3' > node_modules/root.txt
printf 'client-v3' > apps/client/node_modules/client.txt
printf 'shared-v3' > packages/shared/node_modules/shared.txt
cat > node_modules/.pnpm-workspace-state-v1.json <<EOF
{
  "projects": {
    "$PWD": { "name": "root" },
    "$PWD/apps/client": { "name": "@app/client" },
    "$PWD/packages/shared": { "name": "@app/shared" }
  },
  "validation": {
    "lockfile": "digest-match",
    "files": {
      "$PWD/pnpm-lock.yaml": { "size": 10, "digest": "digest-match" }
    }
  }
}
EOF
`);
    expect(
      await prepareDeps({
        projectPath: first,
        worktreePath: first,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "installed", directories: 1 });

    // Simulate a pre-upgrade v2 LayerFS task worktree: root node_modules exists with the same
    // lockfile digest, but workspace sub-package node_modules directories are missing.
    mkdirSync(join(preUpgrade, "node_modules"), { recursive: true });
    writeFileSync(join(preUpgrade, "node_modules", "root.txt"), "root-v2");
    writeFileSync(
      join(preUpgrade, "node_modules", ".pnpm-workspace-state-v1.json"),
      JSON.stringify({
        projects: {
          "/old/task-240": { name: "root" },
          "/old/task-240/apps/client": { name: "@app/client" },
          "/old/task-240/packages/shared": { name: "@app/shared" },
        },
        validation: {
          lockfile: "digest-match",
          files: {
            "/old/task-240/pnpm-lock.yaml": {
              size: 10,
              digest: "digest-match",
            },
          },
        },
      }),
    );
    expect(
      await prepareDeps({
        projectPath: preUpgrade,
        worktreePath: preUpgrade,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "cloned", directories: 1 });
    expect(
      readFileSync(join(preUpgrade, "node_modules", "root.txt"), "utf8"),
    ).toBe("root-v2");
    expect(
      readFileSync(
        join(preUpgrade, "apps", "client", "node_modules", "client.txt"),
        "utf8",
      ),
    ).toBe("client-v3");
    expect(
      readFileSync(
        join(preUpgrade, "packages", "shared", "node_modules", "shared.txt"),
        "utf8",
      ),
    ).toBe("shared-v3");
    const preState = JSON.parse(
      readFileSync(
        join(preUpgrade, "node_modules", ".pnpm-workspace-state-v1.json"),
        "utf8",
      ),
    ) as { projects: Record<string, unknown> };
    expect(Object.keys(preState.projects)).toContain(realpathSync(preUpgrade));

    // Lockfile digest mismatch: must NOT mix sub-package node_modules from a different lockfile.
    mkdirSync(join(mismatched, "node_modules"), { recursive: true });
    writeFileSync(
      join(mismatched, "node_modules", ".pnpm-workspace-state-v1.json"),
      JSON.stringify({
        projects: { "/old/other": { name: "root" } },
        validation: { lockfile: "digest-different" },
      }),
    );
    expect(
      await prepareDeps({
        projectPath: mismatched,
        worktreePath: mismatched,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "none" });
    expect(existsSync(join(mismatched, "apps", "client", "node_modules"))).toBe(
      false,
    );

    // Unreadable/corrupt workspace state JSON means unknown: must NOT backfill blindly.
    mkdirSync(join(corrupt, "node_modules"), { recursive: true });
    writeFileSync(
      join(corrupt, "node_modules", ".pnpm-workspace-state-v1.json"),
      "{not-valid-json",
    );
    expect(
      await prepareDeps({
        projectPath: corrupt,
        worktreePath: corrupt,
        cacheRoot: cache,
        projectId: "project",
        warn,
      }),
    ).toEqual({ kind: "none" });
    expect(existsSync(join(corrupt, "apps", "client", "node_modules"))).toBe(
      false,
    );
  });

  it("relocates rootless pnpm workspace state paths using validation.files lockfile key", async () => {
    const wt = workspaceProject("ws-rootless");
    const cache = somewhere("ws-rootless-cache");
    mkdirSync(join(wt, "node_modules"), { recursive: true });
    writeFileSync(
      join(wt, "node_modules", ".pnpm-workspace-state-v1.json"),
      JSON.stringify({
        projects: {
          "/old/root/apps/client": { name: "@app/client" },
          "/old/root/packages/shared": { name: "@app/shared" },
        },
        validation: {
          files: {
            "/old/root/pnpm-lock.yaml": { size: 10, digest: "abc" },
          },
        },
      }),
    );
    await prepareDeps({
      projectPath: wt,
      worktreePath: wt,
      cacheRoot: cache,
      projectId: "project",
      warn,
    });
    const relocated = JSON.parse(
      readFileSync(
        join(wt, "node_modules", ".pnpm-workspace-state-v1.json"),
        "utf8",
      ),
    ) as {
      projects: Record<string, unknown>;
      validation: { files: Record<string, unknown> };
    };
    const wtReal = realpathSync(wt);
    expect(Object.keys(relocated.projects).sort()).toEqual([
      join(wtReal, "apps", "client"),
      join(wtReal, "packages", "shared"),
    ]);
    expect(Object.keys(relocated.validation.files)).toEqual([
      join(wtReal, "pnpm-lock.yaml"),
    ]);
  });
});
