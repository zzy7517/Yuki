/*
 * Yuki's remote program on an SSH host, as the fake `ssh` of `sshyard.ts` stands for one
 * (`ssh/deploy.ts`, `ssh/remote.ts`, `ssh/hosts.ts`): put there by a connection, stage by stage,
 * and joined; the machine's places, repositories, new projects and worktrees asked of it there,
 * by the same code as this machine's; a session that outlives the connection it was opened on and
 * is read on from where the host left off; the Node brought to a machine that has none; and a
 * machine that cannot run the program, connected without it and saying why. The program is built
 * from the checkout when a connection needs it: built again at the next connection after a build
 * did not go. A file put over a connection is waited for no longer than a transfer's time.
 *
 * The program runs on the "host" for real: the fake runs the scripts with this machine's `sh`
 * under the scratch home, so the daemon is a daemon, its files are files, and its sessions run
 * the scripted CLI (`apps/remote/test/fixtures/`), never a real one.
 */
import { expectPresent } from "../../../test/expect-present";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentResults,
  WorkspaceStatusView,
  WorkspaceFileView,
  WorkspaceDiffView,
  CloneView,
  NestedScan,
  PlaceCapabilities,
  PlaceListing,
  PlaceResolved,
  PlaceSearchResult,
  ProjectResults,
  ReposResult,
  SshConnection,
  SshHostResults,
} from "@yuki/client-contracts";
import { section, until } from "./world";
import { reads } from "./sentence";
import { anotherBuild, FENCE, repository, usual, yard } from "./sshyard";
import { bundleOf, Deployer } from "../src/ssh/deploy";
import { putBytes, type LinkAccess } from "../src/ssh/transfer";
import { sha256Of } from "../src/ssh/node-runtime";
import { shellQuote, spawnSshStream } from "../src/ssh/run";
import { beforeAll, describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..", "..", "..");
beforeAll(async () => {
  // Ensure `apps/remote/dist` exists even when Vitest sharding runs this file first in a fresh checkout.
  await bundleOf(repoRoot)();
}, 120_000);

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

/** A refusal as a client reads it: the host's sentence, and the code and params it explains it by. */
type Refused = {
  message: string;
  problem: { code: string; params?: Record<string, string> };
};

const mode = (path: string): number => lstatSync(path).mode & 0o777;
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The status and stage of a host's connection as they moved, until it is connected. */
async function stages(
  lab: Awaited<ReturnType<typeof yard>>,
  hostId: string,
): Promise<string[]> {
  const seen: string[] = [];
  for (;;) {
    const connection: SshConnection | undefined = lab.connection(hostId);
    const key = `${connection?.status}:${connection?.stage ?? "-"}`;
    if (seen.at(-1) !== key) {
      seen.push(key);
    }
    // How the program stands is said of a connection that is up, and of no other.
    if (
      connection?.program !== undefined &&
      connection.status !== "connected"
    ) {
      throw new Error(
        `the connection is ${key} and already says of its program: ${JSON.stringify(connection.program)}`,
      );
    }
    if (connection?.status === "connected") {
      return seen;
    }
    if (
      connection?.status === "error" ||
      connection?.status === "auth-failed"
    ) {
      throw new Error(
        `the connection ended as ${key}: ${(await lab.details(hostId)).log}`,
      );
    }
    await sleep(5);
  }
}

/** The events of a session's records, flattened. */
type Seen = {
  sessionId: string;
  seq: number;
  record: {
    body?: {
      events?: { kind: string; text?: string }[];
      native?: Record<string, unknown>;
    };
  };
};
const eventsOf = (
  records: Seen[],
  sessionId: string,
): { kind: string; text?: string }[] =>
  records
    .filter((one) => one.sessionId === sessionId)
    .flatMap((one) => one.record.body?.events ?? []);

/** What the probe says of a machine that cannot run the program. */
const saysOf = (home: string, lines: string[]): string =>
  `${[FENCE, `home=${home}`, "os=Linux", "git=yes", ...lines].join("\n")}\n`;

/**
 * A "host" with the tools the deploy needs and no node on the PATH of a command, and the login
 * shells it might have: one that puts no Node on its PATH (`none`), and one that puts a Node where
 * a version manager does, under the home (`nvm`). The fake `ssh` is given the tools as the PATH of
 * every command and one of the shells as its `SHELL` (`sshyard.ts`, `plan`); without the shell,
 * the probe would read this computer's own profiles through `/bin/sh -l`.
 *
 * The shell is as the machine's own would be: its body stands for what a version manager adds to
 * the files only an *interactive* shell reads (`~/.bashrc`, `~/.zshrc`), so it is run when the
 * probe asks with `-i`, and is not when it asks with `-l` alone; the flags may come in one word
 * (`-ilc`), as the probe writes them.
 */
function machineWithoutNode() {
  const fixture = mkdtempSync(join(tmpdir(), "yuki-node-fixture-"));
  const tools = join(fixture, "tools");
  mkdirSync(tools);
  for (const tool of [
    "sh",
    "git",
    "tar",
    "sha256sum",
    "setsid",
    "env",
    "dirname",
    "basename",
    "cat",
    "mv",
    "mkdir",
    "rmdir",
    "chmod",
    "ls",
    "tr",
    "awk",
    "df",
    "uname",
    "getconf",
    "grep",
    "wc",
    "id",
    "rm",
    "cut",
    "sleep",
    "cp",
    "tail",
    "gzip",
  ]) {
    symlinkSync(
      execFileSync("sh", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
      }).trim(),
      join(tools, tool),
    );
  }
  const shell = (name: string, body: string): string => {
    const path = join(fixture, name);
    writeFileSync(
      path,
      [
        "#!/bin/sh",
        // Asked as the machine's login shell, interactive or not: `-l -c …`, `-ilc …`. Only the
        // interactive one reads the files the body stands for.
        'case "$1" in',
        '  -l) shift; exec /bin/sh "$@" ;;',
        "  -il|-li) shift; interactive=-i ;;",
        '  -ilc|-lic) interactive=-i; set -- -c "$2" ;;',
        String.raw`  *) printf "the login shell was asked as %s\n" "$1" >&2; exit 2 ;;`,
        "esac",
        `${body}exec /bin/sh $interactive "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return path;
  };
  /** A Node of the test's under a directory, run as the machine's own would be. */
  const nodeAt = (dir: string): string => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "node");
    writeFileSync(path, `#!/bin/sh\nexec ${process.execPath} "$@"\n`, {
      mode: 0o755,
    });
    return path;
  };
  return {
    fixture,
    tools,
    shell,
    nodeAt,
    /** A "Node of nodejs.org" of the test's: an archive of the shape of its, whose node is this machine's. */
    archive: (): { path: string; sha256: string } => {
      const name = "node-v24.22.3-linux-x64";
      mkdirSync(join(fixture, name, "bin"), { recursive: true });
      writeFileSync(
        join(fixture, name, "bin", "node"),
        `#!/bin/sh\nexec ${process.execPath} "$@"\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(fixture, name, "README.md"),
        "a stand-in for nodejs.org's build\n",
      );
      const path = join(fixture, "node-fixture.tar.gz");
      execFileSync("tar", ["-czf", path, "-C", fixture, name]);
      return { path, sha256: sha256Of(path) };
    },
    /** A fetch of the test's, asked as curl is: asked for the archive, and gives it, or fails with these words. */
    fetch: (
      gives: { path: string } | { words: string },
    ): { program: string; asked: string } => {
      const program = join(fixture, "curl");
      const asked = join(fixture, "asked.log");
      writeFileSync(
        program,
        `#!/bin/sh
out=""; url=""
while [ $# -gt 0 ]; do case "$1" in --output) out="$2"; shift;; *.tar.gz|*.tar.xz) url="$1";; esac; shift; done
printf '%s\\n' "$url" >> ${asked}
${
  "path" in gives
    ? `cp ${gives.path} "$out"`
    : `printf '%s\\n' ${JSON.stringify(gives.words)} >&2; exit 23`
}
`,
        { mode: 0o755 },
      );
      return { program, asked };
    },
    /** The options of the host's, as the host's are: kept under the data directory, which nothing made yet. */
    node: (data: string, fetch: string, sum: string) => ({
      dir: join(data, "node"),
      fetch,
      dist: "https://nodejs.invalid/dist/v24.22.3",
      builds: {
        "linux-x64": {
          "tar.gz": { file: "node-fixture.tar.gz", sha256: sum },
          "tar.xz": { file: "node-fixture.tar.gz", sha256: sum },
        },
        "linux-arm64": {
          "tar.gz": { file: "node-fixture.tar.gz", sha256: sum },
          "tar.xz": { file: "node-fixture.tar.gz", sha256: sum },
        },
      },
    }),
    close: () => {
      rmSync(fixture, { recursive: true, force: true });
    },
  };
}

/**
 * A checkout of the test's own, whose build (`scripts/remote.mjs`) is scripted: while a file
 * `no-room` is in its root it fails as one does when the disk is full, and after that it puts the
 * build of this checkout under its own `apps/remote/dist` with a meta of the real one's shape
 * (naming the files from the checkout's root).
 */
function checkoutWhoseBuildFailsFirst() {
  const root = mkdtempSync(join(tmpdir(), "yuki-build-root-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "no-room"), "");
  const built = join(import.meta.dirname, "..", "..", "remote", "dist");
  writeFileSync(
    join(root, "scripts", "remote.mjs"),
    `import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(root, "no-room"))) {
  process.stderr.write("node:fs: ENOSPC: no space left on device, write '\\n");
  process.exit(1);
}
const from = ${JSON.stringify(built)};
const dist = join(root, "apps", "remote", "dist");
mkdirSync(dist, { recursive: true });
const put = (name) => {
  copyFileSync(join(from, name), join(dist, name));
  return { file: relative(root, join(dist, name)), sha256: createHash("sha256").update(readFileSync(join(dist, name))).digest("hex") };
};
const program = put("yuki-remote.cjs");
const relay = put("yuki-remote-relay.cjs");
writeFileSync(join(dist, "yuki-remote.meta.json"), JSON.stringify({ inputs: { "scripts/remote.mjs": createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex") }, file: program.file, sha256: program.sha256, relay }, null, 2) + "\\n");
console.log(program.file + ": sha256 " + program.sha256);
`,
  );
  return {
    root,
    /** Room is made on this computer: the build goes from now on. */
    roomMade: () => {
      rmSync(join(root, "no-room"));
    },
    close: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * A "host" whose `cat` waits before it takes anything, as a machine on a slow or a busy disk
 * would have it: a file being put there is under way, its temporary file on disk and still empty,
 * for that long. Every other tool is this machine's.
 */
function hostWhoseCatWaits(ms: number): { path: string; close(): void } {
  const fixture = mkdtempSync(join(tmpdir(), "yuki-slow-cat-"));
  const tools = join(fixture, "tools");
  mkdirSync(tools);
  writeFileSync(
    join(tools, "cat"),
    `#!/bin/sh\nsleep ${ms / 1000}\nexec /bin/cat "$@"\n`,
    { mode: 0o755 },
  );
  return {
    path: `${tools}:${process.env.PATH}`,
    close: () => {
      rmSync(fixture, { recursive: true, force: true });
    },
  };
}

describe("the program on an SSH host, built from this checkout", {
  timeout: 120_000,
}, () => {
  it("is built again at the next connection after a build did not go, as that failure's step says", async () => {
    const one = checkoutWhoseBuildFailsFirst();
    const lab = await yard({ bundle: bundleOf(one.root) }, usual);
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      const first = await lab.standing(host.id, "connected");
      const text =
        "Yuki's remote program is not built on this computer and could not be built.";
      const next =
        "Look at what is kept of the attempt in Settings › Logs, then connect again.";
      const log = (await lab.details(host.id)).log;
      // The connection stands without the program, and the page says why and what to do.
      expect(first.program, log).toEqual({
        status: "failed",
        failure: { kind: "other", text, next },
      });
      expect(log).toContain("the build ended with");
      // The cause is gone and the host connects again: the build is tried once more, and the
      // program is put there and runs.
      one.roomMade();
      await lab.disconnect(host.id);
      await lab.connect(host.id);
      const again = await lab.standing(host.id, "connected");
      const log2 = (await lab.details(host.id)).log;
      expect(again.program, log2).toEqual({ status: "running", failure: null });
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
      one.close();
    }
  });
});

describe("the program put on a machine over a connection", () => {
  it("keeps simultaneous transfers to the same name independent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-twin-upload-"));
    const target = join(dir, "file");
    const body = Buffer.from("identical content");
    const started = join(dir, "started");
    const release = join(dir, "release");
    const waiting = [
      "cat() {",
      `  : > ${shellQuote(started)}`,
      `  while [ ! -e ${shellQuote(release)} ]; do sleep 0.03; done`,
      '  command cat "$@"',
      "}",
    ].join("\n");
    const link = (scriptPrefix: string): LinkAccess => ({
      command: async () => ({
        code: 0,
        stdout: "@@yuki@@\nabsent\n",
        stderr: "",
      }),
      stream: async (script) =>
        spawnSshStream("sh", ["-c", `${scriptPrefix}\n${script}`]),
      transferMs: 10_000,
      deploying: () => undefined,
      note: () => undefined,
    });
    const first = putBytes(link(waiting), shellQuote(target), body);
    try {
      await until(
        () => existsSync(started),
        "the first writer to own its temporary file",
      );
      expect(existsSync(target)).toBe(false);
      await expect(putBytes(link(""), shellQuote(target), body)).resolves.toBe(
        target,
      );
      writeFileSync(release, "");
      await expect(first).resolves.toBe(target);
      expect(readFileSync(target)).toEqual(body);
      expect(readdirSync(dir).toSorted()).toEqual([
        "file",
        "release",
        "started",
      ]);
    } finally {
      writeFileSync(release, "");
      await first;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not acknowledge an upload if publication failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-failed-move-"));
    const target = join(dir, "file");
    try {
      const link: LinkAccess = {
        command: async () => ({
          code: 0,
          stdout: "@@yuki@@\nabsent\n",
          stderr: "",
        }),
        stream: async (script) =>
          spawnSshStream("sh", ["-c", `mv() { return 1; }\n${script}`]),
        deploying: () => undefined,
        note: () => undefined,
      };
      const result = await putBytes(
        link,
        shellQuote(target),
        Buffer.from("file"),
      );
      expect(result).toBeUndefined();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits no longer than a transfer's time for a machine that stops taking the file: the program is not put there, and said so", async () => {
    // An ssh whose machine stopped taking the file (a disk or a channel stuck): its stream never
    // ends until it is stopped.
    const standing = spawnSshStream(process.execPath, [
      "-e",
      "setInterval(() => undefined, 1000)",
    ]);
    const notes: string[] = [];
    const link: LinkAccess = {
      command: () => Promise.reject(new Error("Unexpected remote cleanup")),
      stream: () => Promise.resolve(standing),
      deploying: () => undefined,
      note: (line) => {
        notes.push(line);
      },
      // The fifteen minutes a transfer has, short for the test.
      transferMs: 50,
    };
    try {
      const dist = join(import.meta.dirname, "..", "..", "remote", "dist");
      const deployer = new Deployer({
        bundle: async () => ({
          program: join(dist, "yuki-remote.cjs"),
          relay: join(dist, "yuki-remote-relay.cjs"),
          sha256: built().sha256,
          relaySha256: sha256Of(join(dist, "yuki-remote-relay.cjs")),
        }),
        // Never asked: the machine has a Node of its own.
        node: { dir: join(tmpdir(), "yuki-node-never-asked") },
      });
      const machine = Deployer.machine([
        "arch=x86_64",
        "libc=glibc",
        "node=/usr/bin/node",
        "nodeversion=v24.1.0",
        "have=sha256sum",
        "daemon=none",
        "socket=no",
      ]);
      const deployed = await Promise.race([
        deployer.bringUp("host-1", link, machine),
        sleep(2000).then(() => "still uploading" as const),
      ]);
      const text =
        "Yuki's remote program could not be put on the machine, or what arrived was not what was sent.";
      const next =
        "Check that there is room in the home directory on the machine and that it can be written to, then connect again.";
      expect(deployed, notes.join("\n")).toEqual({
        program: null,
        failure: { kind: "other", text, next },
        update: false,
      });
      // Said in the Details as a transfer that did not go, not as one that arrived wrong. The
      // relay is sent first, named as the build names it (by the program's hash).
      const said = notes.join("\n");
      expect(said).toContain(
        `sending ${built().sha256}.relay.cjs did not go (-1)`,
      );
      expect(said).not.toContain("wrong");
      expect(standing.ended()).toBe(true);
    } finally {
      if (!standing.ended()) {
        standing.kill();
      }
    }
  });
});

describe("the remote program on an SSH host", { timeout: 120_000 }, () => {
  it("is put on the machine by a connection, stage by stage, and joined", async () => {
    const lab = await yard({}, usual);
    try {
      const { host } = await lab.lab();
      const { sha256 } = built();
      const seen = stages(lab, host.id);
      await lab.connect(host.id);
      const order = await seen;
      // Each stage in its turn, told on the connection, before it is connected.
      const at = (key: string): number => order.indexOf(key);
      expect(at("connecting:connecting")).toBeGreaterThanOrEqual(0);
      expect(at("deploying:probing")).toBeGreaterThan(
        at("connecting:connecting"),
      );
      expect(at("deploying:uploading")).toBeGreaterThan(
        at("deploying:probing"),
      );
      expect(at("deploying:starting")).toBeGreaterThan(
        at("deploying:uploading"),
      );
      expect(order.at(-1)).toBe("connected:-");
      const up = expectPresent(lab.connection(host.id));
      expect(up).toMatchObject({
        stage: null,
        failure: null,
        attempts: 0,
        remote: {
          version: sha256,
          nodeVersion: expect.stringMatching(/^v\d+\.\d+/u),
          platform: "linux",
        },
        // How the program stands, for a page: running.
        program: { status: "running", failure: null },
      });
      // On the machine: the two files under the root, named by the build, and the daemon's own
      // files, each the user's alone.
      const root = join(lab.home, ".yuki-remote");
      expect(readdirSync(join(root, "versions")).sort()).toEqual([
        `${sha256}.cjs`,
        `${sha256}.relay.cjs`,
      ]);
      expect(sha256Of(join(root, "versions", `${sha256}.cjs`))).toBe(sha256);
      expect(mode(join(root, "run"))).toBe(0o700);
      expect(mode(join(root, "run", "agent-1.sock"))).toBe(0o600);
      const pid = Number(
        readFileSync(join(root, "run", "agent-1.pid"), "utf8").split(" ")[0],
      );
      expect(pid).toBeGreaterThan(0);
      // Over the master, and in no connection of its own: the files through a command's input,
      // each checked there by its hash; the daemon started detached, with a clean environment
      // and nothing of the SSH session.
      expect(lab.ssh.alone()).toHaveLength(0);
      // The remote command as ssh was given it: `sh -c` and the script in one word, its quotes doubled.
      const scripts = lab.ssh
        .over()
        .map((one) =>
          expectPresent(one.at(-1)).replaceAll(String.raw`'\''`, "'"),
        );
      const sent = scripts.filter((one) => one.includes('cat > "$stage/file"'));
      expect(sent).toHaveLength(2);
      for (const one of sent) {
        expect(one).toContain("sha256sum");
      }
      const start = expectPresent(
        scripts.find((one) => one.includes("'daemon'")),
      );
      expect(start).toContain("trap '' HUP");
      expect(start).toContain("setsid");
      expect(start).toContain("env -i");
      expect(start).toContain('HOME="$HOME"');
      expect(start).toContain("</dev/null >>");
      expect(start).not.toContain("SSH_CLIENT");
      expect(start).not.toContain("SSH_ASKPASS");
      // Said in the Details, in order.
      const log = (await lab.details(host.id)).log;
      const said = (line: string): number => log.indexOf(line);
      expect(said("the machine: ")).toBeGreaterThan(0);
      expect(said("put ")).toBeGreaterThan(said("the machine: "));
      expect(said("the remote program is started there")).toBeGreaterThan(
        said("put "),
      );
      expect(said("the remote program is up")).toBeGreaterThan(
        said("the remote program is started there"),
      );
      expect(said("connected in")).toBeGreaterThan(
        said("the remote program is up"),
      );
      // Asked of itself: the build, and what it keeps.
      const hello = await lab.world.host.ssh
        .requireProgram(host.machineId)
        .request("hello", {});
      expect(hello).toMatchObject({
        sha256,
        protocol: 1,
        platform: "linux",
        home: lab.home,
      });
      expect(hello.runtimes).toContain("scripted");
      expect(hello.runtimes).not.toContain("pi");
    } finally {
      await lab.close();
    }
  });

  it("is put on the machine at the first connection though its login shell prints a line at every command", async () => {
    const lab = await yard({}, usual);
    try {
      const { host } = await lab.lab();
      // As a cluster's login node does: a line from `.bashrc` before every command's own output.
      lab.ssh.plan({ banner: "Welcome to the lab, lab.\n" });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const up = expectPresent(lab.connection(host.id));
      expect(up, (await lab.details(host.id)).log).toMatchObject({
        stage: null,
        failure: null,
        program: { status: "running", failure: null },
      });
      const log = (await lab.details(host.id)).log;
      expect(log).toContain(`put ${built().sha256}.cjs there`);
      expect(log).not.toContain("did not go");
      const hello = await lab.world.host.ssh
        .requireProgram(host.machineId)
        .request("hello", {});
      expect(hello.sha256).toBe(built().sha256);
    } finally {
      await lab.close();
    }
  });

  it("takes a daemon that nothing answers on for one left behind, and starts the program anew", async () => {
    const lab = await yard({}, usual);
    let outsider: ReturnType<typeof spawn> | undefined;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      // The daemon dies without taking its files away, and the number it had is another
      // process's now: as a machine that was restarted leaves them. The file says so before
      // the connection, which comes back by its ladder, asks anything of the machine.
      const run = join(lab.home, ".yuki-remote", "run");
      const pidFile = join(run, "agent-1.pid");
      const stranger = spawn("sleep", ["300"], { stdio: "ignore" });
      outsider = stranger;
      const daemon = Number(
        expectPresent(readFileSync(pidFile, "utf8").split(" ")[0]),
      );
      process.kill(daemon, "SIGKILL");
      writeFileSync(pidFile, `${stranger.pid} 1 ${built().sha256}\n`);
      const named = (): number =>
        Number(expectPresent(readFileSync(pidFile, "utf8").split(" ")[0]));
      // Where before, the connection ended as a fault of the host's own, to stay so.
      await until(
        () => existsSync(pidFile) && named() !== stranger.pid,
        "the file to name the daemon started anew",
      );
      const up = await lab.standing(host.id, "connected");
      expect(up, (await lab.details(host.id)).log).toMatchObject({
        stage: null,
        failure: null,
        program: { status: "running", failure: null },
      });
      const log = (await lab.details(host.id)).log;
      expect(log).toContain(
        "nothing answers on its socket: it was left behind, and is taken away",
      );
      expect(named()).not.toBe(daemon);
      await lab.disconnect(host.id);
    } finally {
      outsider?.kill("SIGKILL");
      await lab.close();
    }
  });

  it("keeps same-name MCP servers and skill roots on the selected machine", async () => {
    const lab = await yard({}, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const machineId = host.machineId;
      const input = {
        name: "manual",
        transport: "stdio",
        command: "local-manual",
        agents: ["runtime:codex"],
      };
      await world.call("mcp", "add", input);
      const request = { target: "mcp", machineId };
      expect(await world.call("agents", "library", request)).toMatchObject({
        sections: { list: [] },
      });
      expect(
        await world.call("agents", "library", {
          ...request,
          action: "add",
          input: { ...input, command: "remote-manual" },
        }),
      ).toMatchObject({ sections: { list: [{ command: "remote-manual" }] } });
      expect(
        await world.call("agents", "library", { machineId, target: "skills" }),
      ).toMatchObject({ sections: { roots: { machineId } } });
      await lab.disconnect(host.id);
      await expect(world.call("agents", "library", request)).rejects.toThrow();
    } finally {
      await lab.close();
    }
  });

  it("answers its places there, by the same code as this machine's", async () => {
    const lab = await yard({}, usual);
    try {
      const { world } = lab;
      // A `gh` of the test's own, signed out, put on the machine before it is reached: the
      // machine is this computer's, so a `gh` of this computer's would answer for it — and would
      // keep a device id of its own in the home the test made (`.local/state/gh`), which a
      // listing of that home then reads as an entry of it.
      const bin = join(lab.dir, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "gh"),
        `#!/bin/sh
case "$1 $2" in
  "--version ") printf 'gh version 2.0.0 (2020-01-01)\\n' ;;
  "auth status") printf 'You are not logged into any GitHub hosts.\\n' >&2; exit 1 ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
      lab.ssh.plan({ path: `${bin}:${process.env.PATH}` });
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const machineId = host.machineId;
      // Everything goes through the program: nothing more is asked of ssh.
      const asked = lab.ssh.over().length;
      const capabilities = await world.call<PlaceCapabilities>(
        "places",
        "capabilities",
        {
          machineId,
        },
      );
      expect(capabilities).toEqual({
        flavor: "posix",
        home: lab.home,
        git: true,
        gh: "signed_out",
        mkdir: true,
        cloneParent: { path: lab.home, display: "~" },
      });
      expect(
        await world.call<PlaceResolved>("places", "resolve", {
          machineId,
          path: "~/my docs/../srv/",
        }),
      ).toEqual({
        path: join(lab.home, "srv"),
        display: "~/srv",
        exists: true,
        directory: true,
      });
      await expect(
        world.call("places", "resolve", {
          machineId,
          path: "relative/nothing",
        }),
      ).rejects.toMatchObject({ problem: { code: "not_absolute" } });
      const listed = await world.call<PlaceListing>("places", "list", {
        machineId,
        path: "~",
        files: true,
      });
      // As this machine's own listing gives them (`Places.list` there): by kind and name.
      expect(
        listed.entries
          .map((one) => [
            one.name,
            one.git,
            one.kind ?? "directory",
            one.hidden,
          ])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ).toEqual(
        [
          [".config", false, "directory", true],
          // The program's own root, hidden, as it is on any machine it is put on.
          [".yuki-remote", false, "directory", true],
          ["my docs", false, "directory", false],
          ["notes.txt", false, "file", false],
          ["repo", true, "directory", false],
          ["srv", false, "directory", false],
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      );
      expect(listed.crumbs.map((one) => one.name)).toEqual(["~"]);
      // A folder is made there, and is there.
      expect(
        await world.call("places", "mkdir", {
          machineId,
          parent: "~",
          name: "made",
        }),
      ).toEqual({ path: join(lab.home, "made"), display: "~/made" });
      expect(existsSync(join(lab.home, "made"))).toBe(true);
      await expect(
        world.call("places", "mkdir", { machineId, parent: "~", name: "made" }),
      ).rejects.toMatchObject({ problem: { code: "exists" } });
      await expect(
        world.call("places", "mkdir", {
          machineId,
          parent: "~/nowhere",
          name: "x",
        }),
      ).rejects.toMatchObject({ problem: { code: "not_found" } });
      // Searching is the machine's own walk.
      const found = await world.call<PlaceSearchResult>("places", "search", {
        machineId,
        query: "srv",
      });
      expect(found.matches.map((one) => one.path)).toContain(
        join(lab.home, "srv"),
      );
      // Listing repositories is gh's there, as here: with none signed in, said as this machine says it.
      expect(
        await world.call<ReposResult>("places", "repos", {
          machineId,
          query: "",
        }),
      ).toEqual({ available: false, reason: "gh_signed_out" });
      // A clone runs there, its progress published here, and ends as this machine's does.
      const origin = join(lab.dir, "origin.git");
      repository(join(lab.dir, "seed"));
      execFileSync("git", [
        "clone",
        "--quiet",
        "--bare",
        join(lab.dir, "seed"),
        origin,
      ]);
      const started = await world.call<{ clone: CloneView }>(
        "places",
        "clone",
        {
          machineId,
          url: `file://${origin}`,
          parent: "~",
        },
      );
      expect(started.clone).toMatchObject({
        machineId,
        status: "running",
        target: { path: join(lab.home, "origin"), display: "~/origin" },
      });
      const clones = () =>
        section<CloneView[]>(world.client, "places", "clones") ?? [];
      await until(
        () =>
          clones().some(
            (one) => one.id === started.clone.id && one.status !== "running",
          ),
        "the clone to end",
      );
      const ended = expectPresent(
        clones().find((one) => one.id === started.clone.id),
      );
      expect(ended.status).toBe("done");
      expect(ended.failure).toBeNull();
      expect(
        readFileSync(join(lab.home, "origin", "README.md"), "utf8"),
      ).toContain("Repo");
      // What cannot be cloned is the machine's answer, as a refusal here.
      await expect(
        world.call("places", "clone", {
          machineId,
          url: `file://${origin}`,
          parent: "~",
        }),
      ).rejects.toMatchObject({ problem: { code: "exists" } });
      expect(lab.ssh.over()).toHaveLength(asked);
      expect(lab.ssh.alone()).toHaveLength(0);
    } finally {
      await lab.close();
    }
  });

  it("finds the repositories of a folder there, adds a project by the root of its work tree, and makes a new project", async () => {
    const lab = await yard({}, (home) => {
      usual(home);
      // Git on the machine needs an identity to commit with.
      writeFileSync(
        join(home, ".gitconfig"),
        "[user]\n\tname = Lab\n\temail = lab@example.invalid\n",
      );
    });
    try {
      const { world, addProject } = lab;
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const machineId = host.machineId;
      const scan = await world.call<NestedScan>("projects", "scanNested", {
        machineId,
        path: "~",
      });
      expect(scan).toMatchObject({ itself: false, truncated: false });
      expect(scan.repositories.map((one) => one.path)).toEqual([
        join(lab.home, "repo"),
      ]);
      // The directory given is inside the work tree: the project is the root of it, as here.
      const added = await addProject(
        machineId,
        "~/repo/packages/ui",
        "The repo",
      );
      expect(added.project).toMatchObject({
        machineId,
        path: join(lab.home, "repo"),
        name: "The repo",
      });
      expect(added.existed).toBe(false);
      // A new project: a folder made there, a repository with one commit in it.
      const fresh = await world.call<ProjectResults["createFresh"]>(
        "projects",
        "createFresh",
        {
          machineId,
          parent: "~",
          name: "fresh",
        },
      );
      expect(fresh.project).toMatchObject({
        machineId,
        path: join(lab.home, "fresh"),
      });
      expect(fresh.existed).toBe(false);
      expect(
        execFileSync(
          "git",
          ["-C", join(lab.home, "fresh"), "log", "--format=%s", "-1"],
          { encoding: "utf8" },
        ).trim(),
      ).toBe("Initial commit");
      // Asking again is asking for that project.
      expect(
        (
          await world.call<ProjectResults["createFresh"]>(
            "projects",
            "createFresh",
            { machineId, parent: "~", name: "fresh" },
          )
        ).existed,
      ).toBe(true);
      // A name a folder cannot have, and a parent that is not there.
      await expect(
        world.call("projects", "createFresh", {
          machineId,
          parent: "~",
          name: "a/b",
        }),
      ).rejects.toMatchObject({ problem: { code: "name_invalid" } });
      await expect(
        world.call("projects", "createFresh", {
          machineId,
          parent: "~/nowhere",
          name: "x",
        }),
      ).rejects.toMatchObject({ problem: { code: "not_found" } });
      // A folder that is not there cannot be looked through.
      await expect(
        world.call("projects", "scanNested", { machineId, path: "~/nowhere" }),
      ).rejects.toMatchObject({ problem: { code: "not_found" } });
    } finally {
      await lab.close();
    }
  });

  it("takes a new project's folder away again there when its git cannot finish the job", async () => {
    const lab = await yard({}, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const machineId = host.machineId;
      // No identity on the machine to commit under: the folder is made, the repository begun, and
      // the commit is what fails. What this call made goes again, by the machine's own shell.
      writeFileSync(
        join(lab.home, ".gitconfig"),
        "[user]\n\tname = \n\temail = \n",
      );
      await expect(
        world.call("projects", "createFresh", {
          machineId,
          parent: "~",
          name: "half-made",
        }),
      ).rejects.toMatchObject({ problem: { code: "git_identity_missing" } });
      expect(existsSync(join(lab.home, "half-made"))).toBe(false);
    } finally {
      await lab.close();
    }
  });

  it("compares a remote project and opens committed changes through the workspace wire", async () => {
    const lab = await yard({}, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const repo = join(lab.home, "repo");
      const git = (...args: string[]) =>
        execFileSync("git", [
          "-C",
          repo,
          "-c",
          "user.name=Tests",
          "-c",
          "user.email=tests@example.org",
          ...args,
        ]);
      git("remote", "add", "origin", repo);
      git("fetch", "-q", "origin");
      git("switch", "-qc", "topic");
      writeFileSync(join(repo, "README.md"), "committed\n");
      git("commit", "-qam", "change");
      writeFileSync(join(repo, "README.md"), "disk\n");
      const { project } = await lab.addProject(host.machineId, "~/repo");
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { machineId: host.machineId, name: "Far", runtime: "scripted" },
      );
      const chat = await world.conversation(project.id, [agent.id]);
      const target = {
        conversationId: chat.id,
        directoryId: project.primaryDirectoryId,
      };
      const selected = await world.call<WorkspaceStatusView>(
        "taskWorkspace",
        "setComparison",
        { ...target, branch: "origin/main" },
      );
      expect(selected.comparison?.custom).toBe(true);
      const data =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP8z8DAwMAAAAYIAQHLR3Z1AAAAAElFTkSuQmCC";
      writeFileSync(join(repo, "picker.png"), Buffer.from(data, "base64"));
      const picture = await world.call<WorkspaceFileView>(
        "taskWorkspace",
        "file",
        { ...target, path: "picker.png", image: true },
      );
      expect(picture.image).toEqual({
        mime: "image/png",
        width: 2,
        height: 1,
        data,
      });
      expect(picture.edit).toBeUndefined();
      expect(
        await world.call("taskWorkspace", "search", {
          ...target,
          mode: "text",
          query: "disk",
        }),
      ).toEqual({
        matches: [{ path: "README.md", line: 1, column: 0, text: "disk" }],
        truncated: false,
      });
      const status = await world.call<WorkspaceStatusView>(
        "taskWorkspace",
        "status",
        { ...target, refreshRemote: true },
      );
      expect(status.comparison).toMatchObject({
        state: "ahead",
        freshness: "fetched",
      });
      const diff = await world.call<WorkspaceDiffView>(
        "taskWorkspace",
        "diff",
        {
          ...target,
          path: "README.md",
          committed: status.comparison?.committed?.snapshot,
        },
      );
      expect(diff.hunks[0]?.lines.map((line) => line.text)).toEqual([
        "# Repo",
        "committed",
      ]);
    } finally {
      await lab.close();
    }
  }, 30_000);

  it("runs git there and makes a task's worktree, as the host does here", async () => {
    const lab = await yard({}, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const ssh = world.host.ssh;
      expect(
        await ssh.git(
          host.machineId,
          ["status", "--porcelain"],
          join(lab.home, "repo"),
        ),
      ).toMatchObject({
        code: 0,
        stdout: "",
        missing: false,
        timedOut: false,
      });
      expect(
        await ssh.git(
          host.machineId,
          ["rev-parse", "--verify", "nope"],
          join(lab.home, "repo"),
        ),
      ).toMatchObject({ code: 128 });
      await expect(
        ssh.git(host.machineId, ["status"], "relative"),
      ).rejects.toMatchObject({ problem: { code: "remote_refused" } });
      const made = await ssh.worktree(host.machineId, "worktree.create", {
        projectPath: join(lab.home, "repo"),
        projectId: "p1",
        number: 3,
      });
      const path = join(lab.home, ".yuki-remote", "worktrees", "task-3");
      const head = execFileSync(
        "git",
        ["-C", join(lab.home, "repo"), "rev-parse", "HEAD"],
        {
          encoding: "utf8",
        },
      ).trim();
      expect(made).toEqual({
        path,
        cwd: path,
        branch: "yuki/task-3",
        created: true,
        baseSync: {
          status: "no_upstream",
          baseRef: "main",
          localBranch: "main",
          startCommit: head,
          note: "Local branch main has no upstream tracking branch; started from local commit.",
        },
      });
      expect(existsSync(join(path, "README.md"))).toBe(true);
      expect(
        await ssh.worktree(host.machineId, "worktree.create", {
          projectPath: join(lab.home, "repo"),
          projectId: "p1",
          number: 3,
        }),
      ).toMatchObject({ created: false });
      expect(
        await ssh.worktree(host.machineId, "worktree.remove", {
          projectPath: join(lab.home, "repo"),
          path,
        }),
      ).toEqual({ result: "removed" });
      expect(existsSync(path)).toBe(false);
    } finally {
      await lab.close();
    }
  });

  it("keeps a session through the connection's death, and reads it on from where the host left off", async () => {
    const lab = await yard({}, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      const ssh = world.host.ssh;
      const records: Seen[] = [];
      const closed: string[] = [];
      ssh.watch(host.machineId, (method, params) => {
        if (method === "session.record") {
          records.push(params as unknown as Seen);
        }
        if (method === "session.closed") {
          closed.push(String(params.sessionId));
        }
      });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const first = ssh.requireProgram(host.machineId);
      const opened = await first.startSession(
        {
          hostId: "task-1",
          runtimeId: "scripted",
          installation: {
            kind: "available",
            via: "executable",
            command: process.execPath,
            version: "0.0.0-test",
          },
          options: {
            cwd: lab.home,
            env: { YUKI_SCRIPT_TICK_MS: "40", YUKI_SCRIPT_COUNT: "60" },
          },
        },
        30_000,
      );
      const sessionId = opened.sessionId;
      // What the CLI was started with: nothing of the SSH session, and nothing of the probe's.
      await until(
        () =>
          records.some((one) => one.record.body?.native?.path0 !== undefined),
        "the CLI's ready",
      );
      const ready = expectPresent(
        expectPresent(
          expectPresent(
            records.find((one) => one.record.body?.native?.path0 !== undefined),
          ).record.body,
        ).native,
      );
      expect(ready.sshClient).toBeNull();
      expect(ready.probe).toEqual([]);
      expect(
        await first.request("session.control", {
          sessionId,
          op: "prompt",
          args: { input: "over the connection" },
        }),
      ).toMatchObject({ kind: "accepted" });
      await until(
        () =>
          eventsOf(records, sessionId).filter(
            (one) => one.kind === "text_delta",
          ).length >= 5,
        "the first pieces",
      );
      // The connection goes, as a lost one does: the session is the daemon's, and goes on.
      const missed = expectPresent(records.at(-1)).seq;
      lab.ssh.drop();
      await lab.standing(host.id, "reconnecting");
      await lab.standing(host.id, "connected");
      const second = ssh.requireProgram(host.machineId);
      expect(second).not.toBe(first);
      expect(second.sessions.get(sessionId)).toMatchObject({
        hostId: "task-1",
        dead: false,
      });
      await until(
        () =>
          eventsOf(records, sessionId).some((one) => one.kind === "turn_ended"),
        "the turn to end",
      );
      // What came while the connection was down was replayed first, then the rest, with no gap.
      const after = records
        .filter((one) => one.sessionId === sessionId && one.seq > missed)
        .map((one) => one.seq);
      expect(after[0]).toBe(missed + 1);
      expect(after).toEqual(after.map((_seq, at) => missed + 1 + at));
      expect(
        eventsOf(records, sessionId).filter((one) => one.kind === "text_delta"),
      ).toHaveLength(60);
      expect(closed).toEqual([]);
      const status = await second.request("daemon.status", {});
      expect(status.sessions).toEqual([
        expect.objectContaining({ sessionId, live: true }),
      ]);
      expect(status.clients).toHaveLength(1);
      // The same session is asked of again, and ends by the host's word: the daemon is then
      // stopped by the disconnect, with nothing left running on the machine.
      await second.request("session.control", { sessionId, op: "dispose" });
      await until(() => closed.includes(sessionId), "the closed notice");
      await lab.disconnect(host.id);
      const pidFile = join(lab.home, ".yuki-remote", "run", "agent-1.pid");
      await until(() => !existsSync(pidFile), "the daemon to stop");
      expect((await lab.details(host.id)).log).toContain(
        "the remote program stopped: no session was alive in it",
      );
      expect(ssh.program(host.machineId)).toBeNull();
    } finally {
      await lab.close();
    }
  });

  it("keeps the daemon while a session is alive in it after a disconnect, and joins it again at the next connection", async () => {
    const lab = await yard({}, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      const ssh = world.host.ssh;
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const first = ssh.requireProgram(host.machineId);
      const { sessionId } = await first.startSession(
        {
          hostId: "task-2",
          runtimeId: "scripted",
          installation: {
            kind: "available",
            via: "executable",
            command: process.execPath,
            version: "0.0.0-test",
          },
          options: { cwd: lab.home, env: {} },
        },
        30_000,
      );
      await first.request("session.control", {
        sessionId,
        op: "prompt",
        args: { input: "a turn that outlasts it" },
      });
      // Asked to stop with a session alive, the daemon keeps running: the work goes on.
      await lab.disconnect(host.id);
      expect((await lab.details(host.id)).log).toContain(
        "the remote program keeps running there",
      );
      const pidFile = join(lab.home, ".yuki-remote", "run", "agent-1.pid");
      expect(existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, "utf8").split(" ")[0]);
      expect(() => process.kill(pid, 0)).not.toThrow();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      expect((await lab.details(host.id)).log).toContain(
        "the remote program is running there already",
      );
      const again = ssh.requireProgram(host.machineId);
      const status = await again.request("daemon.status", {});
      expect(status.sessions).toEqual([
        expect.objectContaining({ sessionId, live: true }),
      ]);
      // The session is read on from where the host left off, to the end of its turn.
      const records: Seen[] = [];
      ssh.watch(host.machineId, (method, params) => {
        if (method === "session.record") {
          records.push(params as unknown as Seen);
        }
      });
      await again.attach(sessionId);
      await until(
        () =>
          eventsOf(records, sessionId).some((one) => one.kind === "turn_ended"),
        "the turn to end",
      );
      await again.request("session.control", { sessionId, op: "dispose" });
      await lab.disconnect(host.id);
      await until(() => !existsSync(pidFile), "the daemon to stop");
    } finally {
      await lab.close();
    }
  });

  it("connects a machine that cannot run the program without it, and says why in a sentence", async () => {
    const lab = await yard();
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      // A musl Linux with no Node: said by the probe, as a host that cannot be asked again would.
      lab.ssh.plan({
        says: saysOf(lab.home, [
          "arch=x86_64",
          "libc=musl",
          "node=none",
          "have=tar",
          "room=100000000",
          "daemon=none",
          "socket=no",
        ]),
      });
      await lab.connect(host.id);
      const up = await lab.standing(host.id, "connected");
      expect(up.remote).toBeNull();
      const text =
        "The machine runs Linux on musl (as Alpine does), for which Yuki brings no Node.js, so its remote program cannot run there.";
      const next =
        "Install Node.js 24 or later on the machine (its own package will do), then connect again; its folders can be walked meanwhile.";
      expect(reads(text)).toBe(true);
      expect(reads(next)).toBe(true);
      // How the program stands, for a page: failed, with the sentence and the step.
      expect(up.program).toEqual({
        status: "failed",
        failure: { kind: "other", text, next },
      });
      expect((await lab.details(host.id)).log).toContain(text);
      expect(world.host.ssh.program(host.machineId)).toBeNull();
      // Its folders can still be walked (with `sh -c`, as in the second phase), and nothing else
      // is asked of it: what it lacks is the refusal, with the step in the detail.
      const refused = await world
        .call("projects", "scanNested", {
          machineId: host.machineId,
          path: "~",
        })
        .then(
          () => "",
          (error: {
            message: string;
            problem: { code: string; params?: Record<string, string> };
          }) =>
            `${error.problem.code}: ${error.message} / ${error.problem.params?.detail ?? ""}`,
        );
      expect(refused).toBe(`unsupported: ${text} / ${next}`);
      expect(() => world.host.ssh.requireProgram(host.machineId)).toThrow(text);
      // Every word of the refusal is a page's.
      expect(reads(text)).toBe(true);
      expect(reads(next)).toBe(true);
    } finally {
      await lab.close();
    }
  });

  it("brings Node to a machine that has none, checked by its checksum, sent once", async () => {
    const m = machineWithoutNode();
    const archive = m.archive();
    const fetch = m.fetch({ path: archive.path });
    // The data directory of this "host's", as a host's is: there, and with no `node/` under it,
    // which nothing makes for the host (a first real connection found none).
    const data = join(m.fixture, "data");
    mkdirSync(data, { mode: 0o700 });
    const lab = await yard(
      { node: m.node(data, fetch.program, archive.sha256) },
      usual,
    );
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      lab.ssh.plan({ path: m.tools, shell: m.shell("login-sh-none", "") });
      await lab.connect(host.id);
      const up = await lab.standing(host.id, "connected");
      const log = (await lab.details(host.id)).log;
      expect(up.failure).toBeNull();
      expect(up.program, log).toEqual({ status: "running", failure: null });
      expect(up.remote?.nodeVersion).toMatch(/^v\d+\.\d+/u);
      expect(log).toContain(
        "no Node.js 24 or later on the machine: bringing nodejs.org's tar.gz build for linux-x64",
      );
      expect(log).toContain("is unpacked there");
      // Made by the host, for the archive alone.
      expect(mode(join(data, "node"))).toBe(0o700);
      expect(readdirSync(join(data, "node"))).toEqual(["node-fixture.tar.gz"]);
      // Fetched once, from the release, checked by its checksum and kept; sent once, and unpacked
      // under the program's root by its checksum's name.
      expect(readFileSync(fetch.asked, "utf8")).toBe(
        `https://nodejs.invalid/dist/v24.22.3/node-fixture.tar.gz\n`,
      );
      const sum = archive.sha256;
      expect(sha256Of(join(data, "node", "node-fixture.tar.gz"))).toBe(sum);
      const runtimes = join(lab.home, ".yuki-remote", "runtimes");
      expect(existsSync(join(runtimes, `${sum}.tar.gz`))).toBe(true);
      expect(existsSync(join(runtimes, `node-${sum}`, "bin", "node"))).toBe(
        true,
      );
      // The daemon was started with the Node brought, not with one of the machine's.
      const start = expectPresent(
        lab.ssh
          .over()
          .map((one) => expectPresent(one.at(-1)))
          .find((one) => one.includes("'daemon'")),
      );
      expect(start).toContain(`node-${sum}/bin/node`);
      // A second connection sends nothing again: the archive is there under its name. The Node
      // unpacked from it is broken meanwhile, as an unpacking cut short would leave it: it is
      // made again from the archive, and not sent for again.
      const before = lab.ssh.over().length;
      await lab.disconnect(host.id);
      await until(
        () => !existsSync(join(lab.home, ".yuki-remote", "run", "agent-1.pid")),
        "the daemon to stop",
      );
      const brought = join(runtimes, `node-${sum}`, "bin", "node");
      writeFileSync(brought, "#!/bin/sh\nexit 1\n");
      const other = join(runtimes, `node-${sum}.part`);
      mkdirSync(other);
      writeFileSync(join(other, "owned"), "another transfer");
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      expect(
        readFileSync(fetch.asked, "utf8").split("\n").filter(Boolean),
      ).toHaveLength(1);
      const log2 = (await lab.details(host.id)).log;
      expect(log2).toContain(`${sum}.tar.gz is there already`);
      // (Said of both connections: the first unpacking and this one.)
      expect(log2.split("is unpacked there")).toHaveLength(3);
      expect(readFileSync(brought, "utf8")).toContain(process.execPath);
      expect(readFileSync(join(other, "owned"), "utf8")).toBe(
        "another transfer",
      );
      expect(
        lab.ssh
          .over()
          .slice(before)
          .filter((one) =>
            expectPresent(one.at(-1)).includes('cat > "$stage/file"'),
          ),
      ).toHaveLength(0);
      expect(
        world.host.ssh.requireProgram(host.machineId).remote.nodeVersion,
      ).toMatch(/^v\d+\.\d+/u);
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
      m.close();
    }
  });

  it("finds the Node of the login shell's PATH when the command's has none, and runs the program on it", async () => {
    const m = machineWithoutNode();
    // As a version manager leaves it: under the home, and on the PATH of an interactive login
    // shell only (where the manager adds itself). That shell says a line as it starts, as one
    // whose files print a banner does: the probe passes over it.
    const lab = await yard({}, (home) => {
      usual(home);
      m.nodeAt(join(home, ".nvm", "bin"));
    });
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      lab.ssh.plan({
        path: m.tools,
        shell: m.shell(
          "login-sh-nvm",
          'printf "%s\\n" "Welcome to the machine"\nPATH="$HOME/.nvm/bin:$PATH"\nexport PATH\n',
        ),
      });
      await lab.connect(host.id);
      const up = await lab.standing(host.id, "connected");
      expect(up.failure).toBeNull();
      expect(up.program).toEqual({ status: "running", failure: null });
      const node = join(lab.home, ".nvm", "bin", "node");
      const log = (await lab.details(host.id)).log;
      expect(log).toContain(
        `Node ${process.version} is on the login shell's PATH (${node})`,
      );
      // Nothing is brought for a machine that has a Node that will do.
      expect(log).not.toContain("bringing nodejs.org's");
      expect(readdirSync(join(lab.home, ".yuki-remote", "runtimes"))).toEqual(
        [],
      );
      // The daemon is started with that Node, by where the login shell has it.
      const start = expectPresent(
        lab.ssh
          .over()
          .map((one) => expectPresent(one.at(-1)))
          .find((one) => one.includes("'daemon'")),
      );
      expect(start).toContain(`'${node}'`);
      const hello = await world.host.ssh
        .requireProgram(host.machineId)
        .request("hello", {});
      expect(hello.node).toBe(process.version);
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
      m.close();
    }
  });

  it("connects without the program when Node cannot be fetched, and keeps what the fetch said out of the sentence", async () => {
    const m = machineWithoutNode();
    const sum = sha256Of(m.archive().path);
    const fetch = m.fetch({
      words: "curl: (23) Failure writing output to destination.",
    });
    const data = join(m.fixture, "data");
    mkdirSync(data, { mode: 0o700 });
    const lab = await yard({ node: m.node(data, fetch.program, sum) }, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      lab.ssh.plan({ path: m.tools, shell: m.shell("login-sh-none", "") });
      await lab.connect(host.id);
      const up = await lab.standing(host.id, "connected");
      expect(up.remote, (await lab.details(host.id)).log).toBeNull();
      const text =
        "Node.js could not be fetched from nodejs.org to be brought to the host.";
      const next =
        "Check this computer's network connection and its proxy settings, or install Node.js on the host, then connect again.";
      expect(up.program).toEqual({
        status: "failed",
        failure: { kind: "other", text, next },
      });
      expect(reads(text)).toBe(true);
      expect(reads(next)).toBe(true);
      // A sentence names no program, status or path: what the fetch said is the Details' alone.
      expect(`${text} ${next}`).not.toMatch(/curl|\(|\/tmp/u);
      const log = (await lab.details(host.id)).log;
      expect(log).toContain(
        `the remote program could not be put there: ${text} (${fetch.program} ended with status 23: curl: (23) Failure writing output to destination.)`,
      );
      // The directory was made for the archive, and nothing half-fetched was left in it.
      expect(readdirSync(join(data, "node"))).toEqual([]);
      // Asked of what needs the program, the refusal is the sentence, with the step in the detail:
      // both as a page shows a failure.
      const error = await world
        .call("projects", "scanNested", {
          machineId: host.machineId,
          path: "~",
        })
        .then(
          () => {
            throw new Error("scanNested was answered");
          },
          (refused: unknown) => refused as Refused,
        );
      expect(error.problem.code).toBe("unsupported");
      expect(error.message).toBe(text);
      expect(error.problem.params?.detail).toBe(next);
      expect(reads(error.message)).toBe(true);
      expect(
        reads(expectPresent(expectPresent(error.problem.params).detail)),
      ).toBe(true);
      expect(() => world.host.ssh.requireProgram(host.machineId)).toThrow(text);
      // Its folders can still be walked, by a command of their own over the connection, as in the
      // second phase: nothing is asked of a program there.
      const before = lab.ssh.over().length;
      const listed = await world.call<PlaceListing>("places", "list", {
        machineId: host.machineId,
        path: "~",
      });
      expect(listed.entries.map((one) => one.name)).toContain("repo");
      expect(lab.ssh.over().length).toBeGreaterThan(before);
      expect(lab.ssh.alone()).toHaveLength(0);
      // What a script cannot answer is refused as it was, with the sentence and the step: the
      // same refusal of one place op as of the scan above, the machine being asked the one way.
      for (const [action, args] of [
        ["search", { query: "repo" }],
        ["mkdir", { parent: "~", name: "made" }],
        ["repos", { query: "" }],
      ] as const) {
        const error = await world
          .call("places", action, { machineId: host.machineId, ...args })
          .then(
            () => {
              throw new Error(`${action} was answered`);
            },
            (refused: unknown) => refused as Refused,
          );
        expect(error.problem.code).toBe("unsupported");
        expect(error.message).toBe(text);
        expect(error.problem.params?.detail).toBe(next);
        expect(error.problem.params?.machineId).toBe(host.machineId);
      }
      // What a machine that cannot run the program can do is said of the walk alone, as before.
      expect(
        await world.call<PlaceCapabilities>("places", "capabilities", {
          machineId: host.machineId,
        }),
      ).toMatchObject({ mkdir: false, gh: "missing" });
    } finally {
      await lab.close();
      m.close();
    }
  });

  it("keeps a program of another build for the session it has, and takes its place at the next connection", async () => {
    const builds = await anotherBuild();
    const lab = await yard({ bundle: builds.bundle }, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      const ssh = world.host.ssh;
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      expect(lab.connection(host.id)).toMatchObject({
        remote: { version: builds.first.sha256 },
        program: { status: "running", failure: null },
      });
      // A session with a turn that outlasts the connection.
      const first = ssh.requireProgram(host.machineId);
      const { sessionId } = await first.startSession(
        {
          hostId: "task-3",
          runtimeId: "scripted",
          installation: {
            kind: "available",
            via: "executable",
            command: process.execPath,
            version: "0.0.0-test",
          },
          options: {
            cwd: lab.home,
            env: { YUKI_SCRIPT_TICK_MS: "40", YUKI_SCRIPT_COUNT: "3000" },
          },
        },
        30_000,
      );
      await first.request("session.control", {
        sessionId,
        op: "prompt",
        args: { input: "a turn that outlasts the connection" },
      });
      // The connection goes and is made again with another build to put there: the one running
      // has work under way, so it is kept, and the page is told that an update waits.
      lab.ssh.drop();
      await lab.standing(host.id, "reconnecting");
      const kept = await lab.standing(host.id, "connected");
      expect(kept).toMatchObject({
        remote: { version: builds.first.sha256 },
        program: { status: "update-pending", failure: null },
      });
      const log = (await lab.details(host.id)).log;
      expect(log).toContain(
        "the remote program there is another build with work under way: it is kept until that ends, and this build takes its place at the next connection",
      );
      // The new build is put beside it, for the next time; the old one still answers.
      const versions = join(lab.home, ".yuki-remote", "versions");
      expect(readdirSync(versions).sort()).toEqual(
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
      await lab.disconnect(host.id);
      await until(
        () => !existsSync(join(lab.home, ".yuki-remote", "run", "agent-1.pid")),
        "the daemon to stop",
      );
      await lab.connect(host.id);
      const replaced = await lab.standing(host.id, "connected");
      expect(replaced).toMatchObject({
        remote: { version: builds.another.sha256 },
        program: { status: "running", failure: null },
      });
      expect(readdirSync(versions).sort()).toEqual([
        `${builds.another.sha256}.cjs`,
        `${builds.another.sha256}.relay.cjs`,
      ]);
      expect((await lab.details(host.id)).log).toContain(
        `took ${builds.first.sha256}.cjs away, a build no longer run`,
      );
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
      builds.close();
    }
  });

  it("ends by itself after the host is stopped with a session only open in it: the session is let go in time, and then the program, with nothing left to keep", async () => {
    const lab = await yard({ idleMs: 1000, unattendedMs: 1500 }, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      const ssh = world.host.ssh;
      const records: Seen[] = [];
      ssh.watch(host.machineId, (method, params) => {
        if (method === "session.record") {
          records.push(params as unknown as Seen);
        }
      });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const first = ssh.requireProgram(host.machineId);
      await first.startSession(
        {
          hostId: "task-5",
          runtimeId: "scripted",
          installation: {
            kind: "available",
            via: "executable",
            command: process.execPath,
            version: "0.0.0-test",
          },
          options: { cwd: lab.home },
        },
        30_000,
      );
      // What the CLI said of itself when it came up, as the host read it.
      await until(
        () =>
          records.some((one) => one.record.body?.native?.path0 !== undefined),
        "the CLI's ready, read by the host",
      );
      const cli = expectPresent(
        expectPresent(
          expectPresent(
            records.find((one) => one.record.body?.native?.path0 !== undefined),
          ).record.body,
        ).native,
      ).pid as number;
      const run = join(lab.home, ".yuki-remote", "run");
      const pidFile = join(run, "agent-1.pid");
      expect(existsSync(pidFile)).toBe(true);
      expect(() => process.kill(cli, 0)).not.toThrow();
      // The host stops, as Ctrl-C or a closed terminal stops it: the session is not ended there
      // (the work in a session goes on), and nothing of the host is connected to the program.
      await world.halt();
      // In time the session is let go, its CLI with it, where before it waited for good; and
      // with no session alive, all of it read, and no host, the program is idle from then, and out.
      await until(
        () => {
          try {
            process.kill(cli, 0);
            return false;
          } catch {
            return true;
          }
        },
        "the CLI of the session only open to be let go",
        15_000,
      );
      await until(
        () => !existsSync(pidFile),
        "the remote program to end by itself",
        15_000,
      );
      const log = readFileSync(
        join(lab.home, ".yuki-remote", "logs", "daemon.log"),
        "utf8",
      );
      expect(log).toContain("let go: open with nothing under way");
      expect(log).toContain('"why":"idle"');
      expect(existsSync(join(run, "agent-1.sock"))).toBe(false);
    } finally {
      await lab.close();
    }
  });

  it("replaces a program of another build though sessions are open in it, when no turn is under way: they are let go, as idle ones are", async () => {
    const builds = await anotherBuild();
    const lab = await yard({ bundle: builds.bundle }, usual);
    try {
      const { world } = lab;
      const { host } = await lab.lab();
      const ssh = world.host.ssh;
      const records: Seen[] = [];
      ssh.watch(host.machineId, (method, params) => {
        if (method === "session.record") {
          records.push(params as unknown as Seen);
        }
      });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      // Two sessions with nothing under way in either: one asked for a turn that is over, and
      // one never asked.
      const first = ssh.requireProgram(host.machineId);
      const installation = () => ({
        kind: "available" as const,
        via: "executable" as const,
        command: process.execPath,
        version: "0.0.0-test",
      });
      const asked = await first.startSession(
        {
          hostId: "task-5",
          runtimeId: "scripted",
          installation: installation(),
          options: {
            cwd: lab.home,
            env: { YUKI_SCRIPT_TICK_MS: "20", YUKI_SCRIPT_COUNT: "2" },
          },
        },
        30_000,
      );
      await first.request("session.control", {
        sessionId: asked.sessionId,
        op: "prompt",
        args: { input: "a short turn" },
      });
      await first.startSession(
        {
          hostId: "task-6",
          runtimeId: "scripted",
          installation: installation(),
          options: { cwd: lab.home },
        },
        30_000,
      );
      await until(
        () =>
          eventsOf(records, asked.sessionId).some(
            (one) => one.kind === "turn_ended",
          ),
        "the turn to end",
      );
      // The connection goes and is made again with another build to put there. Nothing is under
      // way, so the one running is not kept for its sessions: they are let go, as the host lets
      // idle ones go, and the new build takes its place now, where before the page said an
      // update waited for as long as they stayed open.
      lab.ssh.drop();
      await lab.standing(host.id, "reconnecting");
      const replaced = await lab.standing(host.id, "connected");
      expect(replaced).toMatchObject({
        remote: { version: builds.another.sha256 },
        program: { status: "running", failure: null },
      });
      const log = (await lab.details(host.id)).log;
      expect(log).toContain(
        `stopping the remote program there (${builds.first.sha256.slice(0, 12)}) to put this build in its place, and letting go 2 sessions that are only open in it`,
      );
      expect(log).not.toContain("with work under way");
      // The daemon there is the new build, with no session: the old one's went with it.
      const now = ssh.requireProgram(host.machineId);
      expect(await now.request("hello", {})).toMatchObject({
        sha256: builds.another.sha256,
      });
      expect(await now.request("daemon.status", {})).toMatchObject({
        sessions: [],
      });
      expect(
        readdirSync(join(lab.home, ".yuki-remote", "versions")).sort(),
      ).toEqual([
        `${builds.another.sha256}.cjs`,
        `${builds.another.sha256}.relay.cjs`,
      ]);
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
      builds.close();
    }
  });

  it("replaces a program of another build that has no session, at the first connection after the host's restart", async () => {
    const builds = await anotherBuild();
    const lab = await yard({ bundle: builds.bundle }, usual);
    let next: Awaited<ReturnType<typeof lab.again>> | undefined;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      // The host stops as a crash would leave it: the daemon there stays, with no session.
      await lab.world.halt();
      next = await lab.again();
      await next.call("sshHosts", "connect", { hostId: host.id });
      const stood = async () => {
        await until(
          () =>
            expectPresent(next)
              .sshHosts()
              .find((one) => one.id === host.id)?.connection?.status ===
            "connected",
          "the connection to be connected again",
        );
        return expectPresent(
          expectPresent(
            expectPresent(next)
              .sshHosts()
              .find((one) => one.id === host.id),
          ).connection,
        );
      };
      const up = await stood();
      expect(up).toMatchObject({
        remote: { version: builds.another.sha256 },
        program: { status: "running", failure: null },
      });
      const { log } = await next.call<SshHostResults["details"]>(
        "sshHosts",
        "details",
        {
          hostId: host.id,
        },
      );
      expect(log.indexOf("stopping the remote program there")).toBeGreaterThan(
        0,
      );
      expect(log).toContain("the remote program is up");
      expect(
        readdirSync(join(lab.home, ".yuki-remote", "versions")).sort(),
      ).toEqual([
        `${builds.another.sha256}.cjs`,
        `${builds.another.sha256}.relay.cjs`,
      ]);
      await next.call("sshHosts", "disconnect", { hostId: host.id });
      await until(
        () => !existsSync(join(lab.home, ".yuki-remote", "run", "agent-1.pid")),
        "the daemon to stop",
      );
    } finally {
      // The host of the restart's; the first stopped already, its directory the yard's to take.
      await (next ?? lab.world).stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
      builds.close();
    }
  });

  it("leaves nothing under a file's name when its transfer is cut short, and sends it whole at the next connection", async () => {
    const lab = await yard({}, usual);
    try {
      const { host } = await lab.lab();
      const { sha256 } = built();
      const versions = join(lab.home, ".yuki-remote", "versions");
      // The transfers of the first connection are cut after their first kilobyte: what arrives
      // is not what was sent, and nothing of it is kept under the name it was going to have.
      lab.ssh.plan({ truncate: 1024 });
      await lab.connect(host.id);
      const up = await lab.standing(host.id, "connected");
      const text =
        "Yuki's remote program could not be put on the machine, or what arrived was not what was sent.";
      const next =
        "Check that there is room in the home directory on the machine and that it can be written to, then connect again.";
      const log = (await lab.details(host.id)).log;
      expect(up.program, log).toEqual({
        status: "failed",
        failure: { kind: "other", text, next },
      });
      expect(reads(text)).toBe(true);
      expect(reads(next)).toBe(true);
      expect(readdirSync(versions)).toEqual([]);
      // Said in the Details: what arrived there, not what was sent.
      expect(log).toContain(
        `sending ${sha256}.relay.cjs did not go (1): wrong `,
      );
      expect(log).not.toContain(`put ${sha256}`);
      // The next connection sends it whole, and the program runs.
      lab.ssh.plan({});
      await lab.disconnect(host.id);
      await lab.connect(host.id);
      const again = await lab.standing(host.id, "connected");
      const log2 = (await lab.details(host.id)).log;
      expect(again.program, log2).toEqual({ status: "running", failure: null });
      expect(log2).toContain(
        `put ${sha256}.relay.cjs there (${statSync(join(import.meta.dirname, "..", "..", "remote", "dist", "yuki-remote-relay.cjs")).size} bytes, by its hash)`,
      );
      expect(sha256Of(join(versions, `${sha256}.cjs`))).toBe(sha256);
      expect(readdirSync(versions).sort()).toEqual([
        `${sha256}.cjs`,
        `${sha256}.relay.cjs`,
      ]);
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
    }
  });

  it("sends a file again that is there under its name and is not what it is named by, as the machine itself says", async () => {
    const lab = await yard({}, usual);
    try {
      const { host } = await lab.lab();
      const { sha256 } = built();
      const versions = join(lab.home, ".yuki-remote", "versions");
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      await lab.disconnect(host.id);
      await until(
        () => !existsSync(join(lab.home, ".yuki-remote", "run", "agent-1.pid")),
        "the daemon to stop",
      );
      // Under the program's name: the first kilobyte of it, as a naming before checking would
      // have left it; and what a transfer cut short leaves beside it.
      const program = join(versions, `${sha256}.cjs`);
      const whole = readFileSync(program);
      const half = whole.subarray(0, 1024);
      writeFileSync(program, half);
      const halfSum = sha256Of(program);
      writeFileSync(join(versions, "left.part"), "half of something\n");
      writeFileSync(join(versions, "notes"), "keep me");
      // Only the corrupted content-addressed file is ours to replace.
      const before = lab.ssh.over().length;
      await lab.connect(host.id);
      const up = await lab.standing(host.id, "connected");
      const log = (await lab.details(host.id)).log;
      expect(up.program, log).toEqual({ status: "running", failure: null });
      expect(log).toContain(
        `${sha256}.cjs is there but not what it is named by (the machine says ${halfSum}): it is sent again`,
      );
      expect(sha256Of(program)).toBe(sha256);
      expect(readFileSync(program).equals(whole)).toBe(true);
      expect(readFileSync(join(versions, "left.part"), "utf8")).toBe(
        "half of something\n",
      );
      expect(readFileSync(join(versions, "notes"), "utf8")).toBe("keep me");
      expect(
        lab.ssh
          .over()
          .slice(before)
          .filter((one) =>
            expectPresent(one.at(-1)).includes('cat > "$stage/file"'),
          ),
      ).toHaveLength(1);
      expect(log).toContain(`${sha256}.relay.cjs is there already`);
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
    }
  });

  it("is put there though another Yuki asks the machine what it has meanwhile: an asking takes nothing away from a file under way", async () => {
    const slow = hostWhoseCatWaits(1500);
    const lab = await yard({}, usual);
    let asking: ReturnType<typeof spawn> | undefined;
    try {
      const { host } = await lab.lab();
      const { sha256 } = built();
      const versions = join(lab.home, ".yuki-remote", "versions");
      lab.ssh.plan({ path: slow.path });
      await lab.connect(host.id);
      // The relay is under way on the machine: its temporary file is there, and nothing in it yet.
      await until(
        () =>
          existsSync(versions) &&
          readdirSync(versions).some(
            (name) =>
              name.startsWith(".yuki-transfer-") &&
              existsSync(join(versions, name, "file")),
          ),
        "the relay to be under way on the machine",
        30_000,
      );
      // Another computer's Yuki asks the machine what it has, as this one does (browsing a folder,
      // testing the connection): the very script this host asked with, run beside the transfer.
      const probe = lab.ssh.over()[0]?.at(-1);
      if (probe === undefined) {
        throw new Error("the host asked nothing over the master yet");
      }
      const other = spawn("sh", ["-c", probe], {
        cwd: lab.home,
        env: { HOME: lab.home, PATH: slow.path, LANG: "C" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      asking = other;
      const asked = new Promise<number | null>((resolve) => {
        other.on("close", (code) => {
          resolve(code);
        });
      });
      await until(
        () => lab.connection(host.id)?.status === "connected",
        `the connection to be connected (it reads ${lab.connection(host.id)?.status})`,
        30_000,
      );
      const up = expectPresent(lab.connection(host.id));
      const log = (await lab.details(host.id)).log;
      // The asking ended as any does; the file under way was left to arrive whole.
      expect(await asked).toBe(0);
      expect(up.program, log).toEqual({ status: "running", failure: null });
      expect(log).not.toContain("did not go");
      expect(sha256Of(join(versions, `${sha256}.cjs`))).toBe(sha256);
      await lab.disconnect(host.id);
    } finally {
      asking?.kill("SIGKILL");
      await lab.close();
      slow.close();
    }
  });

  it("writes the time of each line of the Details as this computer's clock shows it", async () => {
    // A fixed moment, 10:32:03 on UTC: what the Details say of it is the time here.
    const moment = Date.parse("2026-11-29T10:32:03.000Z");
    const lab = await yard({ now: () => moment }, usual);
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { log } = await lab.details(host.id);
      const at = new Date(moment);
      const here = [at.getHours(), at.getMinutes(), at.getSeconds()]
        .map((one) => String(one).padStart(2, "0"))
        .join(":");
      expect(log).not.toBe("");
      for (const line of log.split("\n")) {
        expect(line.startsWith(`${here} `)).toBe(true);
      }
      // Not UTC's, where this computer's clock is not on UTC.
      if (here !== "10:32:03") {
        expect(log.includes("10:32:03 ")).toBe(false);
      }
    } finally {
      await lab.close();
    }
  });
});
