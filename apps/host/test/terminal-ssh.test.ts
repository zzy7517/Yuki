/*
 * The SSH terminal against the real OpenSSH client and a real sshd: a temporary sshd on the
 * loopback, with temporary keys and an isolated directory, started by the test and stopped at
 * its end. Nothing of the user's own is read or changed: the client key, the host key, the
 * known_hosts and the sshd config all live in the test's temporary directory, the sshd runs as
 * the current user on a high port, and no system service or user SSH config is touched.
 *
 * What is checked, as the real programs make of it:
 * - the remote shell really runs in the bound directory, with spaces in its name quoted
 *   correctly (`pwd`);
 * - the remote stdin is a real terminal (`test -t 0`), not a pipe;
 * - the window size crosses both ways: the initial size reaches the remote `stty size`, and a
 *   resize of the local PTY reaches the remote through `ssh -tt`'s window-change;
 * - keys and Ctrl-C reach the remote program, and its exit status comes back;
 * - a host key that changed is refused, in the terminal, and never falls back to a local shell;
 * - closing the terminal leaves no ssh process behind.
 *
 * Skipped, each with a said reason, where sshd, ssh or a python3 to open the PTY is missing.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findPython } from "../src/terminal/pty";
import { shellQuote, terminalArgs } from "../src/ssh/run";
import { TerminalSet, type TerminalSpawn } from "../src/terminal/set";

const SSHD = "/usr/sbin/sshd";
const SSH = "/usr/bin/ssh";

const haveSshd = existsSync(SSHD) && existsSync(SSH);
const python = findPython();
const skipReason = !haveSshd
  ? "no sshd/ssh on this machine"
  : python === null
    ? "no python3 to open a PTY"
    : undefined;
const real = skipReason === undefined ? describe : describe.skip;

/** A free port on the loopback, read by binding one and letting it go. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      const port = address.port;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

/** Wait until the port accepts a connection, or the wait runs out. */
async function untilListening(port: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = createServer();
      void socket;
      const probe = spawn(SSH, [
        "-F",
        "/dev/null",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=1",
        "-p",
        String(port),
        "-l",
        userInfo().username,
        "127.0.0.1",
        "true",
      ]);
      probe.once("exit", () => {
        resolve(true);
      });
      probe.once("error", () => {
        resolve(false);
      });
      setTimeout(() => {
        probe.kill("SIGKILL");
        resolve(false);
      }, 1500);
    });
    // Any answer at all — even an auth refusal — means sshd is listening.
    if (open) {
      return true;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  return false;
}

real("the SSH terminal against a loopback sshd", () => {
  let root: string;
  let port: number;
  let sshd: ChildProcess;
  let set: TerminalSet;
  const output: string[] = [];
  let exited: { code: number | null } | undefined;
  /** The workspace on the "remote": the same machine, with spaces in its name. */
  let workspace: string;

  const said = () => output.join("");
  const untilSaid = async (needle: string, ms = 20_000): Promise<string> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (said().includes(needle)) {
        return said();
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
    return said();
  };
  const untilExited = async (ms = 15_000) => {
    const end = Date.now() + ms;
    while (exited === undefined && Date.now() < end) {
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
    return exited;
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "yuki-terminal-ssh-"));
    workspace = join(root, "dir with spaces");
    execFileSync("mkdir", ["-p", workspace]);
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(root, "client_key"),
    ]);
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(root, "host_key"),
    ]);
    port = await freePort();
    // StrictModes is off because the keys live under the world-writable tmpdir, which
    // StrictModes would refuse; everything else is a normal sshd.
    writeFileSync(
      join(root, "sshd_config"),
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey ${join(root, "host_key")}`,
        `PidFile ${join(root, "sshd.pid")}`,
        `AuthorizedKeysFile ${join(root, "client_key.pub")}`,
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        "UsePAM no",
        "PrintMotd no",
        "StrictModes no",
        "AcceptEnv LANG LC_*",
        "",
      ].join("\n"),
    );
    sshd = spawn(SSHD, ["-f", join(root, "sshd_config"), "-D", "-e"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    // A port another worker took between the probe and the bind: once more with a fresh port.
    let listening = await untilListening(port, 10_000);
    if (!listening) {
      sshd.kill("SIGKILL");
      port = await freePort();
      writeFileSync(
        join(root, "sshd_config"),
        readFileSync(join(root, "sshd_config"), "utf8").replace(
          /^Port \d+$/mu,
          `Port ${port}`,
        ),
      );
      sshd = spawn(SSHD, ["-f", join(root, "sshd_config"), "-D", "-e"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      listening = await untilListening(port, 10_000);
    }
    if (!listening) {
      const log = sshd.stderr?.read()?.toString() ?? "";
      throw new Error(`sshd did not come up: ${log}`);
    }
    output.length = 0;
    exited = undefined;
    set = new TerminalSet({
      onData: (_id, text) => {
        output.push(text);
      },
      onExit: (_id, code) => {
        exited = { code };
      },
    });
  }, 30_000);

  afterEach(() => {
    set.dispose();
    sshd.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });

  /** The spawn the host builds for an SSH workspace: ssh -tt into the bound directory. */
  const sshSpawn = (knownHosts?: string): TerminalSpawn => {
    const script = `cd ${shellQuote(workspace)} && exec "\${SHELL:-/bin/sh}" -l`;
    const args = terminalArgs(
      {
        host: "127.0.0.1",
        port,
        username: userInfo().username,
        identityFile: join(root, "client_key"),
        proxyCommand: "",
        jumpHost: "",
      },
      {
        args: ["-F", "/dev/null"],
        keys: {
          files: [knownHosts ?? join(root, "known_hosts")],
          strict: "accept-new",
        },
        explicit: true,
      },
      null,
      script,
    );
    return {
      file: SSH,
      args,
      cwd: root,
      env: {
        HOME: root,
        PATH: "/usr/bin:/bin",
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
      },
    };
  };

  it("runs a real interactive shell in the remote directory, with a real PTY and resize both ways", async () => {
    const spawnSpec = sshSpawn();
    // Never a local shell: the program is ssh itself.
    expect(spawnSpec.file).toBe(SSH);
    expect(spawnSpec.args).toContain("-tt");
    const info = await set.open({
      tag: "a",
      spawn: spawnSpec,
      cols: 90,
      rows: 30,
    });
    const send = (data: string) => set.input(info.terminalId, data);

    // The remote shell comes up in the bound directory, spaces and all.
    send("pwd\n");
    expect(await untilSaid(workspace)).toContain(workspace);

    // A real terminal on the remote, not a pipe.
    send("test -t 0 && echo TTY-YES || echo TTY-NO\n");
    expect(await untilSaid("TTY-YES")).toContain("TTY-YES");

    // The initial window size crossed to the remote.
    send("stty size\n");
    expect(await untilSaid("30 90")).toContain("30 90");

    // A resize of the local PTY crosses through ssh -tt's window-change.
    set.resize(info.terminalId, 132, 43);
    await new Promise((resolve) => {
      setTimeout(resolve, 800);
    });
    send("stty size\n");
    expect(await untilSaid("43 132")).toContain("43 132");

    // Interactive echo and arithmetic happen on the remote.
    send("echo remote-$((20+22))\n");
    expect(await untilSaid("remote-42")).toContain("remote-42");

    // Ctrl-C interrupts a remote command.
    send("sleep 30\n");
    await new Promise((resolve) => {
      setTimeout(resolve, 800);
    });
    send("\x03");
    await new Promise((resolve) => {
      setTimeout(resolve, 600);
    });
    send("echo AFTER-$?\n");
    expect(await untilSaid("AFTER-130")).toContain("AFTER-130");

    // The remote shell's exit comes back as the terminal's exit.
    send("exit 7\n");
    expect(await untilExited()).toEqual({ code: 7 });
  }, 60_000);

  it("refuses a host key that changed, in the terminal, and never runs locally", async () => {
    // A known_hosts that names a different key for this port: the first connection writes the
    // real one, then the host key is replaced and the next connection must refuse.
    const known = join(root, "known_hosts");
    const first = await set.open({ tag: "a", spawn: sshSpawn(known) });
    set.input(first.terminalId, "exit\n");
    await untilExited();
    const remembered = readFileSync(known, "utf8");
    expect(remembered).toContain("ssh-ed25519");

    // The host key changed: a new host key, same name and port.
    rmSync(join(root, "host_key"), { force: true });
    rmSync(join(root, "host_key.pub"), { force: true });
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(root, "host_key"),
    ]);
    sshd.kill("SIGKILL");
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    sshd = spawn(SSHD, ["-f", join(root, "sshd_config"), "-D", "-e"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!(await untilListening(port, 10_000))) {
      throw new Error("sshd did not come back up");
    }

    output.length = 0;
    exited = undefined;
    const second = await set.open({ tag: "a", spawn: sshSpawn(known) });
    const end = await untilExited(20_000);
    // ssh refuses before any remote command runs; the refusal is in the terminal's output.
    expect(end?.code).toBe(255);
    expect(said()).toMatch(/HOST IDENTIFICATION|host key|Host key/iu);
    // And nothing ran locally: no prompt of a local shell ever appeared.
    expect(said()).not.toContain(workspace);
    set.close(second.terminalId);
  }, 60_000);

  it("close leaves no ssh process behind", async () => {
    // exec keeps the PID. Track exactly our ssh client even on macOS,
    // where there is no /proc and ps may truncate long argument lists.
    const client = sshSpawn();
    const info = set.open({
      tag: "a",
      spawn: {
        ...client,
        file: "/bin/sh",
        args: [
          "-c",
          'echo $$ > ssh.pid; exec "$@"',
          "sh",
          client.file,
          ...client.args,
        ],
      },
    });
    const send = (data: string) => set.input(info.terminalId, data);
    send("pwd\n");
    // The remote shell must have answered before anything is checked: a connection that
    // never came up fails here, with its own message, not as a missing process later.
    expect(await untilSaid(workspace, 20_000)).toContain(workspace);
    const pid = Number(readFileSync(join(root, "ssh.pid"), "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(process.kill(pid, 0)).toBe(true);
    set.close(info.terminalId);
    await expect
      .poll(
        () => {
          try {
            process.kill(pid, 0);
            return "alive";
          } catch (error) {
            return error instanceof Error && "code" in error
              ? error.code
              : String(error);
          }
        },
        { timeout: 3000 },
      )
      .toBe("ESRCH");
  }, 40_000);
});
