import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  VERSION,
  acquireNshLock,
  defaultTestJobs,
  dockerArgsFor,
  findUserOnlyFuseMount,
  installArchiveToCache,
  needsNshLock,
  nshArgsFor,
  nshLockPath,
  pinnedBinaryPath,
  resolveToolsDir,
} from "../../../scripts/nsh.mjs";

const dirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

function scratch(prefix = "nsh-cache-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function trackChild(child: ChildProcess): ChildProcess {
  spawnedChildren.push(child);
  return child;
}

async function waitForExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return {
      code: child.exitCode,
      signal: child.signalCode,
    };
  }
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 10_000,
  stepMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Condition not met within ${String(timeoutMs)}ms`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, stepMs);
    });
  }
}

afterEach(async () => {
  for (const child of spawnedChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await waitForExit(child);
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeArchive(workDir: string, marker: string) {
  const src = join(workDir, `src-${marker}`);
  const binDir = join(src, "nsh", "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "nsh"), `#!/bin/sh\necho "nsh ${marker}"\n`, {
    mode: 0o755,
  });
  const archivePath = join(workDir, `nsh-${marker}.tar.gz`);
  execFileSync("tar", ["-czf", archivePath, "-C", src, "nsh"]);
  const sha256 = createHash("sha256")
    .update(readFileSync(archivePath))
    .digest("hex");
  return {
    archivePath,
    release: { archive: `nsh-${marker}.tar.gz`, sha256 },
  };
}

describe("scripts/nsh.mjs shared cache", () => {
  it("resolves a cross-worktree shared cache directory on each platform", () => {
    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: { YUKI_NSH_CACHE_DIR: "/custom/cache" },
        platform: "linux",
        homeDir: "/home/alice",
      }),
    ).toBe("/custom/cache");

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: { XDG_CACHE_HOME: "/xdg/cache" },
        platform: "linux",
        homeDir: "/home/alice",
      }),
    ).toBe(join("/xdg/cache", "yuki-nsh"));

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: {},
        platform: "linux",
        homeDir: "/home/alice",
      }),
    ).toBe(join("/home/alice", ".cache", "yuki-nsh"));

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: {},
        platform: "darwin",
        homeDir: "/Users/alice",
      }),
    ).toBe(join("/Users/alice", "Library", "Caches", "yuki-nsh"));

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: { LOCALAPPDATA: String.raw`C:\Users\alice\AppData\Local` },
        platform: "win32",
        homeDir: String.raw`C:\Users\alice`,
      }),
    ).toBe(join(String.raw`C:\Users\alice\AppData\Local`, "yuki-nsh"));

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: {},
        platform: "linux",
        homeDir: "",
      }),
    ).toBe(join("/worktrees/task-1", ".tools"));
  });

  it("verifies checksum, unpacks atomically, removes temporary tarball, and tolerates concurrent winner", () => {
    const dir = scratch();
    const toolsDir = join(dir, "cache");
    mkdirSync(toolsDir, { recursive: true });

    const good = makeFakeArchive(dir, "0.9.0");
    const installed = installArchiveToCache({
      toolsDir,
      archivePath: good.archivePath,
      release: good.release,
      version: "0.9.0",
      platform: "linux",
    });

    expect(installed).toBe(pinnedBinaryPath(toolsDir, "0.9.0", "linux"));
    expect(existsSync(installed)).toBe(true);
    // Temporary tarball and staging directories must be cleaned up!
    expect(existsSync(good.archivePath)).toBe(false);
    expect(readdirSync(toolsDir)).toEqual(["nsh-v0.9.0"]);

    // Concurrent second install with valid archive succeeds cleanly and cleans up staging + tarball.
    const second = makeFakeArchive(dir, "0.9.0-dup");
    expect(
      installArchiveToCache({
        toolsDir,
        archivePath: second.archivePath,
        release: second.release,
        version: "0.9.0",
        platform: "linux",
      }),
    ).toBe(installed);
    expect(existsSync(second.archivePath)).toBe(false);
    expect(readdirSync(toolsDir)).toEqual(["nsh-v0.9.0"]);

    // Tampered archive is rejected and deleted without touching the existing valid install.
    const bad = makeFakeArchive(dir, "bad");
    expect(() =>
      installArchiveToCache({
        toolsDir,
        archivePath: bad.archivePath,
        release: { archive: bad.release.archive, sha256: "0".repeat(64) },
        version: "0.9.1",
        platform: "linux",
      }),
    ).toThrow(/checksum differs/iu);
    expect(existsSync(bad.archivePath)).toBe(false);
    expect(existsSync(join(toolsDir, "nsh-v0.9.1"))).toBe(false);
    expect(existsSync(installed)).toBe(true);
  });

  it("mounts the shared cache into docker when toolsDir sits outside repoRoot", () => {
    const external = dockerArgsFor({
      repoRoot: "/worktrees/task-1",
      appDir: "/worktrees/task-1/apps/client",
      toolsDir: "/home/alice/.cache/yuki-nsh",
      homeDir: "/home/alice/.cache/yuki-nsh/nsh-home",
      pinnedPath: "/home/alice/.cache/yuki-nsh/nsh-v0.9.0/nsh/bin/nsh",
      argv: ["check"],
      uid: 1000,
      gid: 1000,
    });
    expect(external).not.toContain("--env=CARGO_HOME=/home/nsh/.cargo");
    expect(external).toContain(
      "--volume=/home/alice/.cache/yuki-nsh:/home/alice/.cache/yuki-nsh:ro",
    );
    expect(external).toContain("--volume=/worktrees/task-1:/worktrees/task-1");

    const internal = dockerArgsFor({
      repoRoot: "/worktrees/task-1",
      appDir: "/worktrees/task-1/apps/client",
      toolsDir: "/worktrees/task-1/.tools",
      homeDir: "/worktrees/task-1/.tools/nsh-home",
      pinnedPath: "/worktrees/task-1/.tools/nsh-v0.9.0/nsh/bin/nsh",
      argv: ["check"],
      uid: 1000,
      gid: 1000,
    });
    expect(internal).not.toContain(
      "--volume=/worktrees/task-1/.tools:/worktrees/task-1/.tools:ro",
    );
  });

  it("lets Docker install Web under its own home with a read-only CLI", () => {
    const cli = `/home/nsh/web-v${VERSION}/bin/nsh`;
    for (const argv of [
      ["run", "--target", "web"],
      ["package", "--target=web"],
    ]) {
      const args = dockerArgsFor({
        repoRoot: "/repo",
        appDir: "/repo/apps/client",
        toolsDir: "/cache",
        homeDir: "/cache/home",
        pinnedPath: "/cache/bin/nsh",
        argv,
      });
      expect(args).toContain("--volume=/cache/home:/home/nsh");
      expect(args).toContain(`--volume=/cache/bin/nsh:${cli}:ro`);
      expect(args).toContain(cli);
    }
  });

  it("runs desktop target tests headless by default without breaking explicit window flags", () => {
    const repoRoot = resolvePath(import.meta.dirname, "../../..");
    const scriptPath = join(repoRoot, "scripts", "nsh.mjs");
    const dir = scratch("nsh-args-");
    const outFile = join(dir, "argv.txt");
    const fakeNsh = join(dir, "fake-nsh");
    writeFileSync(
      fakeNsh,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nprintf "%s\\n" "$@" > "$FAKE_NSH_OUT"\n',
      { mode: 0o755 },
    );

    const runNsh = (argv: readonly string[]): string[] => {
      rmSync(outFile, { force: true });
      execFileSync(process.execPath, [scriptPath, ...argv], {
        cwd: repoRoot,
        env: {
          ...process.env,
          NSH: fakeNsh,
          FAKE_NSH_OUT: outFile,
          YUKI_NSH_CACHE_DIR: dir,
        },
      });
      return readFileSync(outFile, "utf8").trim().split("\n").filter(Boolean);
    };

    expect(
      runNsh([
        "test",
        "test/.native/composer-ime.test.tsx",
        "--target",
        "macos",
        "--release",
      ]),
    ).toEqual([
      "test",
      "test/.native/composer-ime.test.tsx",
      "--target",
      "macos",
      "--release",
      "--headless",
    ]);

    expect(
      runNsh(["test", "test/copy-around.test.tsx", "--target=macos"]),
    ).toEqual([
      "test",
      "test/copy-around.test.tsx",
      "--target=macos",
      "--headless",
    ]);

    expect(
      runNsh(["test", "--target", "macos", "--headless", "--release"]),
    ).toEqual(["test", "--target", "macos", "--headless", "--release"]);

    // Explicit window / attach / help / non-test / filter-value cases stay untouched.
    expect(runNsh(["test", "--target", "macos", "--foreground"])).toEqual([
      "test",
      "--target",
      "macos",
      "--foreground",
    ]);
    expect(runNsh(["test", "--target", "macos", "--display", "2"])).toEqual([
      "test",
      "--target",
      "macos",
      "--display",
      "2",
    ]);
    expect(runNsh(["test", "--target", "macos", "--display=1"])).toEqual([
      "test",
      "--target",
      "macos",
      "--display=1",
    ]);
    expect(runNsh(["test", "--attach=8790"])).toEqual([
      "test",
      "--attach=8790",
    ]);
    expect(runNsh(["test", "--target", "macos", "--help"])).toEqual([
      "test",
      "--target",
      "macos",
      "--help",
    ]);
    expect(runNsh(["test", "--filter", "--target", "macos"])).toEqual([
      "test",
      "--filter",
      "--target",
      "macos",
      "-j",
      String(defaultTestJobs()),
    ]);
    expect(runNsh(["test", "--target", "web"])).toEqual([
      "test",
      "--target",
      "web",
    ]);
    expect(runNsh(["package", "App.tsx", "--target", "macos"])).toEqual([
      "package",
      "App.tsx",
      "--target",
      "macos",
    ]);

    // Cross-platform host-headless vs Xvfb-dependent targets.
    expect(runNsh(["test", "--target", "windows"])).toEqual([
      "test",
      "--target",
      "windows",
      "--headless",
    ]);
    expect(runNsh(["test", "--target", "gpui"])).toEqual(
      process.platform === "linux"
        ? ["test", "--target", "gpui"]
        : ["test", "--target", "gpui", "--headless"],
    );
    expect(runNsh(["test", "--target", "linux"])).toEqual([
      "test",
      "--target",
      "linux",
    ]);

    const clientPkgRaw: unknown = JSON.parse(
      readFileSync(join(repoRoot, "apps", "client", "package.json"), "utf8"),
    );
    const scripts =
      typeof clientPkgRaw === "object" &&
      clientPkgRaw !== null &&
      "scripts" in clientPkgRaw &&
      typeof clientPkgRaw.scripts === "object" &&
      clientPkgRaw.scripts !== null
        ? clientPkgRaw.scripts
        : {};
    expect(
      "test:ime:macos" in scripts ? scripts["test:ime:macos"] : undefined,
    ).toContain("--headless");
  });

  it("detects user-only FUSE mounts in Linux mountinfo and ignores allow_other or non-FUSE mounts", () => {
    const mountinfo = [
      "101 72 252:16 / /data rw,relatime shared:54 - xfs /dev/vdb rw,attr2,inode64",
      "572 101 0:52 / /data/yuki-remote/worktrees/task-263 rw,nosuid,nodev,noatime shared:249 - fuse layerfs rw,user_id=11001,group_id=11001,default_permissions",
      "573 101 0:53 / /data/yuki-remote/worktrees/task-264 rw,nosuid,nodev shared:250 - fuse.layerfs layerfs rw,user_id=11001,allow_other",
      String.raw`574 101 0:54 / /data/with\040space/task-1 rw,nosuid,nodev shared:251 - fuse layerfs rw,user_id=11001`,
    ].join("\n");

    expect(
      findUserOnlyFuseMount(
        mountinfo,
        "/data/yuki-remote/worktrees/task-263/apps/client",
      ),
    ).toEqual({
      mountPoint: "/data/yuki-remote/worktrees/task-263",
      fsType: "fuse",
    });
    expect(
      findUserOnlyFuseMount(mountinfo, "/data/yuki-remote/worktrees/task-264"),
    ).toBeUndefined();
    expect(
      findUserOnlyFuseMount(mountinfo, "/data/zzy/hahaha/Setsuna"),
    ).toBeUndefined();
    expect(
      findUserOnlyFuseMount(mountinfo, "/data/with space/task-1/sub"),
    ).toEqual({
      mountPoint: "/data/with space/task-1",
      fsType: "fuse",
    });
  });

  it("derives conservative default nsh test jobs from host RAM/CPUs and honors YUKI_NSH_TEST_JOBS", () => {
    const GiB = 1024 ** 3;
    expect(
      defaultTestJobs({ totalMemBytes: 4 * GiB, cpuCount: 8, env: {} }),
    ).toBe(1);
    expect(
      defaultTestJobs({ totalMemBytes: 8 * GiB, cpuCount: 8, env: {} }),
    ).toBe(1);
    expect(
      defaultTestJobs({
        totalMemBytes: Math.round(15.7 * GiB),
        cpuCount: 16,
        env: {},
      }),
    ).toBe(2);
    expect(
      defaultTestJobs({ totalMemBytes: 16 * GiB, cpuCount: 16, env: {} }),
    ).toBe(2);
    expect(
      defaultTestJobs({ totalMemBytes: 16 * GiB, cpuCount: 1, env: {} }),
    ).toBe(1);
    expect(
      defaultTestJobs({ totalMemBytes: 32 * GiB, cpuCount: 16, env: {} }),
    ).toBe(4);
    expect(
      defaultTestJobs({ totalMemBytes: 32 * GiB, cpuCount: 2, env: {} }),
    ).toBe(2);
    expect(
      defaultTestJobs({ totalMemBytes: 64 * GiB, cpuCount: 16, env: {} }),
    ).toBe(8);
    expect(
      defaultTestJobs({ totalMemBytes: 128 * GiB, cpuCount: 64, env: {} }),
    ).toBe(8);

    // Explicit positive integer override takes precedence.
    expect(
      defaultTestJobs({
        totalMemBytes: 16 * GiB,
        cpuCount: 16,
        env: { YUKI_NSH_TEST_JOBS: "5" },
      }),
    ).toBe(5);
    expect(
      defaultTestJobs({
        totalMemBytes: 64 * GiB,
        cpuCount: 16,
        env: { YUKI_NSH_TEST_JOBS: " 1 " },
      }),
    ).toBe(1);

    // Invalid overrides fall back to the host-derived cap so nsh never receives -j 0.
    for (const bad of ["", "0", "-2", "abc", "2.5"]) {
      expect(
        defaultTestJobs({
          totalMemBytes: 16 * GiB,
          cpuCount: 16,
          env: { YUKI_NSH_TEST_JOBS: bad },
        }),
      ).toBe(2);
    }
  });

  it("injects default -j for headless nsh test without clobbering explicit flags, --help, or --", () => {
    const GiB = 1024 ** 3;
    const host16 = {
      platform: "linux" as const,
      totalMemBytes: 16 * GiB,
      cpuCount: 16,
      env: {},
    };
    const host32 = {
      platform: "linux" as const,
      totalMemBytes: 32 * GiB,
      cpuCount: 16,
      env: {},
    };

    expect(nshArgsFor(["test"], host16)).toEqual(["test", "-j", "2"]);
    expect(nshArgsFor(["test"], host32)).toEqual(["test", "-j", "4"]);
    expect(
      nshArgsFor(["test"], { ...host16, env: { YUKI_NSH_TEST_JOBS: "3" } }),
    ).toEqual(["test", "-j", "3"]);
    expect(nshArgsFor(["-v", "test"], host16)).toEqual([
      "-v",
      "test",
      "-j",
      "2",
    ]);
    expect(nshArgsFor(["test", "test/i18n-messages.test.ts"], host16)).toEqual([
      "test",
      "test/i18n-messages.test.ts",
      "-j",
      "2",
    ]);

    // `--` separator: injected flags go before `--`, and `-j` after `--` is positional.
    expect(nshArgsFor(["test", "--", "test/a.test.ts"], host16)).toEqual([
      "test",
      "-j",
      "2",
      "--",
      "test/a.test.ts",
    ]);
    expect(
      nshArgsFor(["test", "--filter", "foo", "--", "-j", "8"], host16),
    ).toEqual(["test", "--filter", "foo", "-j", "2", "--", "-j", "8"]);

    // Value of `--filter` / `--reporter` / `--retry` that looks like a flag does not suppress default jobs injection or lock acquisition.
    expect(nshArgsFor(["test", "--filter", "-j"], host16)).toEqual([
      "test",
      "--filter",
      "-j",
      "-j",
      "2",
    ]);
    expect(nshArgsFor(["test", "--reporter", "-h"], host16)).toEqual([
      "test",
      "--reporter",
      "-h",
      "-j",
      "2",
    ]);
    expect(needsNshLock(["test", "--reporter", "-h"], {})).toBe(true);
    expect(needsNshLock(["test", "--retry", "-h"], {})).toBe(true);

    // Explicit -j/--jobs in any clap form stays untouched.
    for (const explicit of [
      ["test", "-j", "4"],
      ["test", "--jobs", "4"],
      ["test", "--jobs=4"],
      ["test", "-j4"],
      ["test", "-j=4"],
      ["test", "-vj4"],
      ["test", "-vj", "4"],
    ]) {
      expect(nshArgsFor(explicit, host16)).toEqual(explicit);
    }

    // --help, --trace, --attach, --target, and non-test commands stay untouched for -j.
    for (const untouched of [
      ["test", "--help"],
      ["test", "-h"],
      ["test", "-vh"],
      ["test", "--trace"],
      ["test", "--attach"],
      ["test", "--attach=8790"],
      ["test", "--target", "web"],
      ["check"],
      ["build"],
      ["package", "App.tsx", "--target", "web"],
      ["run", "App.tsx"],
    ]) {
      expect(nshArgsFor(untouched, host16)).toEqual(untouched);
    }

    // Backwards-compatible string platform argument still injects --headless for macOS/GPUI.
    expect(nshArgsFor(["test", "--target", "gpui"], "darwin")).toEqual([
      "test",
      "--target",
      "gpui",
      "--headless",
    ]);
  });

  it("selects only heavy non-help commands for cross-worktree locking and honors YUKI_NSH_NO_LOCK=1", () => {
    for (const heavy of [
      ["test"],
      ["test", "--filter", "-h"],
      ["-v", "test"],
      ["check"],
      ["--verbose", "check"],
      ["package", "App.tsx", "--target", "web"],
      ["build"],
    ]) {
      expect(needsNshLock(heavy, {})).toBe(true);
      expect(needsNshLock(heavy, { YUKI_NSH_NO_LOCK: "0" })).toBe(true);
      expect(needsNshLock(heavy, { YUKI_NSH_NO_LOCK: "1" })).toBe(false);
    }

    for (const light of [
      [],
      ["--help"],
      ["-h"],
      ["--version"],
      ["-V"],
      ["run", "App.tsx"],
      ["dev"],
      ["keygen", "foo"],
      ["test", "--help"],
      ["test", "-h"],
      ["check", "--help"],
      ["build", "-h"],
      ["package", "--help"],
    ]) {
      expect(needsNshLock(light, {})).toBe(false);
    }
  });

  it("serializes concurrent heavy nsh commands across worktrees without blocking light commands or YUKI_NSH_NO_LOCK=1", async () => {
    const repoRoot = resolvePath(import.meta.dirname, "../../..");
    const scriptPath = join(repoRoot, "scripts", "nsh.mjs");
    const dir = scratch("nsh-lock-e2e-");
    const toolsDir = join(dir, "shared-cache");
    const eventsFile = join(dir, "events.log");
    const gateFile = join(dir, "release-w1");
    const fakeNsh = join(dir, "fake-nsh");
    writeFileSync(
      fakeNsh,
      `${[
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then exit 0; fi',
        'echo "$WORKER_ID:start:$1" >> "$EVENTS_FILE"',
        'if [ -n "$WAIT_GATE" ]; then',
        '  while [ ! -f "$WAIT_GATE" ]; do sleep 0.02; done',
        "fi",
        'echo "$WORKER_ID:end:$1" >> "$EVENTS_FILE"',
      ].join("\n")}\n`,
      { mode: 0o755 },
    );

    const baseEnv = {
      ...process.env,
      NSH: fakeNsh,
      YUKI_NSH_CACHE_DIR: toolsDir,
      EVENTS_FILE: eventsFile,
    };

    const w1 = trackChild(
      spawn(process.execPath, [scriptPath, "test"], {
        cwd: repoRoot,
        env: { ...baseEnv, WORKER_ID: "w1", WAIT_GATE: gateFile },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );

    await waitUntil(
      () =>
        existsSync(eventsFile) &&
        readFileSync(eventsFile, "utf8").includes("w1:start:test"),
    );

    // Light commands (`run`, `--version`) and `YUKI_NSH_NO_LOCK=1` bypass the lock immediately.
    execFileSync(process.execPath, [scriptPath, "run", "App.tsx"], {
      cwd: repoRoot,
      env: { ...baseEnv, WORKER_ID: "light-run" },
      timeout: 5000,
    });
    execFileSync(process.execPath, [scriptPath, "check"], {
      cwd: repoRoot,
      env: { ...baseEnv, WORKER_ID: "bypass", YUKI_NSH_NO_LOCK: "1" },
      timeout: 5000,
    });
    expect(readFileSync(eventsFile, "utf8")).toContain("light-run:end:run");
    expect(readFileSync(eventsFile, "utf8")).toContain("bypass:end:check");

    // Second heavy command queues behind w1 and logs a waiting notice on stderr.
    let w2Stderr = "";
    const w2 = trackChild(
      spawn(process.execPath, [scriptPath, "check"], {
        cwd: repoRoot,
        env: { ...baseEnv, WORKER_ID: "w2" },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    w2.stderr?.on("data", (chunk: Buffer) => {
      w2Stderr += chunk.toString("utf8");
    });

    await waitUntil(
      () =>
        w2Stderr.includes("waiting for another nsh test") ||
        w2.exitCode !== null,
    );
    expect(w2Stderr).toContain("waiting for another nsh test");
    expect(readFileSync(eventsFile, "utf8")).not.toContain("w2:start");

    // Release w1; w2 must run strictly after w1 finishes.
    writeFileSync(gateFile, "go\n");
    const [r1, r2] = await Promise.all([waitForExit(w1), waitForExit(w2)]);
    expect(r1.code).toBe(0);
    expect(r2.code).toBe(0);

    const lines = readFileSync(eventsFile, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.startsWith("w1:") || line.startsWith("w2:"));
    expect(lines).toEqual([
      "w1:start:test",
      "w1:end:test",
      "w2:start:check",
      "w2:end:check",
    ]);
  });

  it("recovers immediately after SIGKILL and cleans up on SIGTERM while waiting or running", async () => {
    const repoRoot = resolvePath(import.meta.dirname, "../../..");
    const scriptPath = join(repoRoot, "scripts", "nsh.mjs");
    const dir = scratch("nsh-lock-signals-");
    const toolsDir = join(dir, "shared-cache");
    const startedFile = join(dir, "started");
    const fakeNsh = join(dir, "fake-nsh");
    writeFileSync(
      fakeNsh,
      `${[
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then exit 0; fi',
        'echo "$$" > "$STARTED_FILE"',
        'if [ "$HOLD_OPEN" = "1" ]; then',
        "  trap 'exit 0' TERM INT",
        "  sleep 30 &",
        "  wait $!",
        "fi",
      ].join("\n")}\n`,
      { mode: 0o755 },
    );

    const baseEnv = {
      ...process.env,
      NSH: fakeNsh,
      YUKI_NSH_CACHE_DIR: toolsDir,
      STARTED_FILE: startedFile,
    };

    // 1. SIGKILL holder -> next heavy command recovers without deadlock.
    const killedHolder = trackChild(
      spawn(process.execPath, [scriptPath, "test"], {
        cwd: repoRoot,
        env: { ...baseEnv, HOLD_OPEN: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    await waitUntil(() => existsSync(startedFile));
    const childPid = Math.trunc(
      Number(readFileSync(startedFile, "utf8").trim()),
    );
    killedHolder.kill("SIGKILL");
    const killedRes = await waitForExit(killedHolder);
    expect(killedRes.signal).toBe("SIGKILL");
    try {
      process.kill(childPid, "SIGKILL");
    } catch {
      // Child already exited.
    }

    rmSync(startedFile, { force: true });
    execFileSync(process.execPath, [scriptPath, "build"], {
      cwd: repoRoot,
      env: baseEnv,
      timeout: 5000,
    });
    expect(existsSync(startedFile)).toBe(true);

    // 2. SIGTERM while waiting aborts cleanly without disturbing the holder; SIGTERM on holder releases lock.
    rmSync(startedFile, { force: true });
    const holder = trackChild(
      spawn(process.execPath, [scriptPath, "test"], {
        cwd: repoRoot,
        env: { ...baseEnv, HOLD_OPEN: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    await waitUntil(() => existsSync(startedFile));

    let waiterStderr = "";
    const waiter = trackChild(
      spawn(process.execPath, [scriptPath, "package", "App.tsx"], {
        cwd: repoRoot,
        env: baseEnv,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    waiter.stderr?.on("data", (chunk: Buffer) => {
      waiterStderr += chunk.toString("utf8");
    });
    await waitUntil(() =>
      waiterStderr.includes("waiting for another nsh test"),
    );

    waiter.kill("SIGTERM");
    const waiterRes = await waitForExit(waiter);
    expect(waiterRes.signal).toBe("SIGTERM");

    holder.kill("SIGTERM");
    await waitForExit(holder);

    rmSync(startedFile, { force: true });
    execFileSync(process.execPath, [scriptPath, "check"], {
      cwd: repoRoot,
      env: baseEnv,
      timeout: 5000,
    });
    expect(existsSync(startedFile)).toBe(true);
  });

  it("handles contention, SIGKILL stale recovery, and corrupt lockfile grace period in the cross-platform lockfile backend", async () => {
    const repoRoot = resolvePath(import.meta.dirname, "../../..");
    const scriptUrl = new URL("../../../scripts/nsh.mjs", import.meta.url).href;
    const dir = scratch("nsh-lockfile-");
    const toolsDir = join(dir, "shared-cache");
    const readyFile = join(dir, "holder-ready");

    // 1. Live holder child process acquires lockfile, then is SIGKILLed -> stale PID is recovered.
    const holderScript = [
      `import { writeFileSync } from "node:fs";`,
      `import { acquireNshLock } from ${JSON.stringify(scriptUrl)};`,
      `await acquireNshLock({ toolsDir: ${JSON.stringify(toolsDir)}, command: "test", cwd: "/worktrees/a", backend: "lockfile" });`,
      `writeFileSync(${JSON.stringify(readyFile)}, "ready");`,
      `setInterval(() => {}, 1000);`,
    ].join("\n");

    const holder = trackChild(
      spawn(process.execPath, ["--input-type=module", "-e", holderScript], {
        cwd: repoRoot,
        stdio: "ignore",
      }),
    );
    await waitUntil(() => existsSync(readyFile));
    expect(existsSync(nshLockPath(toolsDir))).toBe(true);

    // While holder is alive, a waiter logs contention and respects AbortSignal.
    const logs: string[] = [];
    const abort = new AbortController();
    const waitPromise = acquireNshLock({
      toolsDir,
      command: "check",
      cwd: "/worktrees/b",
      backend: "lockfile",
      pollIntervalMs: 20,
      signal: abort.signal,
      log: (msg) => {
        logs.push(msg);
      },
    });
    await waitUntil(() => logs.length > 0);
    expect(logs[0]).toContain("waiting for another nsh test");
    expect(logs[0]).toContain("/worktrees/a");
    abort.abort();
    await expect(waitPromise).rejects.toMatchObject({ name: "AbortError" });

    // SIGKILL the holder -> lockfile remains on disk with dead PID, and next acquire recovers it.
    holder.kill("SIGKILL");
    await waitForExit(holder);
    expect(existsSync(nshLockPath(toolsDir))).toBe(true);

    const recovered = await acquireNshLock({
      toolsDir,
      command: "check",
      cwd: "/worktrees/b",
      backend: "lockfile",
      pollIntervalMs: 20,
      log: () => {},
    });
    expect(recovered.backend).toBe("lockfile");
    recovered.release();
    expect(existsSync(nshLockPath(toolsDir))).toBe(false);

    // 2. Corrupt/empty lockfile: fresh one is respected during grace period, stale one is cleaned up.
    const lockPath = nshLockPath(toolsDir);
    writeFileSync(lockPath, "");
    const freshAbort = new AbortController();
    const freshLogs: string[] = [];
    const freshAttempt = acquireNshLock({
      toolsDir,
      command: "build",
      backend: "lockfile",
      pollIntervalMs: 20,
      corruptGraceMs: 60_000,
      signal: freshAbort.signal,
      log: (msg) => {
        freshLogs.push(msg);
      },
    });
    await waitUntil(() => freshLogs.length > 0);
    freshAbort.abort();
    await expect(freshAttempt).rejects.toMatchObject({ name: "AbortError" });
    expect(existsSync(lockPath)).toBe(true);

    const past = new Date(Date.now() - 10_000);
    utimesSync(lockPath, past, past);
    const cleaned = await acquireNshLock({
      toolsDir,
      command: "build",
      backend: "lockfile",
      pollIntervalMs: 20,
      corruptGraceMs: 1000,
      log: () => {},
    });
    expect(cleaned.backend).toBe("lockfile");
    cleaned.release();
    expect(existsSync(lockPath)).toBe(false);
  });
});
