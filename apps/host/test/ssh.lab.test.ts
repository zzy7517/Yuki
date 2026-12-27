/*
 * The kept connection against the real OpenSSH client and a real sshd: the lab, as
 * `YUKI_SSH_LAB` names it. Everything the fake `ssh` of `sshyard.ts` stands for is checked
 * here as the real programs make of it: that the master comes up with the arguments the host
 * gives, and answers `-O check`; that ssh asks the host's helper for a password and for a key's
 * passphrase, and goes on with the word; that a word declined stops ssh; that a host's key seen
 * the first time is written to the host's own `known_hosts` and nowhere else; that a key that
 * changed is refused, naming the file, and that `ssh-keygen -R` as the Details say mends it;
 * and that a connection the server ends is made again.
 *
 * Skipped unless `YUKI_SSH_LAB` names the lab's directory, which holds `ssh/config` (hosts
 * reached as the lab's sshd allows each: by a key, by a password, by an encrypted key, and by a
 * key it does not take) and `lab.json`:
 *
 *   { "aliases": { "key": "...", "password": "...", "passphrase": "...", "denied": "..." },
 *     "password": "the account's password", "passphrase": "the encrypted key's",
 *     "container": "the lab's container, for the server ending a connection" }
 *
 * `container` left out, that last is not tried. The lab's machine has no Node, so every connection
 * brings nodejs.org's to it: the archive is looked for under the lab's `node/` first (checked by its
 * checksum, as one fetched would be), and fetched from nodejs.org when it is not there.
 * Nothing of the user's own is read: the lab's
 * config is copied into a scratch directory with its `UserKnownHostsFile` turned to a file of
 * the test's own, and every ssh is given that copy (`-F`). Run it with no agent of the user's
 * in reach: `env -u SSH_AUTH_SOCK YUKI_SSH_LAB=<dir> pnpm exec vitest run apps/host/test/ssh.lab.test.ts`.
 */
import { expectPresent } from "../../../test/expect-present";
import type {
  PlaceListing,
  SshConnection,
  SshCredentialPrompt,
  SshHostResults,
  SshHostView,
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
import { beforeAll, describe, expect, it } from "vitest";
import { DECLINED } from "../src/ssh/failure";
import { KnownHosts } from "../src/ssh/knownhosts";
import { controlSocket } from "../src/ssh/run";
import { reads } from "./sentence";
import { CLAUDE, registryOf, until, World } from "./world";

/** The lab, as its directory says of it. */
interface Lab {
  aliases: {
    key: string;
    password: string;
    passphrase: string;
    denied: string;
  };
  password: string;
  passphrase: string;
  container?: string | undefined;
}

const LAB = process.env.YUKI_SSH_LAB;
const lab: Lab | undefined =
  LAB === undefined
    ? undefined
    : (JSON.parse(readFileSync(join(LAB, "lab.json"), "utf8")) as Lab);

/** How long the connections wait: the real ladder is minutes, and a test of the real programs needs only to see the first rungs. */
const TIMINGS = {
  ladder: [500, 1000, 2000, 2000, 3000, 3000, 3000, 5000, 5000],
  stableMs: 60_000,
  askMs: 60_000,
  pollMs: 100,
  readyMs: 30_000,
};

/** How long a connection has to come up against the real programs: a key seen the first time, a word answered by the test. */
const UP_MS = 30_000;

/** The lab's config, turned to look for the host's key in `theirs` instead of the user's own file. */
function configLookingAt(theirs: string): string {
  return readFileSync(
    join(expectPresent(LAB), "ssh", "config"),
    "utf8",
  ).replace(/^(\s*UserKnownHostsFile\s).*/mu, `$1${theirs}`);
}

/** The key the lab's sshd has, as a line of `known_hosts` begins: asked of ssh itself. */
function targetOf(config: string, alias: string): string {
  const said = execFileSync("ssh", ["-F", config, "-G", "--", alias], {
    encoding: "utf8",
  });
  const hostname = /^hostname (.*)$/mu.exec(said)?.[1]?.trim() ?? "";
  const port = Number(/^port (\d+)$/mu.exec(said)?.[1] ?? "22");
  return KnownHosts.target(hostname, port);
}

/** A public key of a host that is not the lab's, for a file that holds "the old key". */
function otherKey(): string {
  const dir = mkdtempSync(join(tmpdir(), "yuki-lab-key-"));
  try {
    const file = join(dir, "a-key-that-is-not-the-hosts");
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      "yuki-lab",
      "-f",
      file,
    ]);
    return readFileSync(`${file}.pub`, "utf8").trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The word ssh is waiting for, as the page holds it, once there is one. */
async function asked(
  prompt: () => SshCredentialPrompt | null | undefined,
): Promise<SshCredentialPrompt> {
  let found: SshCredentialPrompt | null | undefined;
  await until(
    () => {
      found = prompt();
      return found !== null && found !== undefined;
    },
    "a word to be asked of the user",
    UP_MS,
  );
  return expectPresent(found);
}

/** Whether a master is up on `socket`, as the host asks it: `ssh -O check`. */
function masterUp(config: string, socket: string, alias: string): boolean {
  try {
    execFileSync(
      "ssh",
      ["-F", config, "-S", socket, "-O", "check", "--", alias],
      { stdio: "pipe" },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * A host on a scratch directory, reaching the lab the way its config says and nothing else:
 * `ours` is what the host's own `known_hosts` holds before it starts, `theirs` what the user's
 * does (a file of the test's own, which the config is turned to look in).
 */
async function station(kept: { ours?: string; theirs?: string } = {}): Promise<{
  world: World;
  config: string;
  /** The host's own `known_hosts`. */
  own: string;
  /** Where the config has the user's key looked for: the test's own file, standing in for the user's. */
  theirs: string;
  /** The host an alias of the lab's config names, imported as a page imports it. */
  imported(name: keyof Lab["aliases"]): Promise<SshHostView>;
  /** The socket the host keeps the connection of a record on. */
  socket(host: SshHostView): string | null;
  /** The host as the page holds it now. */
  seen(host: SshHostView): SshHostView;
  connect(hostId: string): Promise<{ host: SshHostView }>;
  disconnect(hostId: string): Promise<{ host: SshHostView }>;
  submit(promptId: string, value: string | null): Promise<void>;
  details(hostId: string): Promise<{ host: SshHostView; log: string }>;
  list(machineId: string): Promise<PlaceListing>;
  prompt(): SshCredentialPrompt | null | undefined;
  standing(
    hostId: string,
    status: SshConnection["status"],
  ): Promise<SshConnection>;
  /** The host stopped, and the directory gone; once. */
  halt(): Promise<void>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "yuki-lab-"));
  const theirs = join(dir, "known_hosts-of-the-user");
  const config = join(dir, "config");
  writeFileSync(config, configLookingAt(theirs));
  writeFileSync(theirs, kept.theirs ?? "");
  const dataDir = join(dir, "data");
  mkdirSync(join(dataDir, "ssh"), { recursive: true, mode: 0o700 });
  const own = join(dataDir, "ssh", "known_hosts");
  writeFileSync(own, kept.ours ?? "", { mode: 0o600 });
  const world = await World.start({
    dataDir,
    runtimes: registryOf(CLAUDE),
    taskRuns: false,
    ssh: {
      args: ["-F", config],
      configDir: dir,
      runMs: UP_MS,
      timings: TIMINGS,
      // Where the Node brought to the lab's machine is kept: the lab's own directory, with the
      // official archive in it, so that no connection of these fetches 58 MB to put a program on a
      // machine these tests only talk ssh to.
      remote: {
        node: { dir: join(expectPresent(LAB), "node") },
        // A daemon left by a host that stops (as these do at their end) ends a minute after, not
        // a quarter of an hour later.
        daemonArgs: ["--idle-ms", "60000"],
      },
    },
  });
  await world.follow("sshHosts");
  const call = <T>(action: string, args: unknown): Promise<T> =>
    world.call<T>("sshHosts", action, args);
  let halted = false;
  return {
    world,
    config,
    own,
    theirs,
    imported: async (name) => {
      const imported = await call<SshHostResults["importConfig"]>(
        "importConfig",
        {
          aliases: [expectPresent(lab).aliases[name]],
        },
      );
      return expectPresent(imported.hosts[0]);
    },
    socket: (host) =>
      controlSocket(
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
      ),
    seen: (host) =>
      expectPresent(world.sshHosts().find((one) => one.id === host.id)),
    connect: (hostId) => call("connect", { hostId }),
    disconnect: (hostId) => call("disconnect", { hostId }),
    submit: (promptId, value) => call("submit", { promptId, value }),
    details: (hostId) => call("details", { hostId }),
    list: (machineId) =>
      world.call<PlaceListing>("places", "list", { machineId }),
    prompt: () =>
      world.client.state().targets["sshHosts"]?.sections["prompt"] as
        | SshCredentialPrompt
        | null
        | undefined,
    standing: async (hostId, status) => {
      let found: SshConnection | undefined;
      await until(
        () => {
          found = world.sshHosts().find((one) => one.id === hostId)?.connection;
          return found?.status === status;
        },
        `the connection to be ${status} (it reads ${found?.status})`,
        UP_MS,
      );
      return expectPresent(found);
    },
    halt: async () => {
      if (halted) {
        return;
      }
      halted = true;
      await world.halt();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe.skipIf(lab === undefined)(
  "the kept connection against a real sshd",
  // Against the real programs, with a program to put on the machine: the first connection of all
  // is the one that takes the time.
  { timeout: 120_000 },
  () => {
    /** The lab's key as `known_hosts` names the host, and a key that is not the lab's. */
    let target: string;
    let bogus: string;
    beforeAll(() => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-lab-ask-"));
      try {
        const config = join(dir, "config");
        writeFileSync(config, configLookingAt(join(dir, "none")));
        target = targetOf(config, expectPresent(lab).aliases.key);
        bogus = otherKey();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps a connection made by a key, taking the host's key the first time into the host's own file and nowhere else", async () => {
      const s = await station();
      try {
        const host = await s.imported("key");
        const firstConnection = await s.connect(host.id);
        expect(firstConnection.host.connection?.status).toBe("connecting");
        const up = await s.standing(host.id, "connected");
        expect(up).toMatchObject({ stage: null, failure: null, attempts: 0 });
        // The key, as ssh wrote it: one line, in the host's own file; nothing in the user's.
        const ours = readFileSync(s.own, "utf8");
        expect(ours.trim().split("\n")).toHaveLength(1);
        expect(ours.startsWith(`${target} ssh-ed25519 `)).toBe(true);
        expect(readFileSync(s.theirs, "utf8")).toBe("");
        // The master is up, on the socket of its own; what the host asks of the host goes over
        // it: where its home is, and what is there.
        const socket = expectPresent(s.socket(host));
        expect(masterUp(s.config, socket, host.host)).toBe(true);
        expect(s.seen(host).home).toMatch(/^\//u);
        expect((await s.list(host.machineId)).entries.length).toBeGreaterThan(
          0,
        );
        // Asked for again, it is left as it is; taken down, the master and its socket are gone,
        // and a command is one ssh of its own again, let in by the key ssh kept.
        const nextConnection = await s.connect(host.id);
        expect(nextConnection.host.connection?.status).toBe("connected");
        expect((await s.disconnect(host.id)).host.connection).toMatchObject({
          status: "disconnected",
          failure: null,
        });
        expect(existsSync(socket)).toBe(false);
        expect(masterUp(s.config, socket, host.host)).toBe(false);
        expect((await s.list(host.machineId)).entries.length).toBeGreaterThan(
          0,
        );
        const { log } = await s.details(host.id);
        expect(log).toContain("connected in");
        expect(log).toContain("taken down by the user");
      } finally {
        await s.halt();
      }
    });

    it("asks for a password through the host's helper and goes on with it; a wrong one, or none, ends the sign-in, asked once", async () => {
      const s = await station();
      try {
        const host = await s.imported("password");
        await s.connect(host.id);
        const word = await asked(s.prompt);
        expect(word).toMatchObject({ hostId: host.id, kind: "password" });
        expect(word.detail).toMatch(/^\S+@\S+$/u);
        expect(word.expiresAt).toBeGreaterThan(Date.now());
        await s.submit(word.id, expectPresent(lab).password);
        expect(s.prompt()).toBeNull();
        await s.standing(host.id, "connected");
        // The word is in nothing kept.
        const { log } = await s.details(host.id);
        expect(log).toContain(`ssh asked for a password (${word.detail})`);
        expect(log).toContain("answered");
        expect(log).not.toContain(expectPresent(lab).password);
        expect(s.world.logs.join("\n")).not.toContain(
          expectPresent(lab).password,
        );
        // The key was taken the first time here too, into the host's own file.
        expect(
          readFileSync(s.own, "utf8").startsWith(`${target} ssh-ed25519 `),
        ).toBe(true);
        expect(readFileSync(s.theirs, "utf8")).toBe("");

        // The test of a connection asks the same way, in one ssh of its own.
        await s.disconnect(host.id);
        const testing = s.world.call<SshHostResults["test"]>(
          "sshHosts",
          "test",
          {
            hostId: host.id,
          },
        );
        const again = await asked(s.prompt);
        expect(again.kind).toBe("password");
        await s.submit(again.id, expectPresent(lab).password);
        expect((await testing).host.lastTest).toMatchObject({ ok: true });

        // A wrong word: asked once (`NumberOfPasswordPrompts=1`), the sign-in refused, and
        // nothing tried again.
        await s.disconnect(host.id);
        await s.connect(host.id);
        const wrong = await asked(s.prompt);
        await s.submit(wrong.id, "not-the-word");
        const failed = await s.standing(host.id, "auth-failed");
        expect(failed).toMatchObject({
          attempts: 1,
          failure: { kind: "auth" },
        });
        expect(
          reads(
            `${expectPresent(failed.failure).text} ${expectPresent(failed.failure).next}`,
          ),
        ).toBe(true);
        expect(expectPresent(failed.failure).text).toContain(
          "did not accept the sign-in",
        );
        expect(s.prompt()).toBeNull();
        const failedSocket = expectPresent(s.socket(host));
        expect(masterUp(s.config, failedSocket, host.host)).toBe(false);

        // No word: declined, the same end in the host's words.
        await s.connect(host.id);
        const none = await asked(s.prompt);
        await s.submit(none.id, null);
        const declined = await s.standing(host.id, "auth-failed");
        expect(declined.failure).toEqual(DECLINED);
        expect(s.prompt()).toBeNull();
        const declinedSocket = expectPresent(s.socket(host));
        expect(existsSync(declinedSocket)).toBe(false);
      } finally {
        await s.halt();
      }
    });

    it("asks for the passphrase of an encrypted key, naming the key, and goes on with it", async () => {
      const s = await station();
      try {
        const host = await s.imported("passphrase");
        expect(host.identityFile).not.toBe("");
        await s.connect(host.id);
        const word = await asked(s.prompt);
        expect(word).toMatchObject({
          hostId: host.id,
          kind: "passphrase",
          detail: host.identityFile,
        });
        await s.submit(word.id, expectPresent(lab).passphrase);
        await s.standing(host.id, "connected");
        const { log } = await s.details(host.id);
        expect(log).toContain(
          `ssh asked for a passphrase (${host.identityFile})`,
        );
        expect(log).not.toContain(expectPresent(lab).passphrase);
        expect(s.world.logs.join("\n")).not.toContain(
          expectPresent(lab).passphrase,
        );
      } finally {
        await s.halt();
      }
    });

    it("ends a sign-in the server refuses at once, asking nothing", async () => {
      const s = await station();
      try {
        const host = await s.imported("denied");
        await s.connect(host.id);
        const failed = await s.standing(host.id, "auth-failed");
        expect(failed).toMatchObject({
          attempts: 1,
          failure: { kind: "auth" },
        });
        expect(s.prompt()).toBeNull();
        // The key was taken before the sign-in was refused, as ssh does.
        expect(
          readFileSync(s.own, "utf8").startsWith(`${target} ssh-ed25519 `),
        ).toBe(true);
      } finally {
        await s.halt();
      }
    });

    it("refuses a host's key that changed, saying whose file has the old one; and ssh-keygen -R as the Details say mends it", async () => {
      const quoted = /[\s'[\]]/u.test(target) ? `'${target}'` : target;
      // The old key in the host's own file.
      const mine = await station({ ours: `${target} ${bogus}\n` });
      try {
        const host = await mine.imported("key");
        await mine.connect(host.id);
        const failed = await mine.standing(host.id, "error");
        expect(failed).toMatchObject({
          stage: null,
          attempts: 1,
          failure: { kind: "host-key" },
        });
        expect(expectPresent(failed.failure).next).toBe(
          "If the host was rebuilt, forget its old key with ssh-keygen -R as Settings › Logs says, then connect again.",
        );
        expect(
          reads(
            `${expectPresent(failed.failure).text} ${expectPresent(failed.failure).next}`,
          ),
        ).toBe(true);
        const { log } = await mine.details(host.id);
        expect(log).toContain(`ssh-keygen -R ${quoted} -f ${mine.own}`);
        expect(log).not.toContain(`-f ${mine.theirs}`);
        // Run as a person would from the Details, it clears the way: the key is taken as the
        // first time again, into the host's own file.
        execFileSync("ssh-keygen", ["-R", target, "-f", mine.own], {
          stdio: "pipe",
        });
        expect(readFileSync(mine.own, "utf8")).not.toContain(
          expectPresent(bogus.split(" ")[1]),
        );
        await mine.connect(host.id);
        await mine.standing(host.id, "connected");
        expect(readFileSync(mine.own, "utf8")).toContain(
          `${target} ssh-ed25519 `,
        );
        expect(readFileSync(mine.theirs, "utf8")).toBe("");
      } finally {
        await mine.halt();
      }

      // The old key in the user's file: refused the same way, the remedy is the user's to run,
      // and nothing is written to the host's own file for it.
      const theirs = await station({ theirs: `${target} ${bogus}\n` });
      try {
        const host = await theirs.imported("key");
        await theirs.connect(host.id);
        const failed = await theirs.standing(host.id, "error");
        expect(failed).toMatchObject({
          attempts: 1,
          failure: { kind: "host-key" },
        });
        expect(expectPresent(failed.failure).next).toBe(
          "If the host was rebuilt, run ssh-keygen -R on the host to forget its old key, then connect again.",
        );
        const { log } = await theirs.details(host.id);
        expect(log).toContain(`ssh-keygen -R ${quoted} -f ${theirs.theirs}`);
        expect(readFileSync(theirs.theirs, "utf8")).toBe(
          `${target} ${bogus}\n`,
        );
        expect(readFileSync(theirs.own, "utf8")).toBe("");
      } finally {
        await theirs.halt();
      }
    });

    it.runIf(lab?.container !== undefined)(
      "makes the connection again when the server ends it, and the host's stopping takes the master with it",
      async () => {
        const s = await station();
        try {
          const host = await s.imported("key");
          const socket = expectPresent(s.socket(host));
          await s.connect(host.id);
          await s.standing(host.id, "connected");
          // The server ends the sessions of the lab's account: the master's among them.
          execFileSync(
            "docker",
            [
              "exec",
              expectPresent(expectPresent(lab).container),
              "pkill",
              "-u",
              host.username,
              "sshd",
            ],
            { stdio: "pipe" },
          );
          const again = await s.standing(host.id, "reconnecting");
          expect(again).toMatchObject({ stage: null, attempts: 0 });
          expect(expectPresent(again.failure).kind).toBe("other");
          expect(
            reads(
              `${expectPresent(again.failure).text} ${expectPresent(again.failure).next}`,
            ),
          ).toBe(true);
          await s.standing(host.id, "connected");
          expect(s.seen(host).connection).toMatchObject({
            attempts: 0,
            failure: null,
          });
          // Over the master made again.
          expect((await s.list(host.machineId)).entries.length).toBeGreaterThan(
            0,
          );
          expect(masterUp(s.config, socket, host.host)).toBe(true);
          // The host stops: the master and its socket go with it.
          await s.halt();
          expect(existsSync(socket)).toBe(false);
          expect(masterUp(s.config, socket, host.host)).toBe(false);
        } finally {
          await s.halt();
        }
      },
    );
  },
);
