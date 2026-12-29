/*
 * Keeping the connection to an SSH host (`ssh/connection.ts`, `ssh/askpass.ts`,
 * `ssh/knownhosts.ts`, `ssh/failure.ts`, after orca), with the fake `ssh` of `sshyard.ts`: the
 * connection comes up when asked and is told of on the host's `connection`; a word ssh needs is
 * asked of the user through the page; a sign-in refused, a word declined and a changed key end
 * the asking and are not tried again; the rest are tried again up a ladder and given up after
 * nine; a connection that goes is made again; and a command waits while one is being made and
 * goes over it. What the real `ssh` makes of the arguments, and the real askpass, is
 * `ssh.lab.test.ts`'s.
 */
import { expectPresent } from "../../../test/expect-present";
import type {
  PlaceListing,
  SshCredentialPrompt,
  SshHostResults,
} from "@yuki/client-contracts";
import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sortQuestion } from "../src/ssh/askpass";
import { LADDER, TIMINGS } from "../src/ssh/connection-policy";
import {
  changedKeyFailure,
  classify,
  DECLINED,
  failureOfDrop,
  forgetKeyCommand,
  UNREADABLE,
} from "../src/ssh/failure";
import { reads } from "./sentence";
import { escapeRegExp, FAILURES, FENCE, SHORT, usual, yard } from "./sshyard";
import { tsxChild } from "./tsx";
import { refused, until, type World } from "./world";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The host's own directory under the data directory, where the sockets and the helper are. */
const own = (world: World): string => join(world.dataDir, "ssh");

/** The socket a master, or a command over it, was given. */
const socketOf = (args: readonly string[]): string =>
  expectPresent(args.find((one) => one.startsWith("ControlPath="))).slice(
    "ControlPath=".length,
  );

/** The host of `child-host.ts` a test started, to be ended should the test not (a timeout leaves its promise pending). */
let childToEnd: ChildProcess | undefined;
afterEach(() => {
  childToEnd?.kill("SIGKILL");
  childToEnd = undefined;
});

/** Whether a process is there still. */
const living = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The whole of the short ladder, after which nothing more is tried. */
const LADDER_MS = SHORT.ladder.reduce((sum, one) => sum + one, 0);

/** Nine rungs of `ms` each: a ladder as long as the real one, whose waits a test can see in. */
const rungs = (ms: number): readonly number[] =>
  Array.from({ length: LADDER.length }, () => ms);

const AUTH_TEXT =
  "The host did not accept the sign-in: the user name may be wrong, or the key or the password may not be allowed there.";

/** The word ssh is waiting for, as the page holds it, once there is one. */
async function asked(
  prompt: () => SshCredentialPrompt | null | undefined,
): Promise<SshCredentialPrompt> {
  let found: SshCredentialPrompt | null | undefined;
  await until(() => {
    found = prompt();
    return found !== null && found !== undefined;
  }, "a word to be asked of the user");
  return expectPresent(found);
}

describe("sorting what ssh asks", () => {
  it("tells a key's passphrase, an account's password and a server's question apart, with what each is for", () => {
    expect(
      sortQuestion("Enter passphrase for key '/home/lab/.ssh/id_ed25519': "),
    ).toEqual({ kind: "passphrase", detail: "/home/lab/.ssh/id_ed25519" });
    expect(sortQuestion("lab@127.0.0.1's password: ")).toEqual({
      kind: "password",
      detail: "lab@127.0.0.1",
    });
    // The keyboard-interactive way: ssh prefixes the account.
    expect(sortQuestion("(lab@10.9.8.7) Password: ")).toEqual({
      kind: "password",
      detail: "lab@10.9.8.7",
    });
    expect(sortQuestion("(lab@10.9.8.7) Verification code: ")).toEqual({
      kind: "verification",
      detail: "Verification code:",
    });
    // Anything else a server asked, as it put it.
    expect(sortQuestion("Are you still there? ")).toEqual({
      kind: "verification",
      detail: "Are you still there?",
    });
    expect(sortQuestion("Enter PIN for key '/path/fido': ")).toEqual({
      kind: "verification",
      detail: "Enter PIN for key '/path/fido':",
    });
  });
});

describe("what is said of a failure", () => {
  /** OpenSSH's warning of a changed key, for the files that have the old one. */
  const changed = (files: readonly string[]): string =>
    [
      "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
      "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
      `Offending ED25519 key in ${files[0]}:1`,
      ...files
        .slice(1)
        .map((file, at) => `Offending RSA key in ${file}:${at + 2}`),
      "Host key for 127.0.0.1 has changed and you have requested strict checking.",
      "Host key verification failed.",
    ].join("\n");

  it("names a changed key, whose file has the old one, and the remedy, in sentences a page shows", () => {
    const ours = "/home/lab/.yuki/ssh/known_hosts";
    expect(classify(changed([ours]), ours)).toEqual(
      changedKeyFailure([ours], true),
    );
    expect(classify(changed([ours]), "/somewhere/else")).toEqual(
      changedKeyFailure([ours], false),
    );
    for (const files of [
      [ours],
      ["/home/lab/.ssh/known_hosts"],
      [ours, "/home/lab/.ssh/known_hosts"],
    ]) {
      const failure = classify(changed(files), ours);
      expect(failure.kind).toBe("host-key");
      expect(reads(failure.text)).toBe(true);
      expect(reads(failure.next)).toBe(true);
    }
    // What is said of each: only Yuki's file, only the user's, or both.
    expect(classify(changed([ours]), ours).next).toBe(
      "If the host was rebuilt, forget its old key with ssh-keygen -R as Settings › Logs says, then connect again.",
    );
    expect(classify(changed(["/home/lab/.ssh/known_hosts"]), ours).next).toBe(
      "If the host was rebuilt, run ssh-keygen -R on the host to forget its old key, then connect again.",
    );
    expect(
      classify(changed([ours, "/home/lab/.ssh/known_hosts"]), ours).next,
    ).toBe(
      "If the host was rebuilt, run ssh-keygen -R on the host and forget the key Yuki kept as Settings › Logs says, then connect again.",
    );
    // The same file said twice is one.
    expect(classify(changed([ours, ours]), ours)).toEqual(
      changedKeyFailure([ours], true),
    );
    // A key not known, refused by the user's own word: the step of the second phase's.
    const unknown = classify(FAILURES["host-key"], ours);
    expect(unknown.kind).toBe("host-key");
    expect(unknown.text).toBe(
      "The host's key is not in your known_hosts file, and your ssh configuration refuses one it does not know, so the connection was stopped before signing in.",
    );
    expect(unknown.next).toBe(
      "Run ssh to this host once in a terminal, check the key it shows, and try again.",
    );
    expect(reads(unknown.next)).toBe(true);
    // The command for the Details, not the sentence: the host as OpenSSH writes it, quoted
    // where it must be, and a code a page does not show.
    expect(forgetKeyCommand("[127.0.0.1]:2223", ours)).toBe(
      `ssh-keygen -R '[127.0.0.1]:2223' -f ${ours}`,
    );
    expect(forgetKeyCommand("lab.example", ours)).toBe(
      `ssh-keygen -R lab.example -f ${ours}`,
    );
    expect(reads(`${DECLINED.text} ${DECLINED.next}`)).toBe(true);
  });

  it("tells a connection that went from one that never was, and reads a keepalive's end as its time", () => {
    const gone = failureOfDrop(
      "Connection to 127.0.0.1 closed by remote host.\n",
    );
    expect(gone).toMatchObject({
      kind: "other",
      text: "The connection to the host was closed from the other side.",
    });
    expect(reads(`${gone.text} ${gone.next}`)).toBe(true);
    const quiet = failureOfDrop("Timeout, server 127.0.0.1 not responding.\n");
    expect(quiet.kind).toBe("timeout");
    expect(quiet.text).toBe(
      "The host stopped answering the connection that was made, so it was closed.",
    );
    expect(reads(`${quiet.text} ${quiet.next}`)).toBe(true);
    // The same words of a connection that was being made are the old ones.
    expect(classify(FAILURES.timeout).text).toBe(
      "The connection did not finish in time.",
    );
    expect(reads(`${UNREADABLE.text} ${UNREADABLE.next}`)).toBe(true);
  });

  it("is orca's ladder, and a minute is stable", () => {
    expect([...LADDER]).toEqual([
      1000, 2000, 5000, 5000, 10_000, 10_000, 10_000, 30_000, 30_000,
    ]);
    expect(TIMINGS.stableMs).toBe(60_000);
    expect(TIMINGS.askMs).toBe(120_000);
  });
});

describe("keeping the connection", { timeout: 60_000 }, () => {
  it("comes up when asked, returns at once, is told of on the host's connection, and commands go over it", async () => {
    const {
      world,
      home,
      lab,
      connect,
      disconnect,
      connection,
      standing,
      details,
      ssh,
      close,
    } = await yard({}, usual);
    try {
      const { host } = await lab({ name: "The lab" });
      // Before anything: disconnected since it was added, and nothing failed.
      expect(connection(host.id)).toEqual({
        status: "disconnected",
        stage: null,
        failure: null,
        remote: null,
        attempts: 0,
        at: host.createdAt,
      });
      const asking = await connect(host.id);
      expect(asking.host.connection).toMatchObject({
        status: "connecting",
        stage: "connecting",
        failure: null,
        attempts: 0,
      });
      expect(expectPresent(asking.host.connection).at).toBeGreaterThanOrEqual(
        host.createdAt,
      );
      const up = await standing(host.id, "connected");
      // Connected, with Yuki's remote program joined there: said of by its build and its Node.
      expect(up).toMatchObject({
        stage: null,
        failure: null,
        remote: {
          platform: "linux",
        },
        attempts: 0,
      });
      expect(up.remote?.version).toMatch(/^[0-9a-f]{64}$/u);
      expect(up.remote?.nodeVersion).toMatch(/^v\d+\.\d+/u);
      // The master: no command, the connection its own, on a socket of its own; asked whether
      // it was up; and everything asked of the host and put on it went over it.
      const master = expectPresent(ssh.masters()[0]);
      const said = master.join(" ");
      expect(master).toContain("-N");
      expect(said).toContain("-o ControlMaster=yes");
      expect(said).toContain("-o ControlPersist=no");
      expect(said).toContain(
        `-o UserKnownHostsFile=${own(world)}/known_hosts ~/.ssh/known_hosts ~/.ssh/known_hosts2`,
      );
      expect(said).toContain("-o StrictHostKeyChecking=accept-new");
      expect(said).not.toContain("BatchMode");
      expect(said.endsWith("-N -p 2222 -l lab -- lab")).toBe(true);
      const socket = socketOf(master);
      expect(socket).toMatch(
        new RegExp(`^${escapeRegExp(own(world))}/m-[0-9a-f]{16}$`),
      );
      expect(ssh.checks()[0]).toEqual([
        "-F",
        join(ssh.configDir, "config"),
        "-S",
        socket,
        "-O",
        "check",
        "--",
        "lab",
      ]);
      // The probe, the two files sent, the start, the asking whether it is up, the relay, the
      // sweep: all over the master, and nothing in a connection of its own.
      const before = ssh.over().length;
      expect(before).toBeGreaterThanOrEqual(7);
      for (const one of ssh.over()) {
        const said = one.join(" ");
        expect(said).toContain(`-o ControlPath=${socket}`);
        expect(said).toContain("-o ControlMaster=no");
        // Over the master, a command asks nothing.
        expect(said).toContain("-o BatchMode=yes");
      }
      expect(ssh.alone()).toHaveLength(0);
      expect(ssh.masterUp(socket)).toBe(true);
      // The master was told where to ask, and that on a socket of its own: all in the host's
      // own directory. (What each ssh was told is kept with its call, as they began in any order.)
      const told = expectPresent(
        ssh.told()[ssh.connections().findIndex((one) => one.includes("-N"))],
      );
      expect(told.askpass).toBe(join(own(world), "askpass"));
      expect(told.require).toBe("force");
      expect(told.socket).toMatch(
        new RegExp(`^${escapeRegExp(own(world))}/ask-[0-9a-f]{16}\\.sock$`),
      );
      // What the host said of itself over it.
      expect(world.sshHosts()[0]).toMatchObject({ home, os: "linux" });
      // A folder is listed through the program over the relay that is already open: nothing new
      // is asked of ssh, and the home not asked for again.
      const listed = await world.call<PlaceListing>("places", "list", {
        machineId: host.machineId,
      });
      expect(listed.entries.length).toBeGreaterThan(0);
      expect(ssh.over()).toHaveLength(before);
      expect(ssh.alone()).toHaveLength(0);
      // Asking again leaves it as it is.
      const reconnect = await connect(host.id);
      expect(reconnect.host.connection?.status).toBe("connected");
      expect(ssh.masters()).toHaveLength(1);
      // Taken down: the master is gone and its socket with it, and a command is one ssh of its
      // own again.
      const down = await disconnect(host.id);
      expect(down.host.connection).toMatchObject({
        status: "disconnected",
        stage: null,
        failure: null,
        attempts: 0,
      });
      await until(() => !ssh.masterUp(socket), "the master to be gone");
      expect(existsSync(socket)).toBe(false);
      await world.call("places", "list", { machineId: host.machineId });
      expect(ssh.alone()).toHaveLength(1);
      expect(ssh.masters()).toHaveLength(1);
      // What is kept of it for the Details, the oldest line first, and the host as it stands.
      const kept = await details(host.id);
      expect(expectPresent(kept.host.connection).status).toBe("disconnected");
      expect(kept.log).toContain("asked for by the user");
      expect(kept.log.indexOf("asked for by the user")).toBeLessThan(
        kept.log.indexOf("connected in"),
      );
      expect(kept.log).toContain("taken down by the user");
      expect(kept.log.split("\n").at(-1)).toContain("taken down by the user");
    } finally {
      await close();
    }
  });

  it("asks for the word ssh needs through the page, and goes on with it; the word is written nowhere", async () => {
    const {
      world,
      lab,
      test,
      connect,
      standing,
      prompt,
      submit,
      details,
      ssh,
      close,
    } = await yard({ timings: { askMs: 5000 } }, usual);
    try {
      const { host } = await lab();
      ssh.plan({ ask: { question: "lab@127.0.0.1's password: " } });
      await connect(host.id);
      const first = await asked(prompt);
      expect(first).toMatchObject({
        hostId: host.id,
        kind: "password",
        detail: "lab@127.0.0.1",
      });
      expect(first.expiresAt).toBeGreaterThan(Date.now());
      expect(first.expiresAt).toBeLessThanOrEqual(Date.now() + 5000);
      // ssh asked the helper the host told it of, on a socket of that ssh's alone, and waits
      // there: no master is up yet.
      const socket = socketOf(expectPresent(ssh.masters()[0]));
      const asking = expectPresent(
        expectPresent(
          ssh.told()[ssh.connections().findIndex((one) => one.includes("-N"))],
        ).socket,
      );
      expect(existsSync(asking)).toBe(true);
      expect(ssh.masterUp(socket)).toBe(false);
      expect(world.sshHosts()[0]?.connection?.status).toBe("connecting");
      // Only the word being waited for can be answered.
      await refused(submit("no-such-word", "x"), "unknown_prompt");
      expect(await submit(first.id, "lab-password")).toEqual({});
      expect(prompt()).toBeNull();
      // ssh had the word, and asked nothing more.
      await until(
        () => ssh.asked().length === 1,
        "ssh to have been given the word",
      );
      expect(ssh.asked()).toEqual([
        {
          question: "lab@127.0.0.1's password: ",
          status: 0,
          stdout: "lab-password\n",
          socket: asking,
        },
      ]);
      await standing(host.id, "connected");
      // The socket of the asking is gone once the connection is up.
      expect(existsSync(asking)).toBe(false);
      // The word is in nothing kept: not the Details, not the host's log, not what ssh was
      // given, not the state a page holds.
      const { log } = await details(host.id);
      expect(log).toContain("ssh asked for a password (lab@127.0.0.1)");
      expect(log).toContain("asked of the user");
      expect(log).toContain("answered");
      expect(log).not.toContain("lab-password");
      expect(world.logs.join("\n")).not.toContain("lab-password");
      expect(JSON.stringify(ssh.told())).not.toContain("lab-password");
      expect(JSON.stringify(ssh.calls())).not.toContain("lab-password");
      expect(JSON.stringify(world.client.state())).not.toContain(
        "lab-password",
      );
      expect(prompt()).toBeNull();

      // The other kinds, asked of a test of a connection that is not kept (one ssh of its
      // own): a key's passphrase, with its path; a server's question, as it put it; and the
      // account's password as the keyboard-interactive way asks it.
      const { host: other } = await lab({ host: "wordless.example" });
      for (const [question, expected] of [
        [
          "Enter passphrase for key '/keys/lab_key_enc': ",
          { kind: "passphrase", detail: "/keys/lab_key_enc" },
        ],
        [
          "(lab@127.0.0.1) Verification code: ",
          { kind: "verification", detail: "Verification code:" },
        ],
        [
          "(lab@127.0.0.1) Password: ",
          { kind: "password", detail: "lab@127.0.0.1" },
        ],
      ] as const) {
        ssh.plan({ ask: { question } });
        const testing = test(other.id);
        const word = await asked(prompt);
        expect(word).toMatchObject({ hostId: other.id, ...expected });
        expect(world.sshHosts()[0]?.connection?.status).toBe("connected");
        await submit(word.id, "the word");
        expect((await testing).host.lastTest).toMatchObject({ ok: true });
        expect(ssh.asked().at(-1)).toMatchObject({
          question,
          status: 0,
          stdout: "the word\n",
        });
        expect(prompt()).toBeNull();
      }
      expect(ssh.masters()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("ends a declined word as a refused sign-in, with ssh stopped and nothing asked or tried again", async () => {
    const {
      world,
      lab,
      connect,
      standing,
      prompt,
      submit,
      details,
      ssh,
      close,
    } = await yard({ timings: { askMs: 5000 } });
    try {
      const { host } = await lab();
      ssh.plan({ ask: {} });
      await connect(host.id);
      const word = await asked(prompt);
      await submit(word.id, null);
      const failed = await standing(host.id, "auth-failed");
      expect(failed).toMatchObject({
        stage: null,
        attempts: 1,
        failure: DECLINED,
      });
      expect(
        reads(
          `${expectPresent(failed.failure).text} ${expectPresent(failed.failure).next}`,
        ),
      ).toBe(true);
      expect(prompt()).toBeNull();
      const declinedSocket = socketOf(expectPresent(ssh.masters()[0]));
      expect(ssh.masterUp(declinedSocket)).toBe(false);
      // Longer than the whole ladder: nothing more, and the socket gone with the master.
      await sleep(LADDER_MS + 200);
      expect(ssh.masters()).toHaveLength(1);
      expect(existsSync(declinedSocket)).toBe(false);
      expect(prompt()).toBeNull();
      // A command for the host is one ssh of its own, as nothing is kept: it asks as any does,
      // and a word declined is its end too.
      const listing = world.call("places", "list", {
        machineId: host.machineId,
      });
      const again = await asked(prompt);
      expect(again.hostId).toBe(host.id);
      await submit(again.id, null);
      await expect(listing).rejects.toMatchObject({
        problem: { code: "ssh_failed" },
      });
      expect(ssh.alone()).toHaveLength(1);
      // Neither ssh had an answer to go on with: each was stopped as the word was declined.
      expect(ssh.asked()).toHaveLength(0);
      expect(world.sshHosts()[0]?.connection?.status).toBe("auth-failed");
      // The user's asking starts it over.
      ssh.plan({});
      await connect(host.id);
      await standing(host.id, "connected");
      expect(expectPresent(world.sshHosts()[0]).connection).toMatchObject({
        attempts: 0,
        failure: null,
      });
      expect((await details(host.id)).log).toContain(
        "nothing is tried until the user asks",
      );
    } finally {
      await close();
    }
  });

  it("ends a wrong word the same way, asked once; and a word nobody answers in time", async () => {
    const { lab, connect, standing, prompt, submit, ssh, close } = await yard({
      timings: { askMs: 150 },
    });
    try {
      const { host } = await lab({ host: "wrong.example" });
      ssh.plan({ ask: { wrong: true } });
      await connect(host.id);
      const word = await asked(prompt);
      await submit(word.id, "not-it");
      const failed = await standing(host.id, "auth-failed");
      expect(failed).toMatchObject({
        stage: null,
        attempts: 1,
        failure: {
          kind: "auth",
          text: AUTH_TEXT,
          next: "Check the user name, the key and the password, then try again.",
        },
      });
      await sleep(LADDER_MS + 200);
      expect(ssh.masters()).toHaveLength(1);
      // Asked once, as `NumberOfPasswordPrompts=1` has ssh do.
      expect(ssh.asked()).toHaveLength(1);
      expect(prompt()).toBeNull();

      // Nobody answers: the word is declined when its time is up, and the asking ends the same
      // way, with ssh stopped.
      const { host: quiet } = await lab({ host: "quiet.example" });
      ssh.plan({ ask: {} });
      await connect(quiet.id);
      const expired = await asked(prompt);
      const waited = Date.now();
      const gone = await standing(quiet.id, "auth-failed");
      expect(Date.now() - waited).toBeLessThan(2000);
      expect(gone.failure).toEqual(DECLINED);
      expect(prompt()).toBeNull();
      expect(expired.expiresAt).toBeLessThanOrEqual(Date.now());
      const expiredSocket = socketOf(expectPresent(ssh.masters()[1]));
      expect(ssh.masterUp(expiredSocket)).toBe(false);
      expect(ssh.asked()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("tries again up the ladder and gives up after nine, and the user's asking starts again", async () => {
    const { lab, connect, standing, details, ssh, close } = await yard();
    try {
      const { host } = await lab();
      ssh.plan({ fail: { stderr: FAILURES.refused, code: 255, times: 9 } });
      await connect(host.id);
      const failed = await standing(host.id, "reconnection-failed");
      expect(failed).toMatchObject({
        stage: null,
        attempts: 9,
        failure: { kind: "refused" },
      });
      expect(
        reads(
          `${expectPresent(failed.failure).text} ${expectPresent(failed.failure).next}`,
        ),
      ).toBe(true);
      expect(ssh.masters()).toHaveLength(9);
      // Each try is written of, and each wait, up the ladder.
      const { log } = await details(host.id);
      expect(log.match(/try \d of 9/gu)).toEqual(
        Array.from({ length: 9 }, (_, at) => `try ${at + 1} of 9`),
      );
      expect(log).toContain("trying again in 0.02 s");
      expect(log).toContain("trying again in 0.08 s");
      expect(log.match(/trying again in/gu)).toHaveLength(8);
      expect(log).toContain("given up: the tries in a row are spent");
      // Nothing more, past the whole ladder.
      await sleep(LADDER_MS + 200);
      expect(ssh.masters()).toHaveLength(9);
      // The user's asking starts it over, from the first rung.
      ssh.plan({});
      await connect(host.id);
      await standing(host.id, "connected");
      const { host: again, log: after } = await details(host.id);
      expect(again.connection).toMatchObject({
        attempts: 0,
        failure: null,
        stage: null,
      });
      expect(after.split("\n").at(-1)).toContain("connected in");
      expect(ssh.masters()).toHaveLength(10);
    } finally {
      await close();
    }
  });

  it("does not try again a sign-in refused or a key changed, and says of the key how to forget it", async () => {
    const { world, lab, connect, standing, details, ssh, close } = await yard(
      {},
      usual,
    );
    try {
      const ours = join(world.dataDir, "ssh", "known_hosts");
      // The host's key changed: in Yuki's own file and in the user's.
      ssh.plan({
        fail: {
          stderr: [
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
            "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
            `Offending ED25519 key in ${ours}:1`,
            "Offending ED25519 key in /home/lab/.ssh/known_hosts:4",
            "Host key for 127.0.0.1 has changed and you have requested strict checking.",
            "Host key verification failed.",
          ].join("\n"),
          code: 255,
          times: 9,
        },
      });
      const { host } = await lab();
      await connect(host.id);
      const failed = await standing(host.id, "error");
      expect(failed).toMatchObject({
        stage: null,
        attempts: 1,
        failure: { kind: "host-key" },
      });
      expect(expectPresent(failed.failure).next).toBe(
        "If the host was rebuilt, run ssh-keygen -R on the host and forget the key Yuki kept as Settings › Logs says, then connect again.",
      );
      expect(ssh.masters()).toHaveLength(1);
      // The Details say the commands, one for each file, the host as OpenSSH writes it.
      const { log } = await details(host.id);
      expect(log).toContain(
        "the host's key changed; to forget the old key, run",
      );
      expect(log).toContain(`  ssh-keygen -R '[lab]:2222' -f ${ours}`);
      expect(log).toContain(
        "  ssh-keygen -R '[lab]:2222' -f /home/lab/.ssh/known_hosts",
      );
      await sleep(LADDER_MS + 200);
      expect(ssh.masters()).toHaveLength(1);

      // A sign-in refused: said so, and not tried again.
      const { host: denied } = await lab({ host: "refused.example" });
      ssh.plan({ fail: { stderr: FAILURES.auth, code: 255, times: 9 } });
      await connect(denied.id);
      const no = await standing(denied.id, "auth-failed");
      expect(no).toMatchObject({ attempts: 1, failure: { kind: "auth" } });
      expect(expectPresent(no.failure).text).toBe(AUTH_TEXT);
      await sleep(LADDER_MS + 200);
      expect(ssh.masters()).toHaveLength(2);

      // A host that answers ssh, but not with where its home is: not mended by trying again.
      const { host: odd } = await lab({ host: "odd.example" });
      ssh.plan({ says: `${FENCE}\nhome=relative\n` });
      await connect(odd.id);
      const unreadable = await standing(odd.id, "error");
      expect(unreadable).toMatchObject({
        stage: null,
        attempts: 1,
        failure: UNREADABLE,
      });
      expect(ssh.masters()).toHaveLength(3);
    } finally {
      await close();
    }
  });

  it("makes it again when the connection goes, from where the ladder is, and from the start once it held", async () => {
    const { lab, connect, disconnect, connection, standing, ssh, close } =
      await yard({ timings: { ladder: rungs(300), stableMs: 400 } }, usual);
    try {
      const { host } = await lab();
      await connect(host.id);
      await standing(host.id, "connected");
      const first = socketOf(expectPresent(ssh.masters()[0]));
      // It goes: told of at once, with what ssh said of it, and made again.
      ssh.drop();
      const again = await standing(host.id, "reconnecting");
      expect(again).toMatchObject({
        stage: null,
        attempts: 0,
        failure: {
          kind: "other",
          text: "The connection to the host was closed from the other side.",
        },
      });
      expect(
        reads(
          `${expectPresent(again.failure).text} ${expectPresent(again.failure).next}`,
        ),
      ).toBe(true);
      expect(ssh.masterUp(first)).toBe(false);
      expect(existsSync(first)).toBe(false);
      await standing(host.id, "connected");
      expect(ssh.masters()).toHaveLength(2);
      expect(connection(host.id)).toMatchObject({
        attempts: 0,
        failure: null,
      });
      // The keepalive's end: said as the host not answering.
      ssh.drop("Timeout, server lab not responding.\n");
      const quiet = await standing(host.id, "reconnecting");
      expect(quiet.failure).toMatchObject({
        kind: "timeout",
        text: "The host stopped answering the connection that was made, so it was closed.",
      });
      await standing(host.id, "connected");
      await disconnect(host.id);

      // Two tries failed before it came up: the count is kept through a drop, until the
      // connection has held a while; then the next counts from the start.
      const { host: flappy } = await lab({ host: "flappy.example" });
      ssh.plan({ fail: { stderr: FAILURES.refused, code: 255, times: 2 } });
      await connect(flappy.id);
      await standing(flappy.id, "connected");
      expect(expectPresent(connection(flappy.id)).attempts).toBe(2);
      ssh.drop();
      await standing(flappy.id, "reconnecting");
      await standing(flappy.id, "connected");
      expect(expectPresent(connection(flappy.id)).attempts).toBe(2);
      await until(
        () => connection(flappy.id)?.attempts === 0,
        "the connection to be deemed stable",
      );
      expect(expectPresent(connection(flappy.id)).attempts).toBe(0);
      ssh.drop();
      await standing(flappy.id, "reconnecting");
      await standing(flappy.id, "connected");
      expect(expectPresent(connection(flappy.id)).attempts).toBe(0);
    } finally {
      await close();
    }
  });

  it("has a command wait while the connection is being made and go over it, and wait through a reconnecting", async () => {
    const { world, lab, connect, ssh, close, standing } = await yard(
      { runMs: 10_000, timings: { readyMs: 5000, ladder: rungs(400) } },
      usual,
    );
    try {
      const { host } = await lab();
      const list = () =>
        world.call<PlaceListing>("places", "list", {
          machineId: host.machineId,
        });
      // Slow to come up: a command asked meanwhile waits, and goes over it.
      ssh.plan({ sleep: 300 });
      await connect(host.id);
      const listing = list();
      await until(() => ssh.masters().length === 1, "the master to start");
      expect(ssh.alone()).toHaveLength(0);
      expect((await listing).entries.length).toBeGreaterThan(0);
      expect(ssh.alone()).toHaveLength(0);
      expect(ssh.over().length).toBeGreaterThanOrEqual(2);
      // It goes, and the first try again fails: a command asked meanwhile waits for the next.
      ssh.plan({ fail: { stderr: FAILURES.refused, code: 255, times: 1 } });
      ssh.drop();
      await standing(host.id, "reconnecting");
      const waiting = list();
      await sleep(60);
      expect(ssh.alone()).toHaveLength(0);
      expect((await waiting).entries.length).toBeGreaterThan(0);
      await standing(host.id, "connected");
      expect(ssh.alone()).toHaveLength(0);
      // It goes, and the try again ends for good (a sign-in refused): the command that waited is
      // one ssh of its own, as in the second phase.
      ssh.plan({ fail: { stderr: FAILURES.auth, code: 255, times: 1 } });
      ssh.drop();
      await standing(host.id, "reconnecting");
      const after = list();
      await sleep(60);
      expect(ssh.alone()).toHaveLength(0);
      await standing(host.id, "auth-failed");
      expect((await after).entries.length).toBeGreaterThan(0);
      expect(ssh.alone()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("takes it down when asked while it is being made, and when the host is changed or forgotten", async () => {
    const { world, lab, connect, disconnect, standing, ssh, close, details } =
      await yard({ timings: { readyMs: 10_000 } }, usual);
    try {
      const { host } = await lab();
      ssh.plan({ sleep: 5000 });
      await connect(host.id);
      await until(() => ssh.masters().length === 1, "the master to start");
      const firstSocket = socketOf(expectPresent(ssh.masters()[0]));
      const disconnected = await disconnect(host.id);
      expect(disconnected.host.connection?.status).toBe("disconnected");
      await until(() => !ssh.masterUp(firstSocket), "the master to be gone");
      ssh.plan({});
      await sleep(200);
      expect(ssh.masters()).toHaveLength(1);
      expect(expectPresent(world.sshHosts()[0]).connection).toMatchObject({
        status: "disconnected",
        failure: null,
      });

      // Changed in how it is reached: the connection made the old way is nothing.
      await connect(host.id);
      await standing(host.id, "connected");
      const socket = socketOf(expectPresent(ssh.masters()[1]));
      await world.call("sshHosts", "update", { hostId: host.id, port: 2223 });
      expect(world.sshHosts()[0]?.connection?.status).toBe("disconnected");
      await until(() => !ssh.masterUp(socket), "the master to be gone");
      await sleep(200);
      expect(ssh.masters()).toHaveLength(2);
      // What was kept of it is kept no more.
      expect(
        world.host.store.get(
          "SELECT 1 AS kept FROM ssh_connection WHERE host_id = ?",
          host.id,
        ),
      ).toBeUndefined();

      // Up again on the new way; forgotten, it is gone with the host.
      await connect(host.id);
      await standing(host.id, "connected");
      const last = socketOf(expectPresent(ssh.masters()[2]));
      await world.call("sshHosts", "remove", { hostId: host.id });
      await until(() => !ssh.masterUp(last), "the master to be gone");
      expect(world.sshHosts()).toHaveLength(0);
      expect(
        world.host.store.get(
          "SELECT 1 AS kept FROM ssh_connection WHERE host_id = ?",
          host.id,
        ),
      ).toBeUndefined();
      await refused(details(host.id), "unknown_host");
    } finally {
      await close();
    }
  });

  it("says a connection cannot be kept where there is no directory of the user's own, and asks nothing there", async () => {
    const { world, lab, test, connect, ssh, close } = await yard({}, usual);
    try {
      // Exercise the same batch fallback even when an editor supplied its own helper.
      vi.stubEnv("SSH_ASKPASS", join(world.dataDir, "editor-helper"));
      vi.stubEnv("SSH_ASKPASS_REQUIRE", "force");
      vi.stubEnv("YUKI_SSH_ASKPASS", join(world.dataDir, "other-socket"));
      // Open to the group: no socket is put there, and nothing of the host's is run from it.
      mkdirSync(join(world.dataDir, "ssh"), { mode: 0o755 });
      const { host } = await lab();
      await refused(connect(host.id), "unsupported");
      expect(world.sshHosts()[0]?.connection?.status).toBe("disconnected");
      expect(ssh.masters()).toHaveLength(0);
      // A command still runs, in batch mode: nothing is asked, so a word needed is a sign-in
      // refused, as in the second phase.
      ssh.plan({ ask: {} });
      expect((await test(host.id)).host.lastTest).toMatchObject({
        ok: false,
        failure: { kind: "auth" },
      });
      expect(expectPresent(ssh.alone()[0]).join(" ")).toContain(
        "-o BatchMode=yes",
      );
      expect(ssh.told()[0]).toMatchObject({
        askpass: null,
        require: null,
        socket: null,
      });
      expect(existsSync(join(world.dataDir, "ssh", "askpass"))).toBe(false);
      expect(ssh.asked()).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
      await close();
    }
  });

  it("is gone with the host when the host stops, and how the last asking ended is kept for the next start", async () => {
    const yarded = await yard({ timings: { askMs: 5000 } }, usual);
    const { world, lab, connect, standing, prompt, submit, ssh } = yarded;
    let next: World | undefined;
    try {
      // One asking ended for good; another is up.
      const { host: denied } = await lab({ host: "refused.example" });
      ssh.plan({ ask: {} });
      await connect(denied.id);
      const word = await asked(prompt);
      await submit(word.id, null);
      await standing(denied.id, "auth-failed");
      const { host } = await lab();
      ssh.plan({});
      await connect(host.id);
      await standing(host.id, "connected");
      const socket = socketOf(expectPresent(ssh.masters()[1]));
      // The host stops: the master goes with it.
      await world.halt();
      await until(() => !ssh.masterUp(socket), "the master to be gone");
      expect(existsSync(socket)).toBe(false);
      // Started again: how the one asking ended is as it was, and the other, which the user asked
      // to keep up, is brought up again by the host itself (the fourth step).
      next = await yarded.again();
      const standingOf = (hostId: string) =>
        expectPresent(next)
          .sshHosts()
          .find((one) => one.id === hostId)?.connection;
      expect(standingOf(denied.id)).toMatchObject({
        status: "auth-failed",
        stage: null,
        attempts: 1,
        failure: DECLINED,
      });
      await until(
        () => standingOf(host.id)?.status === "connected",
        "the kept connection to be connected again",
      );
      expect(standingOf(host.id)).toMatchObject({
        failure: null,
        attempts: 0,
      });
      // What was kept of the dealings for the Details was the last run's.
      expect(
        await next.call<SshHostResults["details"]>("sshHosts", "details", {
          hostId: denied.id,
        }),
      ).toMatchObject({ log: "" });
      // The kept one alone is tried on its own; the one that ended for good is not.
      await sleep(200);
      expect(ssh.masters()).toHaveLength(3);
      // The user's asking starts it over, on this run.
      await next.call("sshHosts", "connect", { hostId: denied.id });
      await until(
        () => standingOf(denied.id)?.status === "connected",
        "the connection to be connected",
      );
      expect(standingOf(denied.id)).toMatchObject({
        attempts: 0,
        failure: null,
      });
      expect(ssh.masters()).toHaveLength(4);
    } finally {
      await next?.stop();
      rmSync(yarded.dir, { recursive: true, force: true });
    }
  });

  it("takes its masters down at once when it stops, before anything else it does; and the ones a host that went without a stop left, when it starts again on the directory", async () => {
    const yarded = await yard({}, usual);
    const { world, lab, connect, standing, ssh, close } = yarded;
    let next: World | undefined;
    try {
      const { host } = await lab();
      await connect(host.id);
      await standing(host.id, "connected");
      const socket = socketOf(expectPresent(ssh.masters()[0]));
      const pid = Number(readFileSync(socket, "utf8"));
      expect(ssh.masterUp(socket)).toBe(true);
      // The host stops: the master is gone before the stop's first wait, not after its runs and
      // replies: nothing that follows needs a connection, and a master outlives the host.
      const stopping = world.halt();
      expect(ssh.masterUp(socket)).toBe(false);
      expect(existsSync(socket)).toBe(false);
      await stopping;
      // (It is this process's child: gone, and reaped a moment after.)
      await until(() => !living(pid), "the master to be gone");
      // A host that went without a stop (killed, or gone with its terminal): its master is in a
      // session of its own and is there still, with its socket. One is put in its place.
      const stale = join(own(world), `m-${"0".repeat(16)}`);
      const orphan = spawn(
        ssh.program,
        [
          "-F",
          join(ssh.configDir, "config"),
          `ControlPath=${stale}`,
          "-N",
          "lab",
        ],
        { detached: true, stdio: "ignore" },
      );
      orphan.unref();
      await until(() => existsSync(stale), "the stale master's socket");
      const stalePid = Number(readFileSync(stale, "utf8"));
      expect(living(stalePid)).toBe(true);
      // And the channel a word was asked through by a host that went: nobody is at it. The host's
      // own `known_hosts` is not of that kind: it stays.
      const asked = join(own(world), `ask-${"0".repeat(16)}.sock`);
      writeFileSync(asked, "");
      const known = join(own(world), "known_hosts");
      expect(existsSync(known)).toBe(true);
      // Started again on the directory: before anything connects, the stale master is asked to go
      // over its socket, and the socket is taken away; then the kept connection is brought up.
      next = await yarded.again();
      await until(() => !living(stalePid), "the stale master to be gone");
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(asked)).toBe(false);
      expect(existsSync(known)).toBe(true);
      expect(
        ssh
          .checks()
          .some(
            (args) =>
              args.includes(stale) &&
              args.includes("-O") &&
              args.includes("exit"),
          ),
      ).toBe(true);
      await until(
        () =>
          expectPresent(next)
            .sshHosts()
            .find((one) => one.id === host.id)?.connection?.status ===
          "connected",
        "the kept connection to be connected again",
      );
    } finally {
      await close();
    }
  });

  it("takes away the masters of a host that was killed when the next starts on its directory, before it connects", async () => {
    const yarded = await yard({}, usual);
    const { world, starting, labHost, ssh, close } = yarded;
    let child: ChildProcess | undefined;
    try {
      // The directory is one host's: the yard's own host makes way for one in a process of its
      // own (`child-host.ts`), started with what the yard's is.
      const dataDir = world.dataDir;
      await world.halt();
      const facts = join(yarded.dir, "child.json");
      writeFileSync(
        facts,
        JSON.stringify({ dataDir, ssh: starting.ssh, labHost }),
      );
      // tsx's hooks, in a process of our own (`./tsx`): the pid is the host's.
      child = tsxChild(join(import.meta.dirname, "child-host.ts"), [facts]);
      childToEnd = child;
      // It says on its output when the lab is connected. Node may write a warning first
      // when FORCE_COLOR and NO_COLOR are both set, so the line is looked for rather than
      // the start of the combined output.
      let said = "";
      expectPresent(child.stdout).on("data", (chunk: Buffer) => {
        said += chunk.toString("utf8");
      });
      expectPresent(child.stderr).on("data", (chunk: Buffer) => {
        said += chunk.toString("utf8");
      });
      await until(
        () => said.split("\n").some((line) => line.startsWith("connected")),
        `the child host to connect (${said.slice(0, 300)})`,
        150_000,
      );
      const masters = ssh.masters().map(socketOf);
      expect(masters.length).toBeGreaterThan(0);
      const pids = masters.map((socket) =>
        Number(readFileSync(socket, "utf8")),
      );
      // Killed, as a crash or a kill -9: no stop runs, and the ssh it started is in sessions of
      // its own: the masters are there still, with their sockets.
      const gone = new Promise<void>((resolve) => {
        expectPresent(child).once("close", () => {
          resolve();
        });
      });
      process.kill(expectPresent(child.pid), "SIGKILL");
      await gone;
      expect(pids.every(living)).toBe(true);
      expect(masters.every((socket) => existsSync(socket))).toBe(true);
      // The next host on the directory asks them to go before it connects, and takes their
      // sockets away: none of them is left, and none holds a socket there.
      await yarded.again();
      await until(
        () => pids.every((pid) => !living(pid)),
        "the killed host's masters to be gone",
      );
      for (const socket of masters) {
        expect(
          ssh
            .checks()
            .some(
              (args) =>
                args.includes(socket) &&
                args.includes("-O") &&
                args.includes("exit"),
            ),
        ).toBe(true);
        // `ssh.resume()` immediately reconnects the kept host on the same deterministic
        // control socket path, so the path may already belong to the replacement master.
        if (existsSync(socket)) {
          expect(pids).not.toContain(Number(readFileSync(socket, "utf8")));
        }
      }
      const held = readdirSync(own(world))
        .filter((name) => name.startsWith("m-"))
        .map((socket) =>
          Number(readFileSync(join(own(world), socket), "utf8")),
        );
      expect(held.filter((pid) => pids.includes(pid))).toEqual([]);
    } finally {
      child?.kill("SIGKILL");
      await close();
    }
  }, 240_000);

  it("times out a silent master after readyMs, retries up the ladder, and pauses readyMs while askpass waits", async () => {
    const { lab, connect, standing, prompt, submit, ssh, close } = await yard({
      timings: {
        readyMs: 180,
        pollMs: 20,
        askMs: 5000,
        ladder: [20, 20],
      },
    });
    try {
      const { host: silent } = await lab({ host: "silent.example" });
      ssh.plan({ sleep: 5000 });
      await connect(silent.id);
      const exhausted = await standing(silent.id, "reconnection-failed");
      expect(exhausted).toMatchObject({
        stage: null,
        attempts: 2,
        failure: { kind: "timeout" },
      });
      expect(ssh.masters()).toHaveLength(2);

      // Waiting for the user's password longer than readyMs must NOT trigger a silent timeout.
      const { host: prompted } = await lab({ host: "prompted.example" });
      ssh.plan({ ask: { question: "lab@prompted.example's password: " } });
      await connect(prompted.id);
      const word = await asked(prompt);
      await sleep(300);
      await submit(word.id, "secret-word");
      const up = await standing(prompted.id, "connected");
      expect(up.failure).toBeNull();
    } finally {
      await close();
    }
  });

  it("keeps the master up on host rename, and drops it without reconnecting on target swap", async () => {
    const { world, lab, connect, standing, ssh, close } = await yard({}, usual);
    try {
      const { host } = await lab({ name: "Box A" });
      await connect(host.id);
      await standing(host.id, "connected");
      const socket = socketOf(expectPresent(ssh.masters()[0]));
      expect(ssh.masterUp(socket)).toBe(true);

      // Display rename only: master stays alive on the same socket.
      const renamed = await world.call<SshHostResults["update"]>(
        "sshHosts",
        "update",
        { hostId: host.id, name: "Box A (renamed)" },
      );
      expect(renamed.host.id).toBe(host.id);
      expect(renamed.host.updatedAt).toBeGreaterThanOrEqual(host.updatedAt);
      expect(ssh.masterUp(socket)).toBe(true);
      expect(ssh.masters()).toHaveLength(1);
      expect(world.sshHosts()[0]?.connection?.status).toBe("connected");

      // Swapping the target host while preserving record ID tears down the old master and never reconnects it.
      const swapped = await world.call<SshHostResults["update"]>(
        "sshHosts",
        "update",
        { hostId: host.id, host: "box-b.example" },
      );
      expect(swapped.host.id).toBe(host.id);
      expect(world.sshHosts()[0]?.connection?.status).toBe("disconnected");
      await until(() => !ssh.masterUp(socket), "the swapped master to be gone");
      await sleep(150);
      expect(ssh.masters()).toHaveLength(1);
    } finally {
      await close();
    }
  });
});
