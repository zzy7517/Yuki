/**
 * A person's interactive terminal in a task's or conversation's workspace.
 *
 * A person opens it from the workspace panel. It is not a session tool and not a one-shot
 * command: keys go in with `terminalInput`, and what the program prints is an event on
 * `taskWorkspace.terminals.<id>` (`data` is `{ text, end }`, `exit` is `{ code }` once the
 * process has gone). The target's `status` section says whether it is still open.
 *
 * The program runs on the machine the workspace binding resolves to (`task-workspace.ts`):
 * - this computer: the person's login shell, started in the bound directory;
 * - an SSH machine: an interactive `ssh -tt` from this computer into the bound directory on
 *   that machine, with the host's own route, keys and kept connection (`ssh/hosts.ts`). It
 *   never falls back to a local shell: when the SSH side cannot be started, the open is
 *   refused and says so.
 *
 * Either way the PTY is held here, on this host, in one `TerminalSet`. A terminal belongs to
 * its binding, not to a client: a client that goes away leaves it running, and one that comes
 * back lists the binding's terminals and attaches, which hands over what the program kept of
 * its output. `end` (characters since the program started) is how a client joins that to the
 * events that follow without drawing anything twice. Every op names the workspace like the
 * panel's other ops and is refused when the terminal it names belongs to another binding, so
 * two tasks never reach each other's terminals. When this host stops, its terminals end with
 * it. An SSH terminal is a session of its own: when the connection or the remote shell ends,
 * the terminal shows it and can be opened again.
 */
import type {
  WorkspaceTerminalInfo,
  WorkspaceTerminalReplay,
} from "@yuki/client-contracts";
import { homedir } from "node:os";
import process from "node:process";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { Refusal } from "@yuki/host-core/wire";
import type { SshHosts } from "../ssh/hosts";
import { shellQuote, terminalArgs } from "../ssh/run";
import type { LivePty, OpenPty } from "../terminal/pty";
import { findShell, keptEnvironment, shellProbe } from "../terminal/shell";
import {
  TerminalSet,
  type TerminalInfo,
  type TerminalSpawn,
} from "../terminal/set";
import type { BoundCheckout, Owner, TaskWorkspace } from "./task-workspace";

const targetOf = (terminalId: string): string =>
  `taskWorkspace.terminals.${terminalId}`;

interface Known {
  tag: string;
  machineId: string;
  kind: "local" | "ssh";
  open: boolean;
  code: number | null;
  off: () => void;
}

export interface TaskTerminalsDeps {
  wire: Wire;
  workspace: TaskWorkspace;
  /** The SSH hosts, when this host has any; a workspace on one of their machines needs it. */
  ssh?: Pick<SshHosts, "terminal"> | undefined;
  /** This host's own machine id, which decides local from SSH. */
  primaryId: string;
  /** The environment a program starts from; a test hands in a small one. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  /** How a PTY is opened; a test hands in a fake. */
  open?: ((input: OpenPty) => LivePty) | undefined;
  warn: (message: string) => void;
  now?: (() => number) | undefined;
}

export class TaskTerminals {
  readonly #deps: TaskTerminalsDeps;
  readonly #set: TerminalSet;
  readonly #known = new Map<string, Known>();
  #disposed = false;

  constructor(deps: TaskTerminalsDeps) {
    this.#deps = deps;
    this.#set = new TerminalSet({
      onData: (id, text, end): void => {
        this.#data(id, text, end);
      },
      onExit: (id, code): void => {
        this.#exited(id, code);
      },
      ...(deps.open === undefined ? {} : { open: deps.open }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
  }

  /** Open a terminal in the binding's directory, on the binding's machine. */
  async open(
    owner: Owner,
    directoryId: string | undefined,
    cols: number | undefined,
    rows: number | undefined,
  ): Promise<{ terminalId: string }> {
    if (this.#disposed) {
      throw new Refusal("no_terminal", "Terminals are closed");
    }
    const where = await this.#deps.workspace.where(owner, directoryId);
    const spawn = await this.#spawn(where);
    const info = await this.#set.open({
      tag: where.scope,
      spawn,
      ...(cols === undefined ? {} : { cols }),
      ...(rows === undefined ? {} : { rows }),
    });
    this.#learn(info, where);
    // The set prunes ended terminals on its own; what it dropped must not stay registered
    // here until someone happens to list the binding.
    this.#reconcile(where.scope);
    return { terminalId: info.terminalId };
  }

  /** The binding's terminals, newest first. */
  async list(
    owner: Owner,
    directoryId: string | undefined,
  ): Promise<{ terminals: WorkspaceTerminalInfo[] }> {
    const where = await this.#deps.workspace.where(owner, directoryId);
    const terminals = this.#set.list(where.scope);
    for (const info of terminals) {
      this.#learn(info, where);
    }
    this.#reconcile(where.scope);
    return {
      terminals: terminals.map((info) => this.#view(info)),
    };
  }

  /** What the terminal kept of its output; refused when it is not this binding's. */
  async attach(
    owner: Owner,
    directoryId: string | undefined,
    terminalId: string,
  ): Promise<WorkspaceTerminalReplay> {
    const where = await this.#deps.workspace.where(owner, directoryId);
    const known = this.#own(where, terminalId);
    const replay = this.#set.attach(terminalId);
    if (replay === undefined) {
      this.#forget(terminalId);
      throw new Refusal("no_terminal", "That terminal has ended");
    }
    if (known.open !== replay.open) {
      known.open = replay.open;
      known.code = replay.code;
      this.#deps.wire.pushNow(targetOf(terminalId));
    }
    return replay;
  }

  async input(
    owner: Owner,
    directoryId: string | undefined,
    terminalId: string,
    data: string,
  ): Promise<{ ok: boolean }> {
    const where = await this.#deps.workspace.where(owner, directoryId);
    this.#own(where, terminalId);
    return this.#set.input(terminalId, data);
  }

  async resize(
    owner: Owner,
    directoryId: string | undefined,
    terminalId: string,
    cols: number,
    rows: number,
  ): Promise<{ ok: boolean }> {
    const where = await this.#deps.workspace.where(owner, directoryId);
    this.#own(where, terminalId);
    return this.#set.resize(terminalId, cols, rows);
  }

  /** End the program. False when it was not open. */
  async close(
    owner: Owner,
    directoryId: string | undefined,
    terminalId: string,
  ): Promise<{ closed: boolean }> {
    const where = await this.#deps.workspace.where(owner, directoryId);
    this.#own(where, terminalId);
    const closed = this.#set.close(terminalId).closed;
    this.#forget(terminalId);
    return { closed };
  }

  /** This host is going: its terminals end with it. */
  dispose(): void {
    this.#disposed = true;
    this.#set.dispose();
    const knownIds = [...this.#known.keys()];
    for (const id of knownIds) {
      this.#forget(id);
    }
  }

  /**
   * The program a terminal in this binding runs. On this computer, the person's login shell in
   * the bound directory. On an SSH machine, an interactive `ssh -tt` into that directory,
   * started in a PTY here: the remote command cds first — every word quoted, so a directory
   * with spaces survives — and then execs the account's login shell there. Refused, never
   * answered with a local shell, when the machine's SSH side cannot be read.
   */
  async #spawn(where: BoundCheckout): Promise<TerminalSpawn> {
    if (where.local) {
      const shell = findShell(shellProbe(this.#deps.env ?? process.env));
      return {
        file: shell.file,
        args: shell.args,
        cwd: where.path,
        env: shell.env,
      };
    }
    const ssh = this.#deps.ssh;
    if (ssh === undefined) {
      throw new Refusal(
        "no_terminal",
        "This host has no SSH hosts to open a terminal on",
      );
    }
    const seed = await ssh.terminal(where.machineId);
    const script = `cd ${shellQuote(where.path)} && exec "\${SHELL:-/bin/sh}" -l`;
    const env = keptEnvironment(this.#deps.env ?? process.env);
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";
    return {
      file: seed.program,
      args: terminalArgs(
        seed.route,
        { ...seed.options, keys: seed.keys, explicit: seed.explicit },
        seed.socket,
        script,
      ),
      cwd: homedir(),
      env,
    };
  }

  /** The terminal this binding may reach; refused when it is another binding's or none. */
  #own(where: BoundCheckout, terminalId: string): Known {
    const known = this.#known.get(terminalId);
    if (known === undefined || known.tag !== where.scope) {
      throw new Refusal("no_terminal", "That terminal is not this workspace's");
    }
    return known;
  }

  #view(info: TerminalInfo): WorkspaceTerminalInfo {
    const known = this.#known.get(info.terminalId);
    return {
      terminalId: info.terminalId,
      open: info.open,
      code: info.code,
      startedAt: info.startedAt,
      kind: known?.kind ?? "local",
      machineId: known?.machineId ?? this.#deps.primaryId,
    };
  }

  /** A terminal this host has heard of: give it a target, or bring the one it has up to date. */
  #learn(info: TerminalInfo, where: BoundCheckout): void {
    const existing = this.#known.get(info.terminalId);
    if (existing !== undefined) {
      if (existing.open !== info.open) {
        existing.open = info.open;
        existing.code = info.code;
        this.#deps.wire.pushNow(targetOf(info.terminalId));
      }
      return;
    }
    const known: Known = {
      tag: info.tag,
      machineId: where.machineId,
      kind: where.local ? "local" : "ssh",
      open: info.open,
      code: info.code,
      off: () => undefined,
    };
    known.off = this.#deps.wire.stateOf(targetOf(info.terminalId), {
      project: () => ({
        sections: { status: { open: known.open, code: known.code } },
        revisions: { status: known.open ? "open" : `exit:${known.code}` },
      }),
    });
    this.#known.set(info.terminalId, known);
  }

  /** Forget what this host knew of a binding that the set does not hold any more. The set
      prunes ended terminals on its own (keeping the last few), so without this their wire
      targets and projections would stay registered until someone happened to list. */
  #reconcile(scope: string): void {
    for (const [id, known] of this.#known) {
      if (known.tag === scope && !this.#set.has(id)) {
        this.#forget(id);
      }
    }
  }

  #forget(terminalId: string): void {
    const known = this.#known.get(terminalId);
    if (known === undefined) {
      return;
    }
    this.#known.delete(terminalId);
    known.off();
  }

  #data(terminalId: string, text: string, end: number): void {
    if (this.#disposed || !this.#known.has(terminalId)) {
      return;
    }
    // Not retained in the target's ring: attach replays the kept tail, so ringing every
    // output chunk would pin megabytes per terminal and re-send them to each subscriber.
    this.#deps.wire.event(targetOf(terminalId), "data", { text, end }, false);
  }

  #exited(terminalId: string, code: number | null): void {
    const known = this.#known.get(terminalId);
    if (known === undefined || this.#disposed) {
      return;
    }
    known.open = false;
    known.code = code;
    this.#deps.wire.event(targetOf(terminalId), "exit", { code });
    this.#deps.wire.pushNow(targetOf(terminalId));
  }
}
