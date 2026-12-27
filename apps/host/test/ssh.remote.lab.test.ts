/*
 * Yuki's remote program against real sshd, on the lab's three throwaway machines: one with a
 * system Node (`lab`), one whose Node is where a version manager puts it (`labnvm`), and one with
 * no Node at all (`labnonode`), to which the host brings nodejs.org's build. From "connect" to a
 * command run on the machine through the daemon, the SSH connection killed, the connection made
 * again and the session read on from where the host left off, the daemon stopped by the
 * disconnect, and another session of a machine ending from the page halfway through a run, which
 * ends nothing of the run: all of it here, against the real programs.
 *
 * The lab's coding CLIs are scripted ones (`apps/remote/test/fixtures/`), put on each machine by
 * the test beside the program, and on the first machine's PATH as a fake `claude` where the real
 * installer puts it: no real one is ever run. Skipped unless `YUKI_REMOTE_LAB` names
 * the lab's directory, which holds `ssh/remote-lab` (the three aliases, reached by the lab's key)
 * and `node/` (the official Node archive: served to the host from a listener of the test's own, so
 * that its curl is asked as it is of nodejs.org without the network; without it, the host fetches
 * it from there). The archive is kept where the host keeps it, under the data directory, whose
 * `node/` the host makes itself: nothing of the test's is there first.
 * Nothing of the user's own is read: the config is copied into a scratch directory with its
 * `UserKnownHostsFile` turned to a file of the test's own, and every ssh is given that copy.
 * Run it with no agent of the user's in reach:
 *   env -u SSH_AUTH_SOCK YUKI_REMOTE_LAB=<dir> pnpm exec vitest run apps/host/test/ssh.remote.lab.test.ts
 */
import { sqlText, sqlNullableText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { spawnSync } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentResults,
  AgentRuntimeInfo,
  NestedScan,
  PlaceListing,
  ProjectResults,
  SshConnection,
  SshConnectionStatus,
  SshHostResults,
  SshHostView,
  TaskResults,
} from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import { bundleOf, type RemoteBundle } from "../src/ssh/deploy";
import { NODE_BUILDS, NODE_VERSION, sha256Of } from "../src/ssh/node-runtime";
import { controlSocket } from "../src/ssh/run";
import { CLAUDE, registryOf, section, until, World } from "./world";

const LAB = process.env.YUKI_REMOTE_LAB;

/** How long the connections wait: the real ladder is minutes, and this needs to see the first rungs. */
const TIMINGS = {
  ladder: [500, 1000, 2000, 2000, 3000, 3000, 3000, 5000, 5000],
  stableMs: 60_000,
  askMs: 60_000,
  pollMs: 100,
  readyMs: 30_000,
};
/** How long a connection has to come up: the first time, the program and maybe Node are put on the machine. */
const UP_MS = 180_000;
/** Where the scripted runtime is put on each machine, beside the program. */
const FIXTURES = ".yuki-remote/test";

/** A file of this computer's served over HTTP to this computer alone: what a listener of the test's own gives the host's curl, in nodejs.org's place. */
async function servedHere(
  file: string,
  name: string,
): Promise<{ dist: string; close: () => Promise<void> }> {
  const server = createServer((asked, answer) => {
    if (asked.url !== `/${name}`) {
      answer.statusCode = 404;
      answer.end();
      return;
    }
    answer.setHeader("content-type", "application/gzip");
    createReadStream(file).pipe(answer);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  return {
    dist: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

/** The build the host sends, as its build says of it. */
function built(): { sha256: string } {
  const meta = JSON.parse(
    readFileSync(
      join(
        import.meta.dirname,
        "..",
        "..",
        "remote",
        "dist",
        "yuki-remote.meta.json",
      ),
      "utf8",
    ),
  ) as { sha256: string };
  return meta;
}

/** A record of a session as the host read it. */
type Seen = {
  sessionId: string;
  seq: number;
  record: {
    body?: { events?: { kind: string }[]; native?: Record<string, unknown> };
  };
};
const eventsOf = (records: Seen[], sessionId: string): { kind: string }[] =>
  records
    .filter((one) => one.sessionId === sessionId)
    .flatMap((one) => one.record.body?.events ?? []);

/** Another build of the program: the same, with a line more, as a build of a later day is to the one running. */
async function anotherBuild() {
  // Three up from this file's directory: the checkout's root.
  const first = await bundleOf(join(import.meta.dirname, "..", "..", ".."))();
  const dir = mkdtempSync(join(tmpdir(), "yuki-build-"));
  const program = join(dir, "yuki-remote.cjs");
  writeFileSync(
    program,
    `${readFileSync(first.program, "utf8")}\n// another build of the same program\n`,
  );
  const another: RemoteBundle = {
    program,
    relay: first.relay,
    sha256: sha256Of(program),
    relaySha256: first.relaySha256,
  };
  let sent = 0;
  return {
    first,
    another,
    /** What a connection is given to put there: the first build once, the other ever after. */
    bundle: async (): Promise<RemoteBundle> => (sent++ === 0 ? first : another),
    close: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A host on a scratch directory, reaching one machine of the lab the way its config says and nothing else. */
async function station(
  alias: string,
  options: {
    daemonArgs?: string[];
    node?: boolean;
    /** Whether tasks run: the fourth step's tests need the runner. */
    taskRuns?: boolean;
    /** Whether the daemon asks the login shell for its environment, as it does when the host starts it. */
    loginShell?: boolean;
    /** What is sent as the program: the build of this checkout unless a test gives another. */
    bundle?: () => Promise<RemoteBundle>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "yuki-remote-lab-"));
  const theirs = join(dir, "known_hosts-of-the-user");
  const config = join(dir, "config");
  const labConfig = join(expectPresent(LAB), "ssh", "remote-lab");
  writeFileSync(
    config,
    readFileSync(labConfig, "utf8").replace(
      /^(\s*UserKnownHostsFile\s).*/mu,
      `$1${theirs}`,
    ),
    { mode: 0o600 },
  );
  writeFileSync(theirs, "");
  const dataDir = join(dir, "data");
  mkdirSync(join(dataDir, "ssh"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, "ssh", "known_hosts"), "", { mode: 0o600 });
  // The official archive, when the lab has it: served to the host from here, and checked by it
  // against its pinned checksum. Nothing is put under the data directory for it: the host makes
  // `node/` itself and fetches the archive into it, as on a first connection anywhere.
  const archive = NODE_BUILDS["linux-x64"]["tar.gz"].file;
  const release =
    options.node !== false &&
    existsSync(join(expectPresent(LAB), "node", archive))
      ? await servedHere(join(expectPresent(LAB), "node", archive), archive)
      : null;
  const starting = {
    dataDir,
    runtimes: registryOf(CLAUDE),
    taskRuns: options.taskRuns === true,
    ssh: {
      args: ["-F", config],
      configDir: dir,
      runMs: UP_MS,
      timings: TIMINGS,
      remote: {
        daemonArgs: [
          ...(options.loginShell === true ? [] : ["--no-login-shell"]),
          "--idle-ms",
          "60000",
          ...(options.daemonArgs ?? []),
        ],
        node: {
          dir: join(dataDir, "node"),
          ...(release === null ? {} : { dist: release.dist }),
        },
        startMs: 120_000,
        pollMs: 250,
        remote: {
          sentinelMs: 30_000,
          requestMs: 60_000,
          keepaliveMs: 2000,
          timeoutMs: 20_000,
        },
        ...(options.bundle === undefined ? {} : { bundle: options.bundle }),
      },
    },
  };
  let world = await World.start(starting);
  await world.follow("sshHosts");
  const call = <T>(action: string, args: unknown): Promise<T> =>
    world.call<T>("sshHosts", action, args);
  const connection = (hostId: string): SshConnection | undefined =>
    world.sshHosts().find((one) => one.id === hostId)?.connection;
  const details = async (hostId: string): Promise<string> =>
    (await call<SshHostResults["details"]>("details", { hostId })).log;
  const standing = async (
    hostId: string,
    status: SshConnectionStatus,
  ): Promise<SshConnection> => {
    await until(
      () => connection(hostId)?.status === status,
      `the connection to be ${status} (it reads ${connection(hostId)?.status}: ${await details(hostId)})`,
      UP_MS,
    );
    return expectPresent(connection(hostId));
  };
  /** The pid of the master the host keeps, as ssh itself says of it (`-O check`). */
  const masterPid = (host: SshHostView): number => {
    const socket = controlSocket(
      {
        host: host.host,
        port: host.port,
        username: host.username,
        identityFile: host.identityFile,
        proxyCommand: host.proxyCommand,
        jumpHost: host.jumpHost,
      },
      join(dataDir, "ssh"),
      "m-",
    );
    if (socket === null) {
      throw new Error("no socket for the master");
    }
    // ssh says it of the master on its stderr.
    const asked = spawnSync(
      "ssh",
      ["-F", config, "-S", socket, "-O", "check", "--", host.host],
      { encoding: "utf8" },
    );
    const pid = Number(
      /pid=(\d+)/u.exec(`${asked.stdout}${asked.stderr}`)?.[1],
    );
    if (!Number.isInteger(pid)) {
      throw new Error(`no master on ${socket}: ${asked.stderr}`);
    }
    return pid;
  };
  /** Something run on the machine directly, in a connection of the test's own, outside the host. */
  const direct = (script: string, input?: Buffer): string => {
    const run = spawnSync(
      "ssh",
      [
        "-F",
        config,
        "-o",
        "StrictHostKeyChecking=accept-new",
        "--",
        alias,
        script,
      ],
      {
        input,
        encoding: input === undefined ? "utf8" : undefined,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (run.status !== 0) {
      throw new Error(
        `ssh ${alias}: ${script.slice(0, 80)} answered ${run.status}: ${run.stderr}`,
      );
    }
    return run.stdout.toString();
  };
  /** The daemon's pid file on the machine: there while the daemon runs. */
  const daemonThere = (): boolean =>
    direct(
      "test -e ~/.yuki-remote/run/agent-1.pid && printf yes || true",
    ).includes("yes");
  const halt = async (): Promise<void> => {
    await world.stop();
    await release?.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    get world() {
      return world;
    },
    dataDir,
    alias,
    call,
    connection,
    standing,
    details,
    masterPid,
    direct,
    daemonThere,
    /**
     * The host stopped as a user stops it, and started again on the same directory (which stays,
     * as `World.halt` leaves it): the connection that was kept up is brought up again by itself.
     */
    again: async (): Promise<void> => {
      await world.halt();
      world = await World.start(starting);
      await world.follow("sshHosts");
    },
    halt,
  };
}

/** Put the scripted runtime on a machine and give git there an identity, as a person would once. */
function prepare(direct: (script: string, input?: Buffer) => string): void {
  const here = join(
    import.meta.dirname,
    "..",
    "..",
    "remote",
    "test",
    "fixtures",
  );
  direct(
    "git config --global user.name Lab; git config --global user.email lab@example.invalid; git config --global init.defaultBranch main; mkdir -p ~/.yuki-remote/test",
  );
  for (const file of ["scripted-runtime.cjs", "scripted-cli.mjs"]) {
    direct(`cat > ${FIXTURES}/${file}`, readFileSync(join(here, file)));
  }
}

/**
 * Put the lab's fake `claude` on a machine (`apps/remote/test/fixtures/fake-claude.mjs`), where the
 * native installer puts the real one: a launcher in `~/.local/bin`, on the login shell's PATH,
 * which runs the fixture with the machine's Node. What a host started on its own finds there, with
 * no runtime of the tests' given the daemon.
 */
function fakeClaude(direct: (script: string, input?: Buffer) => string): void {
  const fixture = readFileSync(
    join(
      import.meta.dirname,
      "..",
      "..",
      "remote",
      "test",
      "fixtures",
      "fake-claude.mjs",
    ),
  );
  direct(
    "mkdir -p ~/.local/bin ~/.local/share/yuki-lab && cat > ~/.local/share/yuki-lab/fake-claude.mjs",
    Buffer.from(fixture),
  );
  // The launcher names the machine's Node where it is, so that it runs whatever PATH it is given.
  const node = direct("command -v node").trim();
  direct(
    "cat > ~/.local/bin/claude && chmod +x ~/.local/bin/claude",
    Buffer.from(
      `#!/bin/sh\nexec "${node}" "$HOME/.local/share/yuki-lab/fake-claude.mjs" "$@"\n`,
    ),
  );
}

describe.skipIf(LAB === undefined)(
  "the remote program against real sshd",
  { timeout: 600_000 },
  () => {
    it("is put on a machine with a Node of its own, runs a command there through the daemon, keeps a session through the connection's death, and is stopped by the disconnect", async () => {
      const s = await station("lab", {
        daemonArgs: [
          "--with-runtimes",
          `/home/lab/${FIXTURES}/scripted-runtime.cjs`,
        ],
      });
      try {
        // A clean machine: a daemon of an earlier run ended by its pid file, and the program's root gone.
        s.direct(
          `p=$(cut -d" " -f1 ~/.yuki-remote/run/agent-1.pid 2>/dev/null); if [ -n "$p" ]; then kill "$p" 2>/dev/null; sleep 1; fi; rm -rf ~/.yuki-remote`,
        );
        prepare(s.direct);
        // A repository on the machine, to find and to add as a project.
        s.direct(
          "rm -rf ~/repo ~/fresh; mkdir -p ~/repo/packages/ui; cd ~/repo && git init --quiet && git commit --quiet --allow-empty -m First",
        );
        const { sha256 } = built();
        const { hosts } = await s.call<SshHostResults["importConfig"]>(
          "importConfig",
          { aliases: ["lab"] },
        );
        const host = expectPresent(hosts[0]);
        const records: Seen[] = [];
        s.world.host.ssh.watch(host.machineId, (method, params) => {
          if (method === "session.record") {
            records.push(params as unknown as Seen);
          }
        });
        // Connect: the program is put on the machine and joined, and the machine said of on the connection.
        await s.call("connect", { hostId: host.id });
        const up = await s.standing(host.id, "connected");
        expect(up).toMatchObject({
          stage: null,
          failure: null,
          remote: {
            version: sha256,
            nodeVersion: "v24.22.3",
            platform: "linux",
            arch: "x64",
            libc: "glibc",
          },
        });
        const log = await s.details(host.id);
        const said = (line: string): number => log.indexOf(line);
        expect(said("the machine: ")).toBeGreaterThan(0);
        expect(said("put ")).toBeGreaterThan(said("the machine: "));
        expect(said("the remote program is up")).toBeGreaterThan(said("put "));
        expect(said("connected in")).toBeGreaterThan(
          said("the remote program is up"),
        );
        // A command run on the machine through the daemon.
        const ssh = s.world.host.ssh;
        const gitVersion = await ssh.git(
          host.machineId,
          ["--version"],
          "/home/lab",
        );
        expect(gitVersion.code).toBe(0);
        expect(gitVersion.stdout).toMatch(/^git version /u);
        const hello = await ssh
          .requireProgram(host.machineId)
          .request("hello", {});
        expect(hello).toMatchObject({
          sha256,
          home: "/home/lab",
        });
        // The daemon reports the target of the system node symlink.
        expect(hello.execPath).toMatch(/^[^\s]*\/bin\/node$/u);
        expect(hello.runtimes).toContain("scripted");
        // Its places and repositories, asked there; a new project made there.
        const listed = await s.world.call<PlaceListing>("places", "list", {
          machineId: host.machineId,
          path: "~",
        });
        expect(listed.entries.map((one) => one.name)).toEqual(
          expect.arrayContaining(["repo", ".yuki-remote"]),
        );
        const scan = await s.world.call<NestedScan>("projects", "scanNested", {
          machineId: host.machineId,
          path: "~",
        });
        // (Whatever else the lab's home holds from earlier experiments is found too.)
        expect(scan.repositories.map((one) => one.path)).toContain(
          "/home/lab/repo",
        );
        const fresh = await s.world.call<ProjectResults["createFresh"]>(
          "projects",
          "createFresh",
          {
            machineId: host.machineId,
            parent: "~",
            name: "fresh",
          },
        );
        expect(fresh.project.path).toBe("/home/lab/fresh");
        expect(s.direct("git -C ~/fresh log --format=%s -1").trim()).toBe(
          "Initial commit",
        );
        // A session on the scripted CLI, a turn under way when the SSH connection is killed.
        const program = ssh.requireProgram(host.machineId);
        const { sessionId } = await program.startSession(
          {
            hostId: "task-lab",
            runtimeId: "scripted",
            installation: {
              kind: "available",
              via: "executable",
              command: hello.execPath,
              version: "0.0.0-test",
            },
            options: {
              cwd: "/home/lab",
              env: { YUKI_SCRIPT_TICK_MS: "40", YUKI_SCRIPT_COUNT: "80" },
            },
          },
          60_000,
        );
        await program.request("session.control", {
          sessionId,
          op: "prompt",
          args: { input: "over the real connection" },
        });
        await until(
          () =>
            eventsOf(records, sessionId).filter(
              (one) => one.kind === "text_delta",
            ).length >= 8,
          "the first pieces",
          30_000,
        );
        // The SSH connection is killed, as a lost one is: nothing is said to the machine.
        const missed = expectPresent(records.at(-1)).seq;
        process.kill(s.masterPid(host), "SIGKILL");
        await s.standing(host.id, "reconnecting");
        await s.standing(host.id, "connected");
        // The session is the daemon's: it went on, and what came in between is replayed first.
        await until(
          () =>
            eventsOf(records, sessionId).some(
              (one) => one.kind === "turn_ended",
            ),
          "the turn to end",
          60_000,
        );
        const after = records
          .filter((one) => one.sessionId === sessionId && one.seq > missed)
          .map((one) => one.seq);
        expect(after[0]).toBe(missed + 1);
        expect(after).toEqual(after.map((_seq, at) => missed + 1 + at));
        expect(
          eventsOf(records, sessionId).filter(
            (one) => one.kind === "text_delta",
          ),
        ).toHaveLength(80);
        const again = ssh.requireProgram(host.machineId);
        const status = await again.request("daemon.status", {});
        expect(status.sessions).toEqual([
          expect.objectContaining({ sessionId, live: true }),
        ]);
        expect(status.clients.map((one) => one.kind)).toEqual(["host"]);
        // The session ends by the host's word; the disconnect stops the daemon, and nothing of
        // Yuki's is left running on the machine.
        await again.request("session.control", { sessionId, op: "dispose" });
        await s.call("disconnect", { hostId: host.id });
        await until(
          () => !s.daemonThere(),
          "the daemon to stop on the machine",
          30_000,
        );
        expect(
          s
            .direct(
              "ps -eo args | grep -c '[s]etsuna-remote.cjs daemon' || true",
            )
            .trim(),
        ).toBe("0");
        expect(await s.details(host.id)).toContain(
          "the remote program stopped: no session was alive in it",
        );
      } finally {
        await s.halt();
      }
    });

    it("finds the Node a version manager put where it is not on every PATH, and runs the program on it", async () => {
      const s = await station("labnvm", { node: false });
      try {
        const { hosts } = await s.call<SshHostResults["importConfig"]>(
          "importConfig",
          { aliases: ["labnvm"] },
        );
        const host = expectPresent(hosts[0]);
        await s.call("connect", { hostId: host.id });
        const up = await s.standing(host.id, "connected");
        const { sha256 } = built();
        expect(up.remote).toMatchObject({
          version: sha256,
          nodeVersion: "v24.22.3",
        });
        // Debian's bash reads the user's rc for a command over ssh too, so the command's PATH has
        // it already; where it would not, the login shell's PATH is asked next.
        expect(await s.details(host.id)).toMatch(
          /Node v24\.22\.3 at \/home\/labnvm\/\.nvm\/versions\/node\/v24\.22\.3\/bin\/node|is on the login shell's PATH/u,
        );
        const hello = await s.world.host.ssh
          .requireProgram(host.machineId)
          .request("hello", {});
        // (The nvm directory's node is a link to the machine's one binary: the daemon names it by where it is.)
        expect(hello.node).toBe("v24.22.3");
        expect(
          await s.world.host.ssh.git(
            host.machineId,
            ["--version"],
            "/home/labnvm",
          ),
        ).toMatchObject({ code: 0 });
        await s.call("disconnect", { hostId: host.id });
        await until(() => !s.daemonThere(), "the daemon to stop", 30_000);
      } finally {
        await s.halt();
      }
    });

    it("brings nodejs.org's Node to a machine that has none, and runs the program on it", async () => {
      const s = await station("labnonode");
      try {
        s.direct("rm -rf ~/.yuki-remote");
        const { hosts } = await s.call<SshHostResults["importConfig"]>(
          "importConfig",
          { aliases: ["labnonode"] },
        );
        const host = expectPresent(hosts[0]);
        await s.call("connect", { hostId: host.id });
        const up = await s.standing(host.id, "connected");
        const { sha256 } = built();
        expect(up).toMatchObject({
          failure: null,
          remote: {
            version: sha256,
            nodeVersion: `v${NODE_VERSION}`,
            platform: "linux",
            libc: "glibc",
          },
        });
        const log = await s.details(host.id);
        expect(log).toContain(
          "no Node.js 24 or later on the machine: bringing nodejs.org's tar.gz build for linux-x64",
        );
        // Fetched by the host's own curl into a directory the host made, checked by its checksum,
        // and nothing half-fetched left beside it.
        expect(readdirSync(join(s.dataDir, "node")).sort()).toEqual([
          NODE_BUILDS["linux-x64"]["tar.gz"].file,
        ]);
        expect(log).toContain("is unpacked there");
        expect(log).toContain("the remote program is up");
        const hello = await s.world.host.ssh
          .requireProgram(host.machineId)
          .request("hello", {});
        expect(hello.execPath).toMatch(
          /^\/home\/lab\/\.yuki-remote\/runtimes\/node-[0-9a-f]{64}\/bin\/node$/u,
        );
        expect(hello.node).toBe(`v${NODE_VERSION}`);
        const gitVersion = await s.world.host.ssh.git(
          host.machineId,
          ["--version"],
          "/home/lab",
        );
        expect(gitVersion.code).toBe(0);
        expect(gitVersion.stdout).toMatch(/^git version /u);
        // The archive and what it unpacked to, and nothing else.
        expect(
          s.direct("ls ~/.yuki-remote/runtimes").trim().split("\n"),
        ).toHaveLength(2);
        await s.call("disconnect", { hostId: host.id });
        await until(() => !s.daemonThere(), "the daemon to stop", 30_000);
        s.direct("rm -rf ~/.yuki-remote");
      } finally {
        await s.halt();
      }
    });

    it("makes an agent on the machine, asks the machine for its runtimes, runs a conversation and a task there, and reads a run on through the host's restart", async () => {
      const s = await station("lab", {
        taskRuns: true,
        daemonArgs: [
          "--with-runtimes",
          `/home/lab/${FIXTURES}/scripted-runtime.cjs`,
        ],
      });
      /** The newest run of a task, as the host keeps it. */
      const runOf = (taskId: string) =>
        s.world.host.store.get(
          "SELECT status, error, session_id, reported FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
          taskId,
        ) as
          | {
              status: string;
              error: string | null;
              session_id: string | null;
              reported: number;
            }
          | undefined;
      /** What a followed session says: its rows, and the message being written (in its core). */
      const textOf = (sessionId: string): string => {
        const saidOf = (message: unknown): string => {
          const content = (message as { content?: unknown } | undefined)
            ?.content;
          return Array.isArray(content)
            ? content
                .map((block: { type: string; text?: string }) =>
                  block.type === "text" ? (block.text ?? "") : "",
                )
                .join("")
            : "";
        };
        return [
          ...s.world.transcript(sessionId).map((row) => saidOf(row.message)),
          saidOf(s.world.core(sessionId)?.streaming),
        ].join("\n");
      };
      /** The pieces the scripted CLI said so far, in the order they were read. */
      const pieces = (sessionId: string): number[] =>
        [...textOf(sessionId).matchAll(/piece (\d+)\/\d+/gu)].map((one) =>
          Number(one[1]),
        );
      const sessionsOf = () =>
        s.world
          .call<SshHostResults["sessions"]>("sshHosts", "sessions", {
            hostId: host.id,
          })
          .then((one) => one.sessions);
      let host: SshHostView;
      try {
        // A clean machine: a daemon of an earlier run ended by its pid file, and the program's root gone.
        s.direct(
          `p=$(cut -d" " -f1 ~/.yuki-remote/run/agent-1.pid 2>/dev/null); if [ -n "$p" ]; then kill "$p" 2>/dev/null; sleep 1; fi; rm -rf ~/.yuki-remote ~/repo`,
        );
        prepare(s.direct);
        // A repository on the machine whose scripted CLI takes its time: a turn of 100 pieces,
        // 150 ms apart, which outlasts a reconnection and the host's restart.
        s.direct(
          `mkdir -p ~/repo && cd ~/repo && printf '%s' '{"TICK_MS":150,"COUNT":100}' > .yuki-script-cli.json && git init --quiet && git add . && git commit --quiet -m First`,
        );
        const { hosts } = await s.call<SshHostResults["importConfig"]>(
          "importConfig",
          { aliases: ["lab"] },
        );
        host = expectPresent(hosts[0]);
        await s.call("connect", { hostId: host.id });
        await s.standing(host.id, "connected");
        // What the machine has, asked there: each CLI's own `--version` runs on that computer,
        // which has none, and the scripted one is listed with its model.
        const { runtimes } = await s.world.call<{
          runtimes: AgentRuntimeInfo[];
        }>("agents", "runtimes", { machineId: host.machineId });
        expect(runtimes.map((one) => one.id as string)).toContain("scripted");
        expect(
          runtimes.find((one) => (one.id as string) === "scripted")?.models,
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: "scripted-1", default: true }),
          ]),
        );
        // An agent on the machine: its directory is made there, under the program's root.
        const far = (
          await s.world.call<AgentResults["create"]>("agents", "create", {
            name: "Far",
            runtime: "scripted",
            machineId: host.machineId,
          })
        ).agent;
        expect(far.home).toBe(`/home/lab/.yuki-remote/agents/${far.id}`);
        expect(
          s.direct(`test -d ${far.home} && printf yes || true`).trim(),
        ).toBe("yes");
        const machines = section<
          { id: string; kind: string; status: string; build: string | null }[]
        >(s.world.client, "machines", "list");
        expect(
          machines?.find((one) => one.id === host.machineId),
        ).toMatchObject({ kind: "ssh", status: "online", build: "current" });
        const { project } = await s.world.call<ProjectResults["add"]>(
          "projects",
          "add",
          { machineId: host.machineId, path: "~/repo" },
        );
        expect(project.path).toBe("/home/lab/repo");
        // A conversation in the machine's project, and its reply read from the machine's session.
        const conversation = await s.world.conversation(project.id, [far.id]);
        const { replies } = await s.world.send({
          conversationId: conversation.id,
          text: "Say something from over there.",
        });
        // Over the real connection a session takes its time to open there: the reply has minutes.
        await until(
          () =>
            s.world.row(conversation.id, expectPresent(replies[0]).id)
              ?.status === "done",
          `the reply to be done (it reads ${s.world.row(conversation.id, expectPresent(replies[0]).id)?.status})`,
          120_000,
        );
        const row = expectPresent(
          s.world.row(conversation.id, expectPresent(replies[0]).id),
        );
        expect(row.text).toContain("piece 100/100");
        const chat = await s.world.session(conversation.id, far.id);
        // A task there: a worktree is made there, and the run's turn goes on while nobody reads it.
        const made = await s.world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [
              {
                title: "Long",
                description: "Take your time.",
                assignee: far.id,
              },
            ],
          },
        );
        const task = expectPresent(made.tasks[0]);
        await until(
          () => runOf(task.id)?.session_id != null,
          "the run's session",
          60_000,
        );
        const sessionId = expectPresent(
          expectPresent(runOf(task.id)).session_id,
        );
        await s.world.follow(`sessions.${sessionId}`);
        await until(
          () => pieces(sessionId).length >= 3,
          "the first pieces",
          60_000,
        );
        expect(
          s
            .direct(
              `test -d /home/lab/.yuki-remote/worktrees/task-1 && printf yes || true`,
            )
            .trim(),
        ).toBe("yes");
        // The SSH connection is killed, as a lost one is: the run goes on there, and what it
        // said meanwhile is read without a gap.
        process.kill(s.masterPid(host), "SIGKILL");
        await s.standing(host.id, "reconnecting");
        await s.standing(host.id, "connected");
        await until(
          () => pieces(sessionId).length >= 12,
          "pieces after the reconnection",
          60_000,
        );
        const seen = pieces(sessionId);
        expect(seen).toEqual(
          Array.from({ length: seen.length }, (_value, at) => at + 1),
        );
        expect(runOf(task.id)?.status).toBe("running");
        // The host stops under the run, and starts again on the same directory: the connection
        // the user asked for is brought up again by itself, the run is taken up from where the
        // transcript stood, and it ends as the run it was.
        const before = pieces(sessionId);
        await s.again();
        await s.standing(host.id, "connected");
        await until(
          () => runOf(task.id)?.status === "completed",
          `the run to be completed (it reads ${runOf(task.id)?.status}: ${runOf(task.id)?.error ?? ""})`,
          120_000,
        );
        expect(runOf(task.id)).toMatchObject({
          error: null,
          reported: 1,
          session_id: sessionId,
        });
        await s.world.follow(`sessions.${sessionId}`);
        await until(
          () => pieces(sessionId).length === 100,
          "the whole turn on the page",
          30_000,
        );
        const read = pieces(sessionId);
        expect(read).toEqual(
          Array.from({ length: 100 }, (_value, at) => at + 1),
        );
        expect(read.slice(0, before.length)).toEqual(before);
        await until(
          () =>
            s.world.host.store.readValue(
              sqlText,
              "SELECT status FROM task WHERE id = ?",
              task.id,
            ) === "in_review",
          "the task to be in review",
        );
        // The machine's sessions, as the page lists them: the conversation's and the task's, by
        // the host's records. Ended from the page, both; and the program, with nothing alive in
        // it, goes as the connection is taken down.
        const sessions = await sessionsOf();
        expect(sessions.map((one) => one.hostId).sort()).toEqual(
          [chat, sessionId].sort(),
        );
        expect(sessions.every((one) => one.live)).toBe(true);
        for (const one of sessions) {
          await s.world.call("sshHosts", "stopSession", {
            hostId: host.id,
            sessionId: one.sessionId,
          });
        }
        expect((await sessionsOf()).every((one) => !one.live)).toBe(true);
        await s.call("disconnect", { hostId: host.id });
        await until(
          () => !s.daemonThere(),
          "the daemon to stop on the machine",
          30_000,
        );
        expect(await s.details(host.id)).toContain(
          "the remote program stopped: no session was alive in it",
        );
      } finally {
        await s.halt();
      }
    });

    it("ends nothing of a run on a machine by another session of it ending from the page, halfway through the run", async () => {
      const s = await station("labnvm", {
        taskRuns: true,
        daemonArgs: [
          "--with-runtimes",
          `/home/labnvm/${FIXTURES}/scripted-runtime.cjs`,
        ],
      });
      /** The newest run of a task, as the host keeps it. */
      const runOf = (taskId: string) =>
        s.world.host.store.get(
          "SELECT status, error, session_id, reported FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
          taskId,
        ) as
          | {
              status: string;
              error: string | null;
              session_id: string | null;
              reported: number;
            }
          | undefined;
      /** What a followed session says: its rows, and the message being written (in its core). */
      const textOf = (sessionId: string): string => {
        const saidOf = (message: unknown): string => {
          const content = (message as { content?: unknown } | undefined)
            ?.content;
          return Array.isArray(content)
            ? content
                .map((block: { type: string; text?: string }) =>
                  block.type === "text" ? (block.text ?? "") : "",
                )
                .join("")
            : "";
        };
        return [
          ...s.world.transcript(sessionId).map((row) => saidOf(row.message)),
          saidOf(s.world.core(sessionId)?.streaming),
        ].join("\n");
      };
      /** The pieces the scripted CLI said so far, in the order they were read. */
      const pieces = (sessionId: string): number[] =>
        [...textOf(sessionId).matchAll(/piece (\d+)\/\d+/gu)].map((one) =>
          Number(one[1]),
        );
      const sessionsOf = (hostId: string) =>
        s.world
          .call<SshHostResults["sessions"]>("sshHosts", "sessions", {
            hostId,
          })
          .then((one) => one.sessions);
      try {
        // A clean machine, and a repository whose scripted CLI takes its time.
        s.direct(
          `p=$(cut -d" " -f1 ~/.yuki-remote/run/agent-1.pid 2>/dev/null); if [ -n "$p" ]; then kill "$p" 2>/dev/null; sleep 1; fi; rm -rf ~/.yuki-remote ~/repo`,
        );
        prepare(s.direct);
        s.direct(
          `mkdir -p ~/repo && cd ~/repo && printf '%s' '{"TICK_MS":150,"COUNT":100}' > .yuki-script-cli.json && git init --quiet && git add . && git commit --quiet -m First`,
        );
        const { hosts } = await s.call<SshHostResults["importConfig"]>(
          "importConfig",
          { aliases: ["labnvm"] },
        );
        const host = expectPresent(hosts[0]);
        await s.call("connect", { hostId: host.id });
        await s.standing(host.id, "connected");
        const far = (
          await s.world.call<AgentResults["create"]>("agents", "create", {
            name: "Far",
            runtime: "scripted",
            machineId: host.machineId,
          })
        ).agent;
        const { project } = await s.world.call<ProjectResults["add"]>(
          "projects",
          "add",
          { machineId: host.machineId, path: "~/repo" },
        );
        // A conversation on the machine, answered: its session stays there, idle.
        const conversation = await s.world.conversation(project.id, [far.id]);
        const { replies } = await s.world.send({
          conversationId: conversation.id,
          text: "Say something from over there.",
        });
        await until(
          () =>
            s.world.row(conversation.id, expectPresent(replies[0]).id)
              ?.status === "done",
          `the reply to be done (it reads ${s.world.row(conversation.id, expectPresent(replies[0]).id)?.status})`,
          120_000,
        );
        const chat = await s.world.session(conversation.id, far.id);
        // A task there, its run's turn going on.
        const made = await s.world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [
              {
                title: "Long",
                description: "Take your time.",
                assignee: far.id,
              },
            ],
          },
        );
        const task = expectPresent(made.tasks[0]);
        await until(
          () => runOf(task.id)?.session_id != null,
          "the run's session",
          60_000,
        );
        const sessionId = expectPresent(
          expectPresent(runOf(task.id)).session_id,
        );
        await s.world.follow(`sessions.${sessionId}`);
        await until(
          () => pieces(sessionId).length >= 3,
          "the first pieces",
          60_000,
        );
        // Halfway through the run, the conversation's session is ended from the page: the machine
        // says that one is over, and the run, in a session of its own, goes on to its end.
        const chatNative = (await sessionsOf(host.id)).find(
          (one) => one.hostId === chat,
        )?.sessionId;
        expect(chatNative).toBeDefined();
        await s.world.call("sshHosts", "stopSession", {
          hostId: host.id,
          sessionId: chatNative,
        });
        for (const end = Date.now() + 30_000; ; ) {
          const one = (await sessionsOf(host.id)).find(
            (it) => it.sessionId === chatNative,
          );
          if (one === undefined || !one.live) {
            break;
          }
          if (Date.now() > end) {
            throw new Error(
              `the conversation's session is live on the machine still`,
            );
          }
          await new Promise((resolve) => {
            setTimeout(resolve, 500);
          });
        }
        const before = pieces(sessionId).length;
        await until(
          () => pieces(sessionId).length >= before + 5,
          "pieces after the other session's end",
          60_000,
        );
        expect(runOf(task.id)?.status).toBe("running");
        await until(
          () => runOf(task.id)?.status === "completed",
          `the run to be completed (it reads ${runOf(task.id)?.status}: ${runOf(task.id)?.error ?? ""})`,
          120_000,
        );
        expect(runOf(task.id)).toMatchObject({
          error: null,
          reported: 1,
          session_id: sessionId,
        });
        await until(
          () => pieces(sessionId).length === 100,
          "the whole turn on the page",
          30_000,
        );
        expect(pieces(sessionId)).toEqual(
          Array.from({ length: 100 }, (_value, at) => at + 1),
        );
        expect(textOf(sessionId)).not.toMatch(
          /stopped before this reply finished|ended on the machine/u,
        );
        // The run's session ended too, the program has nothing alive in it, and goes as the
        // connection is taken down.
        const runNative = (await sessionsOf(host.id)).find(
          (one) => one.hostId === sessionId,
        )?.sessionId;
        await s.world.call("sshHosts", "stopSession", {
          hostId: host.id,
          sessionId: runNative,
        });
        expect((await sessionsOf(host.id)).every((one) => !one.live)).toBe(
          true,
        );
        await s.call("disconnect", { hostId: host.id });
        await until(() => !s.daemonThere(), "the daemon to stop", 30_000);
      } finally {
        await s.halt();
      }
    });

    it("adds a collision suffix when another host already uses a suggested branch on the same machine", async () => {
      const options = {
        taskRuns: true,
        daemonArgs: [
          "--with-runtimes",
          `/home/labnvm/${FIXTURES}/scripted-runtime.cjs`,
        ],
      };
      /** The task's worktree on the machine, as the host keeps it. */
      const madeOf = (s: Awaited<ReturnType<typeof station>>, taskId: string) =>
        s.world.host.store.get(
          "SELECT worktree_path, worktree_branch FROM task WHERE id = ?",
          taskId,
        ) as { worktree_path: string; worktree_branch: string } | undefined;
      /** A host on the machine: connected, with an agent on it, its project and a task run to its end. */
      const runTask = async (
        s: Awaited<ReturnType<typeof station>>,
        base?: string,
        name = "Far",
      ) => {
        const { hosts } = await s.call<SshHostResults["importConfig"]>(
          "importConfig",
          { aliases: ["labnvm"] },
        );
        const host = expectPresent(hosts[0]);
        await s.call("connect", { hostId: host.id });
        await s.standing(host.id, "connected");
        const far = (
          await s.world.call<AgentResults["create"]>("agents", "create", {
            name,
            runtime: "scripted",
            machineId: host.machineId,
          })
        ).agent;
        const { project } = await s.world.call<ProjectResults["add"]>(
          "projects",
          "add",
          { machineId: host.machineId, path: "~/repo" },
        );
        const made = await s.world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [
              {
                title: "Long",
                branchSlug: "long-task",
                description: "Take your time.",
                assignee: far.id,
                ...(base === undefined ? {} : { base }),
              },
            ],
          },
        );
        return { host, project, task: expectPresent(made.tasks[0]) };
      };
      // Both hosts request the same name.
      const first = await station("labnvm", options);
      let firstWorktree = "";
      try {
        first.direct(
          `p=$(cut -d" " -f1 ~/.yuki-remote/run/agent-1.pid 2>/dev/null); if [ -n "$p" ]; then kill "$p" 2>/dev/null; sleep 1; fi; rm -rf ~/.yuki-remote ~/repo`,
        );
        prepare(first.direct);
        first.direct(
          `mkdir -p ~/repo && cd ~/repo && printf '%s' '{"TICK_MS":150,"COUNT":20}' > .yuki-script-cli.json && git init --quiet && git add . && git commit --quiet -m First`,
        );
        const { task } = await runTask(first);
        await until(
          () =>
            first.world.host.store.readValue(
              sqlText,
              "SELECT status FROM task_run WHERE task_id = ?",
              task.id,
            ) === "completed",
          "the first host's run to be completed",
          120_000,
        );
        expect(madeOf(first, task.id)).toMatchObject({
          worktree_branch: "yuki/long-task",
        });
        firstWorktree = expectPresent(madeOf(first, task.id)).worktree_path;
      } finally {
        // The host goes with its directory, as one does that a user starts elsewhere with another
        // directory: the worktree and the branch stay on the machine.
        await first.halt();
      }
      // The second host, on a directory of its own, lists the same repository on the machine:
      // its task of the same number finds the name taken, and takes the next of its names.
      const second = await station("labnvm", options);
      try {
        const { host, project, task } = await runTask(second);
        await until(
          () =>
            second.world.host.store.readValue(
              sqlText,
              "SELECT status FROM task_run WHERE task_id = ?",
              task.id,
            ) === "completed",
          `the second host's run to be completed (it reads ${second.world.host.store.get("SELECT status, error FROM task_run WHERE task_id = ?", task.id) && JSON.stringify(second.world.host.store.get("SELECT status, error FROM task_run WHERE task_id = ?", task.id))})`,
          120_000,
        );
        expect(madeOf(second, task.id)).toEqual({
          worktree_path: `/home/labnvm/.yuki-remote/worktrees/task-1-${project.primaryDirectoryId?.replaceAll("-", "").slice(0, 8)}`,
          worktree_branch: "yuki/long-task-2",
        });
        // The first's is in the repository as it was.
        expect(
          second.direct(`git -C ~/repo worktree list --porcelain`),
        ).toContain(`worktree ${firstWorktree}`);
        expect(
          second.direct(`git -C ${firstWorktree} status --porcelain`),
        ).toBe("");
        // What git said of a worktree that could not be made is in the SSH host's Details, under
        // a sentence that says which way it went.
        const refused = await runTask(second, "no-such-branch", "Farther");
        await until(
          () =>
            second.world.host.store.readValue(
              sqlText,
              "SELECT status FROM task_run WHERE task_id = ?",
              refused.task.id,
            ) === "failed",
          "the run with a base that is not there to fail",
          60_000,
        );
        expect(
          second.world.host.store.readValue(
            sqlNullableText,
            "SELECT error FROM task_run WHERE task_id = ?",
            refused.task.id,
          ),
        ).toBe(
          "The worktree could not be made: what it starts at, no-such-branch, is not in the repository. Git's own words are in the SSH host's Details.",
        );
        expect(await second.details(host.id)).toContain(
          "invalid reference: no-such-branch",
        );
        second.direct(
          `p=$(cut -d" " -f1 ~/.yuki-remote/run/agent-1.pid 2>/dev/null); if [ -n "$p" ]; then kill "$p" 2>/dev/null; sleep 1; fi; rm -rf ~/.yuki-remote ~/repo`,
        );
      } finally {
        await second.halt();
      }
    });

    it("finds a `claude` on the machine's PATH with no runtime of the test's given the daemon, lists it with its models, and runs a conversation and a task on it, as a host started on its own does", async () => {
      const s = await station("lab", { taskRuns: true, loginShell: true });
      /** The newest run of a task, as the host keeps it. */
      const runOf = (taskId: string) =>
        s.world.host.store.get(
          "SELECT status, error, session_id, reported FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
          taskId,
        ) as
          | {
              status: string;
              error: string | null;
              session_id: string | null;
              reported: number;
            }
          | undefined;
      let host: SshHostView;
      try {
        // A clean machine: a daemon of an earlier run ended by its pid file, and the program's root gone.
        s.direct(
          `p=$(cut -d" " -f1 ~/.yuki-remote/run/agent-1.pid 2>/dev/null); if [ -n "$p" ]; then kill "$p" 2>/dev/null; sleep 1; fi; rm -rf ~/.yuki-remote ~/repo`,
        );
        prepare(s.direct);
        // The lab's fake claude, on the machine as the real one is put there; and what it says of itself.
        fakeClaude(s.direct);
        expect(s.direct("~/.local/bin/claude --version")).toBe(
          "2.1.332 (Claude Code)\n",
        );
        // A repository whose knobs make the fake's turns short.
        s.direct(
          `mkdir -p ~/repo && cd ~/repo && printf '%s' '{"TICK_MS":100,"COUNT":4}' > .yuki-script-cli.json && git init --quiet && git add . && git commit --quiet -m First`,
        );
        const { hosts } = await s.call<SshHostResults["importConfig"]>(
          "importConfig",
          { aliases: ["lab"] },
        );
        host = expectPresent(hosts[0]);
        const records: Seen[] = [];
        s.world.host.ssh.watch(host.machineId, (method, params) => {
          if (method === "session.record") {
            records.push(params as unknown as Seen);
          }
        });
        await s.call("connect", { hostId: host.id });
        await s.standing(host.id, "connected");
        // The daemon asked the login shell, as one the host starts does: the launcher is on its
        // PATH. Its runtimes are oar's own: the scripted one was not given it.
        const hello = await s.world.host.ssh
          .requireProgram(host.machineId)
          .request("hello", {});
        expect(hello.loginShell.status).toBe("captured");
        expect(hello.runtimes).toContain("claude");
        expect(hello.runtimes).not.toContain("scripted");
        // What the machine has, asked there: the fake by its identity, signed in, with its models.
        const { runtimes } = await s.world.call<{
          runtimes: AgentRuntimeInfo[];
        }>("agents", "runtimes", { machineId: host.machineId });
        expect(runtimes.map((one) => one.id)).not.toContain("scripted");
        const claude = runtimes.find((one) => one.id === "claude");
        expect(claude).toMatchObject({
          label: "Claude Code",
          status: "available",
          version: expect.stringContaining("2.1.332"),
        });
        expect(claude?.models).toEqual([
          {
            id: "fake-sonnet",
            name: "fake-sonnet",
            default: false,
            efforts: ["low", "medium", "high"],
          },
          {
            id: "fake-opus",
            name: "fake-opus",
            default: false,
            efforts: ["low", "medium", "high"],
          },
        ]);
        // An agent on the machine that runs it, and a project of the machine's.
        const far = (
          await s.world.call<AgentResults["create"]>("agents", "create", {
            name: "Far",
            runtime: "claude",
            machineId: host.machineId,
          })
        ).agent;
        expect(far).toMatchObject({
          runtime: "claude",
          machineId: host.machineId,
        });
        const { project } = await s.world.call<ProjectResults["add"]>(
          "projects",
          "add",
          { machineId: host.machineId, path: "~/repo" },
        );
        // The project's files, as the composer's path menu asks for them: read there, by the program.
        expect(
          await s.world.call<ProjectResults["files"]>("projects", "files", {
            projectId: project.id,
          }),
        ).toEqual({ files: [".yuki-script-cli.json"], truncated: false });
        // A conversation in the project: the reply is the fake's, read from the machine's session.
        const conversation = await s.world.conversation(project.id, [far.id]);
        const { replies } = await s.world.send({
          conversationId: conversation.id,
          text: "Say something from over there.",
        });
        await until(
          () =>
            s.world.row(conversation.id, expectPresent(replies[0]).id)
              ?.status === "done",
          `the reply to be done (it reads ${s.world.row(conversation.id, expectPresent(replies[0]).id)?.status})`,
          120_000,
        );
        const said = expectPresent(
          s.world.row(conversation.id, expectPresent(replies[0]).id),
        );
        expect(said.text).toContain("Say something from piece 4/4");
        // A task: its brief tells of finish_task, and the fake calls that tool by name over the
        // bridge to the host's: the run is completed, and the task is in review.
        const made = await s.world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [
              {
                title: "Done",
                description: "Call finish_task.",
                assignee: far.id,
              },
            ],
          },
        );
        const task = expectPresent(made.tasks[0]);
        await until(
          () => runOf(task.id)?.status === "completed",
          `the run to be completed (it reads ${runOf(task.id)?.status}: ${runOf(task.id)?.error ?? ""})`,
          120_000,
        );
        expect(runOf(task.id)).toMatchObject({ error: null, reported: 1 });
        const sessionId = expectPresent(
          expectPresent(runOf(task.id)).session_id,
        );
        await s.world.follow(`sessions.${sessionId}`);
        // The call as the machine told of it: by the id it knows the session by.
        const nativeId = expectPresent(
          s.world.host.store.readValue(
            sqlNullableText,
            "SELECT native_id FROM session WHERE id = ?",
            sessionId,
          ),
        );
        await until(
          () =>
            eventsOf(records, nativeId).some(
              (event) => event.kind === "tool_call_ended",
            ),
          "the call's end to be read",
          30_000,
        );
        // By name, as the brief told of it; and answered by the host's own tool.
        expect(
          eventsOf(records, nativeId).filter((event) =>
            event.kind.startsWith("tool_call"),
          ),
        ).toEqual([
          expect.objectContaining({
            kind: "tool_call_started",
            callId: "toolu_1",
            tool: "mcp__yuki__finish_task",
          }),
          {
            kind: "tool_call_ended",
            callId: "toolu_1",
            content: [
              {
                type: "text",
                text: "Task #1 is now [in_review] and your summary is posted.",
              },
            ],
            result: "ok",
          },
        ]);
        await until(
          () =>
            s.world.host.store.readValue(
              sqlText,
              "SELECT status FROM task WHERE id = ?",
              task.id,
            ) === "in_review",
          "the task to be in review",
        );
        // The machine's sessions ended from its page, both, as the real one's idle ones are: the
        // program, with nothing alive in it, goes as the connection is taken down.
        const { sessions } = await s.world.call<SshHostResults["sessions"]>(
          "sshHosts",
          "sessions",
          { hostId: host.id },
        );
        expect(sessions).toHaveLength(2);
        expect(sessions.every((one) => one.live)).toBe(true);
        for (const one of sessions) {
          await s.world.call("sshHosts", "stopSession", {
            hostId: host.id,
            sessionId: one.sessionId,
          });
        }
        await s.call("disconnect", { hostId: host.id });
        await until(
          () => !s.daemonThere(),
          "the daemon to stop on the machine",
          30_000,
        );
      } finally {
        await s.halt();
      }
    });

    it("keeps a program of another build for the session it has, and takes its place at the next connection", async () => {
      const builds = await anotherBuild();
      const s = await station("lab", {
        bundle: builds.bundle,
        daemonArgs: [
          "--with-runtimes",
          `/home/lab/${FIXTURES}/scripted-runtime.cjs`,
        ],
      });
      /** The builds on the machine, by file name. */
      const versions = (): string[] =>
        s.direct("ls ~/.yuki-remote/versions").trim().split("\n").sort();
      try {
        s.direct(
          `p=$(cut -d" " -f1 ~/.yuki-remote/run/agent-1.pid 2>/dev/null); if [ -n "$p" ]; then kill "$p" 2>/dev/null; sleep 1; fi; rm -rf ~/.yuki-remote`,
        );
        prepare(s.direct);
        const { hosts } = await s.call<SshHostResults["importConfig"]>(
          "importConfig",
          { aliases: ["lab"] },
        );
        const host = expectPresent(hosts[0]);
        await s.call("connect", { hostId: host.id });
        await s.standing(host.id, "connected");
        expect(s.connection(host.id)).toMatchObject({
          remote: { version: builds.first.sha256 },
          program: { status: "running", failure: null },
        });
        // A session with a turn that outlasts the connection.
        const ssh = s.world.host.ssh;
        const program = ssh.requireProgram(host.machineId);
        const hello = await program.request("hello", {});
        const records: Seen[] = [];
        ssh.watch(host.machineId, (method, params) => {
          if (method === "session.record") {
            records.push(params as unknown as Seen);
          }
        });
        const { sessionId } = await program.startSession(
          {
            hostId: "task-build",
            runtimeId: "scripted",
            installation: {
              kind: "available",
              via: "executable",
              command: hello.execPath,
              version: "0.0.0-test",
            },
            options: {
              cwd: "/home/lab",
              env: {
                YUKI_SCRIPT_TICK_MS: "40",
                YUKI_SCRIPT_COUNT: "3000",
              },
            },
          },
          60_000,
        );
        await program.request("session.control", {
          sessionId,
          op: "prompt",
          args: { input: "a turn that outlasts the connection" },
        });
        await until(
          () =>
            eventsOf(records, sessionId).filter(
              (one) => one.kind === "text_delta",
            ).length >= 3,
          "the first pieces",
          60_000,
        );
        // The connection is killed and made again with another build to put there: the one
        // running has work under way, so it is kept, and the page is told that an update waits.
        process.kill(s.masterPid(host), "SIGKILL");
        await s.standing(host.id, "reconnecting");
        const kept = await s.standing(host.id, "connected");
        expect(kept).toMatchObject({
          remote: { version: builds.first.sha256 },
          program: { status: "update-pending", failure: null },
        });
        expect(await s.details(host.id)).toContain(
          "the remote program there is another build with work under way: it is kept until that ends, and this build takes its place at the next connection",
        );
        // The new build is put beside it, for the next time; the old one still answers.
        expect(versions()).toEqual(
          [builds.first, builds.another]
            .flatMap((one) => [`${one.sha256}.cjs`, `${one.sha256}.relay.cjs`])
            .sort(),
        );
        expect(
          await ssh.requireProgram(host.machineId).request("hello", {}),
        ).toMatchObject({ sha256: builds.first.sha256 });
        // The session ends; the disconnect stops the daemon with no session alive in it; the next
        // connection puts the new build in its place, and takes the old one away.
        await ssh
          .requireProgram(host.machineId)
          .request("session.control", { sessionId, op: "dispose" });
        await s.call("disconnect", { hostId: host.id });
        await until(
          () => !s.daemonThere(),
          "the daemon to stop on the machine",
          30_000,
        );
        await s.call("connect", { hostId: host.id });
        const replaced = await s.standing(host.id, "connected");
        expect(replaced).toMatchObject({
          remote: { version: builds.another.sha256 },
          program: { status: "running", failure: null },
        });
        expect(versions()).toEqual([
          `${builds.another.sha256}.cjs`,
          `${builds.another.sha256}.relay.cjs`,
        ]);
        expect(await s.details(host.id)).toContain(
          `took ${builds.first.sha256}.cjs away, a build no longer run`,
        );
        await s.call("disconnect", { hostId: host.id });
        await until(
          () => !s.daemonThere(),
          "the daemon to stop on the machine",
          30_000,
        );
      } finally {
        await s.halt();
        builds.close();
      }
    });
  },
);
