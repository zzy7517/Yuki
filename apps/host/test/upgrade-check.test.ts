/*
 * The update page's answer (`upgrade.check`) against a real git: a checkout that is behind its
 * upstream, ahead of it, clean, with changes, on a detached HEAD, with no upstream, with an
 * upstream that cannot be reached, and no working tree at all. And what `/version` and
 * `/upgrade/status` say; and whether an update is under way by the status file, which another is
 * not started over — said by it, or not to be read from it.
 *
 * The upstream is a bare repository in a directory of the test's (the "remote"), and the
 * checkout a clone of it: what a person has, in little. The supervisor is a stand-in: an HTTP
 * server of the test's that answers `/ping`.
 */
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type {
  SshFailure,
  SshProgram,
  UpgradeCheckView,
  UpgradeState,
  UpgradeStatusView,
} from "@yuki/client-contracts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { connect } from "./client";
import { startHost, type Host } from "../src/host";
import { pnpmCommand, remoteStanding } from "../src/upgrade";
import { shellWord } from "../src/upgrade/run";
import {
  branchOf,
  fetchUpstream,
  gitRunner,
  sshOfFetch,
} from "../src/upgrade/git";
import {
  readStoredUpgradeStatus,
  upgradeStatusPath,
  upgradeUnderWay,
  writeUpgradeStatus,
  type StoredUpgradeStatus,
} from "../src/upgrade/status";

/** What an address answers as JSON. */
async function readJson(url: string): Promise<Record<string, unknown>> {
  return (await fetch(url)).json() as Promise<Record<string, unknown>>;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** Makes a commit of whatever is in the working tree, and says its hash. */
function commit(
  dir: string,
  file: string,
  text: string,
  subject: string,
): string {
  writeFileSync(join(dir, file), text);
  git(dir, "add", "-A");
  git(
    dir,
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-m",
    subject,
  );
  return git(dir, "rev-parse", "HEAD");
}

interface Lab {
  dir: string;
  remote: string;
  checkout: string;
  /** Pushes the checkout's `lab` branch to the remote. */
  push(): void;
}

function lab(): Lab {
  const dir = mkdtempSync(join(tmpdir(), "yuki-upgrade-"));
  const remote = join(dir, "remote.git");
  const checkout = join(dir, "checkout");
  execFileSync("git", ["init", "--bare", "--quiet", remote]);
  execFileSync("git", ["clone", "--quiet", remote, checkout]);
  git(checkout, "checkout", "-q", "-b", "lab");
  commit(checkout, "README.md", "one\n", "the first commit");
  const push = (): void => {
    git(checkout, "push", "--quiet", "-u", "origin", "lab");
  };
  push();
  return { dir, remote, checkout, push };
}

/** The supervisor's stand-in: it answers a request that carries the token, and nothing else. */
async function standIn(): Promise<{
  url: string;
  token: string;
  close(): Promise<void>;
}> {
  const token = "the-token-of-the-test";
  const server: Server = createServer((request, response) => {
    const bearer = request.headers.authorization;
    if (request.url === "/ping" && bearer === `Bearer ${token}`) {
      response.writeHead(204).end();
      return;
    }
    response.writeHead(403).end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

const hosts: Host[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) {
    await host.stop();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function checked(options: {
  root: string;
  supervisor?: { url: string; token: string };
  dev?: boolean;
  /** Of the host's data directory, before the host starts. */
  prepare?: (dataDir: string) => void;
}): Promise<{ view: UpgradeCheckView; host: Host; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), "yuki-upgrade-data-"));
  dirs.push(dataDir);
  options.prepare?.(dataDir);
  const host = await startHost({
    dataDir,
    port: 0,
    warn: () => undefined,
    upgrade: {
      root: options.root,
      ...(options.supervisor === undefined
        ? {}
        : { supervisor: options.supervisor }),
      ...(options.dev === undefined ? {} : { dev: options.dev }),
    },
  });
  hosts.push(host);
  const view = await checkOf(host);
  return { view, host, dataDir };
}

/** What the page is answered by this host's `upgrade.check`. */
async function checkOf(host: Host): Promise<UpgradeCheckView> {
  const client = connect(`${host.url.replace(/^http/u, "ws")}/ws`);
  await client.greeted;
  expect(client.state().ops).toContain("upgrade.check");
  const view = await client.call<UpgradeCheckView>("upgrade", "check", {});
  client.close();
  return view;
}

describe("upgrade.check", () => {
  const remote = { url: "", token: "" };
  beforeAll(async () => {
    const server = await standIn();
    remote.url = server.url;
    remote.token = server.token;
    return async () => {
      await server.close();
    };
  });

  it("a checkout behind its upstream: what it would bring, and nothing in the way", async () => {
    const one = lab();
    const first = git(one.checkout, "rev-parse", "HEAD");
    // A commit on the remote that the checkout has not: made in a second clone.
    const other = join(one.dir, "other");
    execFileSync("git", ["clone", "--quiet", one.remote, other]);
    git(other, "checkout", "-q", "lab");
    const second = commit(other, "README.md", "two\n", "the second commit");
    git(other, "push", "--quiet", "origin", "lab");
    const { view, host } = await checked({
      root: one.checkout,
      supervisor: remote,
    });
    expect(view).toMatchObject({
      commit: first,
      branch: "lab",
      target: second,
      behind: 1,
      ahead: 0,
      available: true,
      blocked: null,
      reason: null,
      dirty: [],
      busy: [],
      remotes: [],
      supervised: true,
      webDir: null,
      error: null,
    });
    expect(view.commits).toHaveLength(1);
    expect(view.commits[0]).toMatchObject({
      sha: second,
      subject: "the second commit",
    });
    expect(view.commitAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(view.targetAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    // What says what is running: the commit the host started on.
    const version = await readJson(`${host.url}/version`);
    expect(version).toEqual({ name: "yuki", version: "0.1.0", commit: first });
    // Fast-forward the files while the original process is still serving.
    git(one.checkout, "merge", "--ff-only", second);
    const client = connect(`${host.url.replace(/^http/u, "ws")}/ws`);
    await client.greeted;
    const after = await client.call<UpgradeCheckView>("upgrade", "check", {});
    client.close();
    expect(after).toMatchObject({ commit: second, runningCommit: first });
    rmSync(other, { recursive: true, force: true });
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("a checkout at its upstream: nothing to bring", async () => {
    const one = lab();
    const { view } = await checked({ root: one.checkout, supervisor: remote });
    expect(view).toMatchObject({
      behind: 0,
      ahead: 0,
      available: false,
      blocked: null,
      commits: [],
    });
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("at most 30 commits are listed, the oldest first", async () => {
    const one = lab();
    const other = join(one.dir, "other");
    execFileSync("git", ["clone", "--quiet", one.remote, other]);
    git(other, "checkout", "-q", "lab");
    for (let at = 1; at <= 33; at += 1) {
      commit(other, "n.txt", `${at}\n`, `commit ${at}`);
    }
    git(other, "push", "--quiet", "origin", "lab");
    const { view } = await checked({ root: one.checkout, supervisor: remote });
    expect(view.behind).toBe(33);
    expect(view.commits).toHaveLength(30);
    expect(view.commits[0]?.subject).toBe("commit 4");
    expect(view.commits.at(-1)?.subject).toBe("commit 33");
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("changes not committed: named, and in the way", async () => {
    const one = lab();
    writeFileSync(join(one.checkout, "README.md"), "changed\n");
    writeFileSync(join(one.checkout, "notes.txt"), "a file of mine\n");
    const { view } = await checked({ root: one.checkout, supervisor: remote });
    expect(view.blocked).toBe("dirty");
    expect(view.dirty).toEqual(["README.md", "notes.txt"]);
    expect(view.reason).toContain("changes not committed");
    // What is behind is said all the same.
    expect(view.available).toBe(false);
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("a detached HEAD", async () => {
    const one = lab();
    git(one.checkout, "checkout", "-q", "--detach");
    const { view } = await checked({ root: one.checkout, supervisor: remote });
    expect(view).toMatchObject({ branch: null, blocked: "detached" });
    expect(view.reason).toContain("git switch");
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("a branch with no upstream", async () => {
    const one = lab();
    git(one.checkout, "checkout", "-q", "-b", "solo");
    const { view } = await checked({ root: one.checkout, supervisor: remote });
    expect(view).toMatchObject({ branch: "solo", blocked: "no-upstream" });
    expect(view.reason).toContain("--set-upstream-to");
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("commits not pushed: ahead, and in the way", async () => {
    const one = lab();
    commit(one.checkout, "mine.txt", "mine\n", "mine, not pushed");
    const { view } = await checked({ root: one.checkout, supervisor: remote });
    expect(view).toMatchObject({
      ahead: 1,
      behind: 0,
      available: false,
      blocked: "ahead",
    });
    expect(view.reason).toContain("push them first");
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("an upstream that cannot be reached: said, and nothing is offered", async () => {
    const one = lab();
    renameSync(one.remote, `${one.remote}-gone`);
    const { view } = await checked({ root: one.checkout, supervisor: remote });
    expect(view).toMatchObject({
      target: null,
      available: false,
      blocked: null,
      supervised: true,
    });
    expect(view.error).toContain("could not be reached");
    expect(view.commit).toBe(git(one.checkout, "rev-parse", "HEAD"));
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("no working tree: nothing to check, and the way to do it by hand", async () => {
    const plain = mkdtempSync(join(tmpdir(), "yuki-upgrade-plain-"));
    writeFileSync(
      join(plain, "main.ts"),
      "// a host that is not in a repository\n",
    );
    const { view, host } = await checked({ root: plain, supervisor: remote });
    expect(view).toMatchObject({
      commit: null,
      branch: null,
      blocked: "no-git",
      available: false,
    });
    expect(view.reason).toContain("pnpm start");
    // `/version` says the version, and no commit it does not have.
    const version = await readJson(`${host.url}/version`);
    expect(version).toEqual({ name: "yuki", version: "0.1.0" });
    rmSync(plain, { recursive: true, force: true });
  });

  it("a host nobody restarts: checked, but not to be updated from the page", async () => {
    const one = lab();
    const { view } = await checked({ root: one.checkout });
    expect(view).toMatchObject({
      blocked: "no-supervisor",
      supervised: false,
      behind: 0,
    });
    expect(view.reason).toContain("pnpm start");
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("a status file that is there and cannot be read: said by the check, with the way out, until it is gone", async () => {
    const one = lab();
    const { view, host, dataDir } = await checked({
      root: one.checkout,
      supervisor: remote,
      prepare: (dir) => {
        writeFileSync(upgradeStatusPath(dir), "{not json");
      },
    });
    // Nothing is the matter with the checkout; what is in the way is that whether an update is
    // under way cannot be known. Until the page says so, "Update and restart" is pressed to no end.
    expect(view).toMatchObject({
      behind: 0,
      available: false,
      blocked: "status-unreadable",
      supervised: true,
      error: null,
    });
    expect(view.reason).toContain("cannot be read");
    expect(view.reason).toContain("take that file away");
    // Taken away, the next check has nothing in the way.
    rmSync(upgradeStatusPath(dataDir));
    expect(await checkOf(host)).toMatchObject({
      blocked: null,
      reason: null,
      supervised: true,
    });
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("with a reason of its own not to be updated, the checkout says that one, whatever the status file", async () => {
    const one = lab();
    commit(one.checkout, "mine.txt", "mine\n", "mine, not pushed");
    const { view } = await checked({
      root: one.checkout,
      supervisor: remote,
      prepare: (dir) => {
        writeFileSync(upgradeStatusPath(dir), "{not json");
      },
    });
    expect(view.blocked).toBe("ahead");
    expect(view.reason).toContain("push them first");
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("a supervisor that is not there is no supervisor", async () => {
    const one = lab();
    const gone = await standIn();
    const url = gone.url;
    await gone.close();
    const { view } = await checked({
      root: one.checkout,
      supervisor: { url, token: "any" },
    });
    expect(view.blocked).toBe("no-supervisor");
    rmSync(one.dir, { recursive: true, force: true });
  });

  it("under pnpm dev: checked, never started", async () => {
    const one = lab();
    const { view } = await checked({
      root: one.checkout,
      supervisor: remote,
      dev: true,
    });
    expect(view).toMatchObject({ blocked: "dev", supervised: true });
    expect(view.reason).toContain("pnpm dev");
    rmSync(one.dir, { recursive: true, force: true });
  });
});

describe("the upgrade on the port", () => {
  it("/version names the commit the host started on, and /upgrade/status says the last upgrade", async () => {
    const one = lab();
    const dataDir = mkdtempSync(join(tmpdir(), "yuki-upgrade-data-"));
    const first = git(one.checkout, "rev-parse", "HEAD");
    const host = await startHost({
      dataDir,
      port: 0,
      warn: () => undefined,
      upgrade: {
        root: one.checkout,
        supervisor: { url: "http://127.0.0.1:9", token: "x" },
      },
    });
    try {
      // Nothing yet: no content, which a client reads as nothing to wait for.
      expect(
        await fetch(`${host.url}/upgrade/status`).then(
          (answer) => answer.status,
        ),
      ).toBe(204);
      const status: UpgradeStatusView = {
        id: "u1",
        state: "running",
        phase: "building",
        from: first,
        to: "abc1234",
        startedAt: Date.now() - 1000,
        log: ["one line"],
      };
      // Written as the host writes it: with who is doing it. No process 999_999_999 is.
      writeUpgradeStatus(dataDir, {
        ...status,
        owner: "host",
        pid: 999_999_999,
      });
      const read = await readJson(`${host.url}/upgrade/status`);
      // Nobody is doing it: said as lost, where it stopped.
      expect(read).toMatchObject({
        id: "u1",
        state: "lost",
        phase: "building",
      });
      expect(read.error).toContain("building");
      // The disk moved under the host (a commit checked out by hand): it still says what it
      // started on.
      commit(one.checkout, "later.txt", "later\n", "a later commit");
      const version = await readJson(`${host.url}/version`);
      expect(version.commit).toBe(first);
      expect(host.upgrade.status()?.state).toBe("lost");
    } finally {
      await host.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(one.dir, { recursive: true, force: true });
    }
  });

  it("a status whose writer is alive is running", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yuki-upgrade-data-"));
    mkdirSync(dataDir, { recursive: true });
    writeUpgradeStatus(dataDir, {
      id: "u2",
      state: "running",
      phase: "restarting",
      from: "a".repeat(40),
      startedAt: Date.now(),
      log: [],
      owner: "supervisor",
      pid: process.pid,
    });
    const plain = mkdtempSync(join(tmpdir(), "yuki-upgrade-plain-"));
    const host = await startHost({
      dataDir,
      port: 0,
      warn: () => undefined,
      upgrade: { root: plain },
    });
    try {
      const read = await readJson(`${host.url}/upgrade/status`);
      expect(read.state).toBe("running");
      // An upgrade under way by another process: not started over.
      const client = connect(`${host.url.replace(/^http/u, "ws")}/ws`);
      await client.greeted;
      await expect(
        client.wire.call("upgrade", "start", { force: true }),
      ).rejects.toMatchObject({ problem: { code: "upgrade_running" } });
      client.close();
    } finally {
      await host.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
    }
    expect(join(dataDir, "upgrade-status.json")).toBe(
      upgradeStatusPath(dataDir),
    );
  });

  it("a status file that is not one is nothing", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yuki-upgrade-data-"));
    writeFileSync(upgradeStatusPath(dataDir), "{not json");
    const plain = mkdtempSync(join(tmpdir(), "yuki-upgrade-plain-"));
    const host = await startHost({
      dataDir,
      port: 0,
      warn: () => undefined,
      upgrade: { root: plain },
    });
    try {
      expect(
        await fetch(`${host.url}/upgrade/status`).then(
          (answer) => answer.status,
        ),
      ).toBe(204);
    } finally {
      await host.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("a status file that is there and cannot be read may be an update under way: not started over, and said so", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yuki-upgrade-data-"));
    // As a host that died writing it can leave it: not a status, and not nothing either. While
    // the supervisor restarts a host it is the only word on whether an update is going on.
    writeFileSync(upgradeStatusPath(dataDir), "{not json");
    const plain = mkdtempSync(join(tmpdir(), "yuki-upgrade-plain-"));
    const host = await startHost({
      dataDir,
      port: 0,
      warn: () => undefined,
      upgrade: { root: plain },
    });
    try {
      // The page has nothing to wait for (as above); the guard is not passed for all that.
      const client = connect(`${host.url.replace(/^http/u, "ws")}/ws`);
      await client.greeted;
      await expect(
        client.wire.call("upgrade", "start", { force: true }),
      ).rejects.toMatchObject({
        problem: { code: "upgrade_running" },
        message: expect.stringContaining("cannot be read"),
      });
      client.close();
    } finally {
      await host.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("whether an update is under way, by the status file", () => {
  /** A data directory of the test's, taken away after the test. */
  const dataDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-upgrade-data-"));
    dirs.push(dir);
    return dir;
  };
  /** A status as the supervisor writes it, by how it stands and who is doing it. */
  const status = (state: UpgradeState, pid: number): StoredUpgradeStatus => ({
    id: "u3",
    state,
    phase: "building",
    from: "a".repeat(40),
    startedAt: Date.now(),
    log: [],
    owner: "supervisor",
    pid,
  });

  it("it is while the process named lives; with no file, one that ended, or a process that is gone, it is not", () => {
    const dir = dataDir();
    expect(upgradeUnderWay(dir)).toBe("no");
    writeUpgradeStatus(dir, status("running", process.pid));
    expect(upgradeUnderWay(dir)).toBe("yes");
    writeUpgradeStatus(dir, status("failed", process.pid));
    expect(upgradeUnderWay(dir)).toBe("no");
    // No process 999_999_999 is.
    writeUpgradeStatus(dir, status("running", 999_999_999));
    expect(upgradeUnderWay(dir)).toBe("no");
  });

  it("a file that is there and cannot be read as a status may be one: unknown, never that none is", () => {
    // Cut short, as one being written when the disk filled or the host died is; empty, as a crash
    // can leave it; read, and not a status; and a directory where the file should be.
    const cut = dataDir();
    writeFileSync(upgradeStatusPath(cut), '{"id":"u3","state":"run');
    const empty = dataDir();
    writeFileSync(upgradeStatusPath(empty), "");
    const other = dataDir();
    writeFileSync(upgradeStatusPath(other), "{}");
    const folder = dataDir();
    mkdirSync(upgradeStatusPath(folder));
    for (const dir of [cut, empty, other, folder]) {
      expect(upgradeUnderWay(dir), dir).toBe("unknown");
      // Nothing to show of it either: the page is not told of an update that may not be.
      expect(readStoredUpgradeStatus(dir), dir).toBeUndefined();
    }
  });
});

describe("the remote program on the SSH hosts", () => {
  const build = "sha256-of-this-checkout";
  const running: SshProgram = { status: "running", failure: null };
  const failure: SshFailure = {
    kind: "refused",
    text: "The SSH host refused the connection.",
    next: "Start sshd on that machine.",
  };

  it("stands against the build this checkout has", () => {
    // Not connected, or no program could be put there: nothing is known.
    expect(remoteStanding(undefined, undefined, build)).toBe("offline");
    expect(remoteStanding(null, null, build)).toBe("offline");
    expect(remoteStanding({ status: "failed", failure }, null, build)).toBe(
      "offline",
    );
    // Kept for the sessions it has, while the new build waits.
    expect(
      remoteStanding({ status: "update-pending", failure: null }, build, build),
    ).toBe("pending");
    // Of this checkout's build, of another, and of any at all when none is built here.
    expect(remoteStanding(running, build, build)).toBe("current");
    expect(remoteStanding(running, "sha256-of-another", build)).toBe("older");
    expect(remoteStanding(running, build, null)).toBe("older");
    expect(remoteStanding(running, undefined, build)).toBe("older");
  });
});

describe("the ssh a fetch runs", () => {
  it("a command of the user's own is kept, with batch mode where it is ssh itself", () => {
    const batch = { GIT_SSH_COMMAND: "ssh -oBatchMode=yes" };
    // Nothing of the user's: ssh in batch mode, which fails where it would else ask.
    expect(sshOfFetch({})).toEqual(batch);
    expect(sshOfFetch({}, undefined)).toEqual(batch);
    expect(sshOfFetch({}, " \n")).toEqual(batch);
    // As git keeps it (`core.sshCommand`): the key, the agent or the jump host it names is
    // used, and batch mode is one more option.
    const own = "ssh -i ~/.ssh/yuki -o IdentitiesOnly=yes";
    expect(sshOfFetch({}, `${own}\n`)).toEqual({
      GIT_SSH_COMMAND: `${own} -oBatchMode=yes`,
    });
    expect(sshOfFetch({}, "/opt/homebrew/bin/ssh")).toEqual({
      GIT_SSH_COMMAND: "/opt/homebrew/bin/ssh -oBatchMode=yes",
    });
    // A program of another name: git's to run as it is, as it may not take ssh's options.
    expect(sshOfFetch({}, "/tools/ssh-with-agent")).toEqual({});
    expect(sshOfFetch({}, "sshwithagent")).toEqual({});
    // A command in the environment is git's to read: not touched.
    expect(sshOfFetch({ GIT_SSH_COMMAND: own }, "ssh -i another")).toEqual({});
    expect(sshOfFetch({ GIT_SSH: "/tools/ssh" }, own)).toEqual({});
  });

  it("against git: a fetch runs the command git keeps, and not another ssh in its place", async () => {
    const one = lab();
    dirs.push(one.dir);
    try {
      vi.stubEnv("GIT_SSH_COMMAND", undefined);
      vi.stubEnv("GIT_SSH", undefined);
      // What the "ssh" git runs is asked: written by the program standing in for it.
      const askedOf = join(one.dir, "asked");
      const standIn = join(one.dir, "ssh.mjs");
      writeFileSync(
        standIn,
        [
          'import { appendFileSync } from "node:fs";',
          'import process from "node:process";',
          `appendFileSync(${JSON.stringify(askedOf)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
          "process.exit(7);",
          "",
        ].join("\n"),
      );
      git(
        one.checkout,
        "remote",
        "set-url",
        "origin",
        "lab@example.invalid:repo.git",
      );
      git(
        one.checkout,
        "config",
        "core.sshCommand",
        `"${process.execPath}" "${standIn}"`,
      );
      const run = gitRunner({ root: one.checkout });
      const branch = await branchOf(run);
      if (branch === null) {
        throw new Error("the lab has no branch");
      }
      const step = await fetchUpstream(run, branch, 30_000);
      expect(step).toMatchObject({
        ok: false,
        error: expect.stringContaining("the upstream could not be reached"),
      });
      // Run as git was told (with the host and git's own words after), and with nothing added:
      // the stand-in is not ssh, and may not take ssh's options. (A git that can asks first
      // whether its ssh takes `-G`: a probe of the configuration, not the fetch.)
      const asked = readFileSync(askedOf, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
        .filter(([first]) => first !== "-G");
      expect(asked).toEqual([
        ["lab@example.invalid", "git-upload-pack 'repo.git'"],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("how pnpm is run", () => {
  it("one that is a script runs under this Node; a native one, or a name, as it is", () => {
    const script = "/tools/pnpm/bin/pnpm.cjs";
    const underNode = {
      program: process.execPath,
      before: [script],
      shell: false,
    };
    expect(pnpmCommand(script, "win32")).toEqual(underNode);
    expect(pnpmCommand(script, "darwin")).toEqual(underNode);
    expect(pnpmCommand("/store/pnpm/12.21.0/pnpm-native", "linux")).toEqual({
      program: "/store/pnpm/12.21.0/pnpm-native",
      before: [],
      shell: false,
    });
    expect(pnpmCommand("pnpm", "linux")).toEqual({
      program: "pnpm",
      before: [],
      shell: false,
    });
    expect(pnpmCommand("pnpm", "darwin")).toEqual({
      program: "pnpm",
      before: [],
      shell: false,
    });
    // On Windows a name on the PATH is a `.cmd`, which only a shell runs; a full path is not.
    expect(pnpmCommand("pnpm", "win32")).toEqual({
      program: "pnpm",
      before: [],
      shell: true,
    });
    expect(pnpmCommand(String.raw`C:\tools\pnpm.exe`, "win32")).toEqual({
      program: "C:\\tools\\pnpm.exe",
      before: [],
      shell: false,
    });
  });

  it("the words a shell is given: as they are, in quotes with spaces, refused with more", () => {
    expect(shellWord("install")).toBe("install");
    expect(shellWord("--frozen-lockfile")).toBe("--frozen-lockfile");
    const path = String.raw`C:\Users\Some One\yuki\apps\remote\dist\.upgrade-next`;
    expect(shellWord(path)).toBe(`"${path}"`);
    for (const word of ['a"b', "a&b", "a%b", "a^b", "a|b", "a\nb"]) {
      expect(() => shellWord(word)).toThrow(/run pnpm by its full path/u);
    }
  });
});

describe("the supervisor's address", () => {
  it("is read from the environment once, and taken out of it", async () => {
    const { supervisorFromEnv } = await import("../src/upgrade");
    const env = {
      YUKI_SUPERVISOR: "http://127.0.0.1:1234",
      YUKI_SUPERVISOR_TOKEN: "t",
      PATH: "/bin",
    };
    expect(supervisorFromEnv(env)).toEqual({
      url: "http://127.0.0.1:1234",
      token: "t",
    });
    expect(env).toEqual({ PATH: "/bin" });
    expect(
      supervisorFromEnv({ YUKI_SUPERVISOR: "http://127.0.0.1:1" }),
    ).toBeUndefined();
  });
});

it("verifies only the running clean checkout for an upgrade across a protocol change", async () => {
  const one = lab();
  const dataDir = mkdtempSync(join(tmpdir(), "yuki-upgrade-data-"));
  const to = git(one.checkout, "rev-parse", "HEAD");
  const host = await startHost({
    dataDir,
    port: 0,
    warn: () => undefined,
    upgrade: { root: one.checkout },
  });
  try {
    const verify = async () => fetch(`${host.url}/upgrade/verification`);
    const verification = await verify();
    expect(verification.status).toBe(204);
    writeUpgradeStatus(dataDir, {
      id: "u2",
      from: "previous",
      to,
      owner: "supervisor",
      pid: 0,
      state: "done",
      phase: "verifying",
      startedAt: Date.now(),
      log: [],
    });
    const verifiedCheckout = await verify();
    expect(await verifiedCheckout.json()).toEqual({ id: "u2", commit: to });
    writeFileSync(join(one.checkout, "user-file.txt"), "keep");
    const dirtyCheckout = await verify();
    expect(dirtyCheckout.status).toBe(204);
    commit(one.checkout, "later.txt", "later", "move checkout");
    const movedCheckout = await verify();
    expect(movedCheckout.status).toBe(204);
  } finally {
    await host.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(one.dir, { recursive: true, force: true });
  }
});
