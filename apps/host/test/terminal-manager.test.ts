/*
 * The manager that puts a terminal in a workspace's binding: the program it starts on each
 * kind of machine, the rule that a terminal belongs to its binding alone, and the wire target
 * its output goes to.
 *
 * No PTY is opened: the opener is handed in, so what is checked is what the manager decides —
 * the spawn, the ownership, the targets. The binding itself is handed in as `where` answers
 * it, the way `task-workspace.ts` resolves it.
 */
import { expectPresent } from "../../../test/expect-present";
import { describe, expect, it } from "vitest";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { Refusal } from "@yuki/host-core/wire";
import type { BoundCheckout, Owner } from "../src/tasks/task-workspace";
import { TaskTerminals } from "../src/tasks/terminal";
import type { LivePty, OpenPty } from "../src/terminal/pty";

/** A wire that records what it was told. */
function fakeWire() {
  const events: { target: string; name: string; data: unknown }[] = [];
  const states = new Map<string, () => unknown>();
  const wire = {
    stateOf: (target: string, projector: { project: () => unknown }) => {
      states.set(target, projector.project);
      return () => states.delete(target);
    },
    event: (target: string, name: string, data: unknown) => {
      events.push({ target, name, data });
    },
    pushNow: () => undefined,
  };
  return {
    wire: wire as unknown as Wire,
    events,
    states,
  };
}

/** A PTY opener that records the spawn and lets the case emit output and exits. */
function fakeOpener() {
  const opened: OpenPty[] = [];
  const open = (input: OpenPty): LivePty => {
    opened.push(input);
    return {
      write: (data) => {
        if (opened.length > 0) {
          writes.push(data);
        }
      },
      resize: (cols, rows) => {
        resizes.push([cols, rows]);
      },
      kill: () => {
        kills.push(true);
      },
    };
  };
  const writes: string[] = [];
  const resizes: [number, number][] = [];
  const kills: boolean[] = [];
  return { opened, open, writes, resizes, kills };
}

/** A binding, as `TaskWorkspace.where` answers it. */
function binding(
  owner: Owner,
  directoryId: string,
  machineId: string,
  path: string,
  primaryId: string,
): BoundCheckout {
  return {
    key: "k",
    base: null,
    scope: JSON.stringify([owner, directoryId, machineId]),
    directoryId,
    path,
    machine: {} as BoundCheckout["machine"],
    machineId,
    local: machineId === primaryId,
    warn: () => undefined,
  };
}

const PRIMARY = "m1";

/** The manager over fake bindings, a fake wire and a fake opener. */
function manager(options: {
  bindings: Record<string, BoundCheckout>;
  ssh?: {
    terminal: (machineId: string) => Promise<{
      program: string;
      options: { args?: readonly string[] };
      route: {
        host: string;
        port: number;
        username: string;
        identityFile: string;
        proxyCommand: string;
        jumpHost: string;
      };
      explicit: boolean;
      keys: { files: readonly string[]; strict: "accept-new" | "yes" | "no" };
      socket: string | null;
    }>;
  };
}) {
  const { wire, events, states } = fakeWire();
  const opener = fakeOpener();
  const terminals = new TaskTerminals({
    wire,
    workspace: {
      where: async (owner: Owner) => {
        const key = typeof owner === "string" ? owner : owner.conversationId;
        const found = options.bindings[key];
        if (found === undefined) {
          throw new Refusal("no_workspace", "none");
        }
        return found;
      },
    } as never,
    ...(options.ssh === undefined ? {} : { ssh: options.ssh as never }),
    primaryId: PRIMARY,
    warn: () => undefined,
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp", SHELL: "/bin/bash" },
    open: opener.open,
    now: () => 1000,
  });
  return { terminals, events, states, opener };
}

const twoBindings = () => ({
  taskA: binding("taskA", "d1", PRIMARY, "/ws/a", PRIMARY),
  taskB: binding("taskB", "d2", PRIMARY, "/ws/b", PRIMARY),
});

describe("TaskTerminals", () => {
  it("opens a login shell in the bound directory on this machine", async () => {
    const { terminals, opener, states } = manager({ bindings: twoBindings() });
    const { terminalId } = await terminals.open("taskA", undefined, 100, 40);
    expect(opener.opened.length).toBe(1);
    const spawn = expectPresent(opener.opened[0]);
    // The person's shell ($SHELL here), as a login shell, in the bound directory.
    expect(spawn.file).toBe("/bin/bash");
    expect(spawn.args).toEqual(["-l"]);
    expect(spawn.cwd).toBe("/ws/a");
    expect(spawn.cols).toBe(100);
    expect(spawn.rows).toBe(40);
    // The host's own tokens do not leak into the terminal's environment.
    expect(spawn.env.PATH).toBe("/usr/bin:/bin");
    expect(spawn.env.TERM).toBe("xterm-256color");
    // The terminal has a wire target with a status section.
    expect(states.has(`taskWorkspace.terminals.${terminalId}`)).toBe(true);
    terminals.dispose();
  });

  it("opens ssh -tt into the bound directory on an SSH machine, quoted", async () => {
    const bindings = {
      taskA: binding("taskA", "d1", "m-remote", "/ws/dir with spaces", PRIMARY),
    };
    const seed = {
      program: "/usr/bin/ssh",
      options: { args: ["-F", "/tmp/test-config"] },
      route: {
        host: "example.com",
        port: 2222,
        username: "me",
        identityFile: "/tmp/key",
        proxyCommand: "",
        jumpHost: "",
      },
      explicit: true,
      keys: { files: ["/tmp/known_hosts"], strict: "accept-new" as const },
      socket: null,
    };
    const { terminals, opener } = manager({
      bindings,
      ssh: { terminal: async () => seed },
    });
    await terminals.open("taskA", undefined, 80, 24);
    const spawn = expectPresent(opener.opened[0]);
    expect(spawn.file).toBe("/usr/bin/ssh");
    expect(spawn.args).toContain("-tt");
    expect(spawn.args).toContain("-F");
    expect(spawn.args).toContain("/tmp/test-config");
    // The remote command cds to the quoted directory and execs the login shell there.
    const command = expectPresent(spawn.args.at(-1));
    expect(command).toContain("sh -c");
    expect(command).toContain("'/ws/dir with spaces'");
    expect(command).toContain('exec "${SHELL:-/bin/sh}" -l');
    // Host key checking rides along with the host's own files.
    expect(spawn.args.join(" ")).toContain(
      "UserKnownHostsFile=/tmp/known_hosts",
    );
    expect(spawn.args.join(" ")).toContain("StrictHostKeyChecking=accept-new");
    // No batch mode: a word ssh needs is asked in the terminal itself.
    expect(spawn.args).not.toContain("BatchMode=yes");
    terminals.dispose();
  });

  it("refuses an SSH workspace when the host has no SSH hosts, and never falls back to local", async () => {
    const bindings = {
      taskA: binding("taskA", "d1", "m-remote", "/ws/a", PRIMARY),
    };
    const { terminals, opener } = manager({ bindings });
    await expect(
      terminals.open("taskA", undefined, 80, 24),
    ).rejects.toMatchObject({ problem: { code: "no_terminal" } });
    // Nothing was started: no local shell was substituted.
    expect(opener.opened.length).toBe(0);
    terminals.dispose();
  });

  it("refuses another binding's terminal on every op, whatever id it names", async () => {
    const { terminals } = manager({ bindings: twoBindings() });
    const { terminalId } = await terminals.open("taskA", undefined, 80, 24);
    // The same terminal id, asked by binding B, is refused on every op.
    await expect(
      terminals.attach("taskB", undefined, terminalId),
    ).rejects.toMatchObject({ problem: { code: "no_terminal" } });
    await expect(
      terminals.input("taskB", undefined, terminalId, "x"),
    ).rejects.toMatchObject({ problem: { code: "no_terminal" } });
    await expect(
      terminals.resize("taskB", undefined, terminalId, 80, 24),
    ).rejects.toMatchObject({ problem: { code: "no_terminal" } });
    await expect(
      terminals.close("taskB", undefined, terminalId),
    ).rejects.toMatchObject({ problem: { code: "no_terminal" } });
    // Binding A reaches its own terminal.
    expect((await terminals.attach("taskA", undefined, terminalId)).open).toBe(
      true,
    );
    terminals.dispose();
  });

  it("lists only the binding's own terminals", async () => {
    const { terminals } = manager({ bindings: twoBindings() });
    const a = await terminals.open("taskA", undefined, 80, 24);
    await terminals.open("taskB", undefined, 80, 24);
    const listA = await terminals.list("taskA", undefined);
    expect(listA.terminals.map((t) => t.terminalId)).toEqual([a.terminalId]);
    expect(expectPresent(listA.terminals[0]).kind).toBe("local");
    expect(expectPresent(listA.terminals[0]).machineId).toBe(PRIMARY);
    terminals.dispose();
  });

  it("sends output and exit to the terminal's own target", async () => {
    const { terminals, events, opener } = manager({ bindings: twoBindings() });
    const { terminalId } = await terminals.open("taskA", undefined, 80, 24);
    const input = expectPresent(opener.opened[0]);
    input.onData("hello\n");
    // Coalesced output goes out on the flush timer.
    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });
    const data = events.find((e) => e.name === "data");
    expect(data?.target).toBe(`taskWorkspace.terminals.${terminalId}`);
    expect(data?.data).toMatchObject({ text: "hello\n" });
    input.onExit(3);
    const exit = events.find((e) => e.name === "exit");
    expect(exit?.target).toBe(`taskWorkspace.terminals.${terminalId}`);
    expect(exit?.data).toEqual({ code: 3 });
    // After the exit the terminal reads as ended on attach.
    expect((await terminals.attach("taskA", undefined, terminalId)).open).toBe(
      false,
    );
    terminals.dispose();
  });

  it("input and resize reach the program of the binding's own terminal", async () => {
    const { terminals, opener } = manager({ bindings: twoBindings() });
    const { terminalId } = await terminals.open("taskA", undefined, 80, 24);
    expect(
      await terminals.input("taskA", undefined, terminalId, "ls\n"),
    ).toEqual({
      ok: true,
    });
    // Keys are held for the turn and reach the program as one batch on the next turn.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(opener.writes).toEqual(["ls\n"]);
    expect(
      await terminals.resize("taskA", undefined, terminalId, 120, 40),
    ).toEqual({ ok: true });
    expect(opener.resizes).toEqual([[120, 40]]);
    terminals.dispose();
  });
});
