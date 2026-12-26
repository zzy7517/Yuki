/*
 * Putting Yuki's remote program on an SSH host, and joining it (`apps/remote`; the host's end
 * of the protocol is `ssh/remote.ts`). This is what a connection does once the master is up
 * (`ssh/connection.ts`), stage by stage, each shown on the host's `connection`:
 *
 * - `probing`: one script over the connection asks what the machine has (`Machine`): its system,
 *   its C library, a Node to run the program (on the PATH of a command, else on the PATH of its
 *   login shell, else the one the host brings, `ssh/node-runtime.ts`), the room for it, and
 *   whether a daemon is already there.
 * - `uploading`: the program's two files, named by their content hash under `~/.yuki-remote/
 *   versions`, sent through the connection's stdin and checked by the machine's own `sha256sum`;
 *   and Node, when it is brought, unpacked under `~/.yuki-remote/runtimes`.
 * - `updating`: a daemon of another build is there. With no session alive it is stopped and
 *   replaced; with work under way in one (a turn it has not ended), or with what a session said
 *   that no host has read yet, it is left to finish or to be read and the host joins it as it
 *   is, and the new build is put beside it for the next time (said in the Details of the host).
 *   A session that is only open waits for an input, and is let go as the host lets an idle one
 *   go: the next turn opens the conversation where it stood.
 * - `starting`: the daemon started detached from the connection, with a clean environment (no
 *   variable of the SSH session), waiting to be asked of itself.
 * - `connecting`: the relay over the connection (`ssh/remote.ts`), its hello checked against the
 *   build expected.
 *
 * Everything is under the user's own home on the machine, as orca keeps its own; nothing is put
 * elsewhere and nothing is run as another user. What a stage cannot do is one sentence with a
 * step (`Deployed.failure`), and the connection is still made: a machine that cannot run agents
 * can have its folders walked, as in the second phase.
 *
 * A file is sent once: its name on the machine is what it is checked to be (the build's hash, the
 * archive's). What is there under that name is not sent again as long as the machine's own hash
 * of it says it is that; and what arrives is checked before it is given the name, so that a
 * transfer cut short leaves nothing under it.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import {
  createReadStream,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { SshConnectionStage, SshFailure } from "@yuki/client-contracts";
import { Refusal } from "../wire";
import {
  AGENT_PID_NAME,
  AGENT_SOCKET_NAME,
  ErrorCode,
  REMOTE_ROOT_NAME,
} from "@yuki/remote/protocol";
import { LIBRARY_MIGRATIONS } from "@yuki/remote/library-migrations";
import {
  RemoteNoDaemon,
  RemoteRefusal,
  RemoteProgram,
  type RemoteOptions,
  type RemoteSession,
} from "./remote";
import {
  glibcOk,
  MIN_GLIBC,
  MIN_NODE,
  NodeFailure,
  nodeOk,
  obtainNode,
  targetOf,
  type NodeArchive,
  type NodeKind,
  type NodeOptions,
  type NodeTarget,
} from "./node-runtime";
import { shellQuote, type SshRun, type SshStream } from "./run";

/** What a kept connection lets the deploy do (`ssh/connection.ts`, `Link`). */
export interface LinkAccess {
  /** A script through `sh -c` over the connection, as it ended. */
  command(script: string): Promise<SshRun>;
  /** A script over the connection with its stdio as pipes: given its input, or streaming. */
  stream(script: string): Promise<SshStream>;
  deploying(stage: SshConnectionStage): void;
  note(line: string): void;
  /**
   * How long a file being put through the connection has before it is stopped (`writeThrough`);
   * left out, the fifteen minutes. A test gives less.
   */
  readonly transferMs?: number | undefined;
}

/** The built remote program, as the host sends it. */
export interface RemoteBundle {
  readonly program: string;
  readonly relay: string;
  /** The program's content hash: the build's name. */
  readonly sha256: string;
  /** The relay's own: it is another file, checked by its own hash. */
  readonly relaySha256: string;
}

/** The machine as the probe found it. */
export interface Machine {
  /** `uname -s`, lower-cased: `linux`, `darwin`, ... */
  os: string;
  /** `uname -m`: `x86_64`, `aarch64`, `arm64`, ... */
  arch: string;
  libc: "glibc" | "musl" | "unknown";
  /** The C library's version when it said one (`2.34`). */
  glibc: string | null;
  /** Node on the PATH of a command: where, and which version. */
  node: { path: string; version: string } | null;
  readonly have: ReadonlySet<string>;
  /** Room in the home directory, in bytes; null when it did not say. */
  room: number | null;
  /** A daemon there already, by its pid file: living, and the build it is. */
  daemon: { pid: number; sha256: string } | null;
  socket: boolean;
  /**
   * What is under `versions/` and `runtimes/`, by file name: what the machine says each is, its
   * sha256 or (`size:`) its size where it has no `sha256sum`. A file is there as far as the deploy
   * is concerned when what is said of it is what its name says (`isThere`). A file a transfer has
   * under way, or cut short left (`*.part`), is not among them.
   */
  readonly files: ReadonlyMap<string, string>;
}

/**
 * Whether a file is on the machine as what it is named by: the machine's own hash of it is the
 * one given, or, where it cannot hash, its size is the one given.
 */
function isThere(
  machine: Machine,
  name: string,
  sha256: string,
  size: number,
): boolean {
  const said = machine.files.get(name);
  return said === sha256 || said === `size:${size}`;
}

/** Where a file is not what it is named by: what the machine says of it, or "not there". */
const saidOf = (machine: Machine, name: string): string =>
  machine.files.get(name) ?? "not there";

/** What the deploy came to. */
export interface Deployed {
  /** The client of the daemon, when one runs; null when the machine cannot run it. */
  program: RemoteProgram | null;
  /** Why none runs, when none does: a sentence and a step for the page. */
  failure: SshFailure | null;
  /** A newer build is on the machine, kept from replacing a daemon with work under way. */
  update: boolean;
}

/**
 * A stage that could not be done: the page's sentence and step. What the machine or a program of
 * this computer said of it is for the Details of the host alone (`said`): the sentence is a
 * page's, naming no code, program or path.
 */
class DeployFailure extends Refusal {
  readonly failure: SshFailure;
  /** What was said of it, as it came; null when nothing was. */
  readonly said: string | null;
  constructor(text: string, next: string, said: string | null = null) {
    super("remote_deploy_failed", text);
    this.failure = { kind: "other", text, next };
    this.said = said;
  }
}

interface DeployOptions {
  /** The built program, built when it is not or when its sources are newer. */
  readonly bundle: () => Promise<RemoteBundle>;
  readonly node: NodeOptions;
  /** More for the daemon's start, as a test gives it a scripted runtime and a short idle time. */
  readonly daemonArgs?: readonly string[] | undefined;
  /** How long the daemon has to come up, and how often it is asked. */
  readonly startMs?: number;
  readonly pollMs?: number;
  /** How long the relay's sentinel and hello have, and the rest of `RemoteOptions`. */
  readonly remote?: Omit<RemoteOptions, "sha256"> | undefined;
  /**
   * Told of each client as it is joined to a daemon, before the sessions are attached again: for
   * whoever is to read what the daemon sends from the first record on (`ssh/hosts.ts`, `watch`).
   */
  readonly joined?:
    | ((hostId: string, program: RemoteProgram) => void)
    | undefined;
}

/** Which Node runs the program. */
type Node =
  /**
   * On the machine: its own, on the PATH of a command or of its login shell, or one brought
   * earlier and unpacked. `word` is it as a word of a script there.
   */
  | {
      readonly kind: "machine";
      readonly word: string;
      readonly version: string;
    }
  /** The one the host brings: the archive on this computer, sent and unpacked before it runs. */
  | {
      readonly kind: "brought";
      readonly target: NodeTarget;
      readonly archive: NodeArchive;
      readonly archiveKind: NodeKind;
      readonly local: string;
    };

const DEFAULT_START_MS = 45_000;
const DEFAULT_POLL_MS = 250;
/** What the machine needs room for, when Node is brought: the archive, what it unpacks to, the program. */
const ROOM_NEEDED = 300 * 1024 * 1024;
/** How long a daemon asked to stop has to go before the new one is started anyway. */
const STOP_MS = 10_000;
/** How long a file has to be put over a connection: a machine that stops taking it is not waited on forever. */
const TRANSFER_MS = 15 * 60_000;

/** A path under the program's root on the machine, as a word of a script there: `$HOME` is read there. */
const at = (...parts: string[]): string =>
  `"$HOME/${REMOTE_ROOT_NAME}/${parts.join("/")}"`;

/** How many bytes a file of this computer's is, as a machine without `sha256sum` is asked to compare. */
const sizeOf = (path: string): number => statSync(path).size;

/** The lines after the fence: what the script said, a login banner left out. */
export function afterFence(stdout: string, fence: string): string[] {
  const lines = stdout.split("\n");
  const at = lines.indexOf(fence);
  return at === -1 ? [] : lines.slice(at + 1).filter((line) => line !== "");
}

/** The fence a transfer's answer is read after: a login shell's banner is printed before it. */
const FENCE = "@@yuki@@";

/**
 * Whether `remote` (a shell word) is already a file of this many bytes. Prints the path when it
 * is, and `absent` when it is not: a file of the same size is not written again.
 */
function sameSizeScript(remote: string, bytes: number): string {
  return [
    `printf '%s\\n' ${shellQuote(FENCE)}`,
    `f=${remote}`,
    // `wc` is only asked of a file that is there: a missing one is absent, not an error.
    `if [ -f "$f" ]; then b="$(wc -c < "$f" | tr -d '[:space:]')"; if [ "$b" = ${bytes} ]; then printf '%s\\n' "$f"; exit 0; fi; fi`,
    `printf 'absent\\n'`,
  ].join("\n");
}

/**
 * The script that writes `bytes` to `remote` (a shell word) and checks them before they take the
 * name: a transfer cut short leaves nothing under it. The first line after the fence is the check
 * (`sha256`, or `bytes=` where the machine has no `sha256sum`); the last is the path.
 */
function transferScript(remote: string, bytes: number, sha256: string): string {
  return [
    `printf '%s\\n' ${shellQuote(FENCE)}`,
    `f=${remote}`,
    'd="$(dirname "$f")"',
    'mkdir -p "$d" && chmod 700 "$d" 2>/dev/null',
    `cat > "$f.part" || { rm -f "$f.part"; printf "failed\\n"; exit 1; }`,
    `if command -v sha256sum >/dev/null 2>&1; then s="$(sha256sum "$f.part" | cut -d" " -f1)"; if [ "$s" = "${sha256}" ]; then printf "%s\\n" "$s"; else rm -f "$f.part"; printf "wrong %s\\n" "$s"; exit 1; fi; else b="$(wc -c < "$f.part")"; if [ "$b" = "${bytes}" ]; then printf "bytes=%s\\n" "$b"; else rm -f "$f.part"; printf "wrong bytes=%s\\n" "$b"; exit 1; fi; fi`,
    'mv -f "$f.part" "$f"',
    `printf '%s\\n' "$f"`,
  ].join("\n");
}

/** Stream a bundled LayerFS archive. Only its verified digest enters the SSH command. */
export async function sendLayerPackage(
  link: LinkAccess,
  dir: string,
  digest: string,
): Promise<void> {
  if (!HASH.test(digest)) throw new Error("Invalid LayerFS digest");
  const name = digest + ".tar.gz";
  const path = join(dir, name);
  const bytes = sizeOf(path);
  if (bytes <= 0 || bytes > 2 * 1024 ** 3)
    throw new Error("Invalid LayerFS package size");
  const stream = await link.stream(
    transferScript(at("tools", "layerfs", name), bytes, digest),
  );
  const timer = setTimeout(() => stream.kill(), TRANSFER_MS);
  try {
    await pipeline(createReadStream(path), stream.stdin);
    const result = await stream.done;
    const checked = afterFence(result.stdout, FENCE)[0];
    if (
      result.code !== 0 ||
      (checked !== digest && checked !== "bytes=" + bytes)
    )
      throw new Error("LayerFS transfer failed");
  } finally {
    clearTimeout(timer);
    if (!stream.ended()) stream.kill();
  }
}

/** What a transfer said of itself, read after the fence. */
export interface Transfer {
  code: number;
  stdout: string;
  stderr: string;
  /** The first line after the fence: the check, or why it was not. */
  said: string;
  /** The path the script printed last, when it took the name. */
  path: string;
}

/**
 * Write `bytes` through the connection to `remote`, checking them before they take the name.
 * The caller reads `said`: this does not decide that the transfer went. As with a LayerFS package
 * (`sendLayerPackage`), a machine that stops taking them is not waited on past the connection's
 * `transferMs`: the stream is stopped, and it is a transfer that did not go.
 */
async function writeThrough(
  link: LinkAccess,
  remote: string,
  bytes: Buffer,
  sha256: string,
): Promise<Transfer> {
  const stream = await link.stream(
    transferScript(remote, bytes.length, sha256),
  );
  const timer = setTimeout(() => stream.kill(), link.transferMs ?? TRANSFER_MS);
  try {
    stream.stdin.on("error", () => undefined);
    stream.stdin.end(bytes);
    const run = await stream.done;
    const lines = afterFence(run.stdout, FENCE);
    return {
      code: run.code,
      stdout: run.stdout,
      stderr: run.stderr,
      said: lines[0] ?? "",
      path: lines.length > 1 ? (lines[lines.length - 1] ?? "") : "",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Put `bytes` at `remote` (a shell word on the machine). A file of the same size already there is
 * left as it is and its path is returned: writing it again would only wear the link. Undefined
 * when what arrived was not what was sent, or when the machine stopped taking it (`writeThrough`).
 * Throws only when the connection itself fails.
 */
export async function putBytes(
  link: LinkAccess,
  remote: string,
  bytes: Buffer,
): Promise<string | undefined> {
  const looked = await link.command(sameSizeScript(remote, bytes.length));
  const there = afterFence(looked.stdout, FENCE);
  if (looked.code === 0 && there[0] !== undefined && there[0] !== "absent")
    return there[0];
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const written = await writeThrough(link, remote, bytes, sha256);
  const checked =
    written.said === sha256 || written.said === `bytes=${bytes.length}`;
  if (written.code !== 0 || !checked || written.path === "") return undefined;
  return written.path;
}

/** Whether a word is a content hash, as a build's file is named by. */
const HASH = /^[0-9a-f]{64}$/;

/** What may be a path a machine reported of itself. */
const PATH_OK = /^\/[^\u0000-\u001f\u007f]{0,4095}$/;

export class Deployer {
  readonly #options: DeployOptions;
  /** The sessions the host has on each machine, by host id: every client of a machine shares its map. */
  readonly #sessions = new Map<string, Map<string, RemoteSession>>();

  constructor(options: DeployOptions) {
    this.#options = options;
  }

  sessions(hostId: string): Map<string, RemoteSession> {
    let sessions = this.#sessions.get(hostId);
    if (sessions === undefined) {
      sessions = new Map();
      this.#sessions.set(hostId, sessions);
    }
    return sessions;
  }

  /* ---------------------------------------------------------------- the probe */

  /**
   * What the probe asks beyond what `ssh/hosts.ts` asks of a host for itself (its home, its
   * system, its git), in the same script: the machine's make, its Node, what it has to unpack
   * with, the room it has, and what is there of the program already.
   */
  static readonly PROBE: readonly string[] = [
    `printf 'arch=%s\\n' "$(uname -m 2>/dev/null)"`,
    "libc=unknown",
    "if command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; then libc=musl",
    "elif [ -e /lib/ld-musl-x86_64.so.1 ] || [ -e /lib/ld-musl-aarch64.so.1 ]; then libc=musl",
    `elif g="$(getconf GNU_LIBC_VERSION 2>/dev/null)"; then libc=glibc; printf 'glibc=%s\\n' "\${g#glibc }"`,
    "fi",
    `printf 'libc=%s\\n' "$libc"`,
    `if n="$(command -v node 2>/dev/null)"; then printf 'node=%s\\n' "$n"; printf 'nodeversion=%s\\n' "$(node --version 2>/dev/null)"; else printf 'node=none\\n'; fi`,
    `for t in xz sha256sum setsid tar; do if command -v "$t" >/dev/null 2>&1; then printf 'have=%s\\n' "$t"; fi; done`,
    `printf 'room=%s\\n' "$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $4}')"`,
    `r="$HOME/${REMOTE_ROOT_NAME}"`,
    `if [ -r "$r/run/${AGENT_PID_NAME}" ]; then read -r p s h < "$r/run/${AGENT_PID_NAME}"; if kill -0 "$p" 2>/dev/null; then printf 'daemon=%s %s\\n' "$p" "$h"; else printf 'daemon=stale\\n'; fi; else printf 'daemon=none\\n'; fi`,
    `if [ -S "$r/run/${AGENT_SOCKET_NAME}" ]; then printf 'socket=yes\\n'; else printf 'socket=no\\n'; fi`,
    // What is there of the program's and of Node's, each by what the machine itself says it is: a
    // file's hash where the machine can say it (its size where it cannot), so that one there
    // under its name and not what the name says is found and sent again, not trusted. What a
    // transfer has under way, or cut short left (`*.part`), is not one of them: it is neither read
    // nor taken away here — the probe runs whenever anything asks of the host (a browse, a test),
    // and another computer's Yuki may be writing that file. (`bringUp` takes the left ones away,
    // before this connection puts anything of its own.)
    `for f in "$r/versions"/* "$r/runtimes"/*; do [ -f "$f" ] || continue; n="$(basename "$f")"; case "$n" in *.part) continue;; esac; if command -v sha256sum >/dev/null 2>&1; then printf 'file=%s %s\\n' "$n" "$(sha256sum "$f" | cut -d" " -f1)"; else printf 'file=%s size:%s\\n' "$n" "$(wc -c < "$f")"; fi; done`,
  ];

  /**
   * The login shell's Node, asked of the shell the user logs in to: a script of its own, run only
   * when the command's Node will not do. It is asked as an *interactive* login shell (`-il`), as the
   * remote program asks it (`apps/remote/src/login-env.ts`): a version manager adds itself to the
   * files only that shell reads (`~/.bashrc` after its line for shells that are not interactive,
   * `~/.zshrc`), so a login shell that is not interactive does not have its Node. What such a
   * shell prints as it starts is passed over, to a mark of the probe's own.
   */
  static readonly LOGIN_PROBE: readonly string[] = [
    `printf '%s\\n' ${shellQuote("@@yuki@@")}`,
    `s="\${SHELL:-}"; [ -x "$s" ] || s=/bin/sh`,
    `"$s" -ilc ${shellQuote('printf "%s\\n" @@yuki-node@@; command -v node 2>/dev/null; node --version 2>/dev/null')} 2>/dev/null | { while IFS= read -r line; do [ "$line" = "@@yuki-node@@" ] && break; done; read -r n; read -r v; printf 'login-node=%s\\nlogin-nodeversion=%s\\n' "$n" "$v"; }`,
  ];

  /** The machine as the probe's lines say of it. */
  static machine(lines: readonly string[]): Machine {
    const of = (key: string): string | undefined =>
      lines.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1);
    const nodePath = of("node");
    const [pid, sha256] = (of("daemon") ?? "").split(" ");
    const libc = of("libc");
    const glibc = of("glibc");
    // `file=<name> <what the machine says of it>`: a hash, or `size:<n>`.
    const files = new Map<string, string>();
    for (const line of lines) {
      const read = /^file=(\S+) (size:\d+|[0-9a-f]{64})$/.exec(line);
      if (read !== null) files.set(read[1]!, read[2]!);
    }
    return {
      os: (of("os") ?? "").toLowerCase(),
      arch: of("arch") ?? "",
      libc: libc === "glibc" || libc === "musl" ? libc : "unknown",
      glibc:
        libc === "glibc" && glibc !== undefined && /^\d+\.\d+$/.test(glibc)
          ? glibc
          : null,
      node:
        nodePath !== undefined && nodePath !== "none" && PATH_OK.test(nodePath)
          ? { path: nodePath, version: of("nodeversion") ?? "" }
          : null,
      have: new Set(
        lines
          .filter((line) => line.startsWith("have="))
          .map((line) => line.slice("have=".length)),
      ),
      room: /^\d+$/.test(of("room") ?? "") ? Number(of("room")) * 1024 : null,
      daemon:
        pid !== undefined &&
        /^\d+$/.test(pid) &&
        sha256 !== undefined &&
        HASH.test(sha256)
          ? { pid: Number(pid), sha256 }
          : null,
      socket: of("socket") === "yes",
      files,
    };
  }

  /* ---------------------------------------------------------------- bringing it up */

  /**
   * Bring the program up on the machine and join it, as the stages say. What the machine lacks is
   * `failure`, with no program, never thrown: the connection stands without one. Only the
   * connection going, or a fault of the host's own, throws.
   */
  async bringUp(
    hostId: string,
    link: LinkAccess,
    machine: Machine,
  ): Promise<Deployed> {
    const note = (line: string): void => link.note(line);
    try {
      link.deploying("probing");
      // What a transfer or an unpacking cut short left half-written is taken away. Here, before
      // this connection puts anything of its own: in the probe it fell at any asking of any host
      // (a browse, a test), and took the file out from under a transfer that another computer's
      // Yuki had under way. What cannot be taken away is left: nothing is read from a `.part`.
      await link.command(
        `rm -rf ${at("versions")}/*.part ${at("runtimes")}/*.part 2>/dev/null`,
      );
      const node = await this.#node(machine, link, note);
      const bundle = await this.#options.bundle();
      link.deploying("uploading");
      // Node brought is sent and unpacked before anything runs; what is there under its name is not sent again.
      const runner =
        node.kind === "brought"
          ? await this.#unpack(link, node, machine, note)
          : node;
      const found = machine.daemon;
      let running = found;
      // A daemon there already is asked of itself before anything is put in its place.
      const existing =
        found !== null && machine.socket
          ? await this.#join(hostId, link, runner, found.sha256).catch(
              (error: unknown) => {
                // A pid file names a daemon and its socket is there, but nothing listens on it:
                // both were left behind, by a daemon that died or by a restart of the machine
                // (which may have given the number to another process). Taken away, and this build
                // is started as on a machine that has no daemon.
                if (!(error instanceof RemoteNoDaemon)) throw error;
                return null;
              },
            )
          : null;
      if (found !== null && machine.socket && existing === null) {
        note(
          `a daemon is named there (${found.pid}) but nothing answers on its socket: it was left behind, and is taken away`,
        );
        await link.command(
          `rm -f ${at("run", AGENT_PID_NAME)} ${at("run", AGENT_SOCKET_NAME)}`,
        );
        running = null;
      }
      if (existing !== null && found !== null) {
        if (found.sha256 === bundle.sha256) {
          note(
            `the remote program is running there already (${bundle.sha256.slice(0, 12)})`,
          );
          await this.#joinedAndAttach(hostId, existing);
          return { program: existing, failure: null, update: false };
        }
        const status = await existing.request("daemon.status", {});
        // What a build is kept for: work under way (a turn a session has not ended), or what a
        // session said that no host has read yet. A daemon of a build that says neither is asked
        // of `live` alone: its sessions are kept, whatever is going on in them.
        const open = status.sessions.filter((one) => one.live);
        const working = open.some((one) => one.running !== false);
        const unread = status.sessions.some(
          (one) => !one.live && one.unread === true,
        );
        // Older daemons ignore ifIdle and refuse to stop with a live session.
        // Never force an update from an earlier observation of idleness.
        let deferred = working || unread;
        if (!deferred) {
          try {
            await existing.request("daemon.stop", { ifIdle: true }, 10_000);
          } catch (error) {
            if (
              !(error instanceof RemoteRefusal) ||
              error.remoteCode !== ErrorCode.busy
            ) {
              existing.close();
              throw error;
            }
            deferred = true;
          }
        }
        if (deferred) {
          // Left to finish its work, or to be read: the new build is put beside it, and takes its
          // place when that is done.
          link.deploying("updating");
          await this.#version(
            link,
            machine,
            bundle.relay,
            `${bundle.sha256}.relay.cjs`,
            bundle.relaySha256,
            note,
          );
          await this.#version(
            link,
            machine,
            bundle.program,
            `${bundle.sha256}.cjs`,
            bundle.sha256,
            note,
          );
          note(
            !working && !unread
              ? "the remote program declined an idle-only stop: it is kept and the new build waits for the next connection"
              : working
                ? "the remote program there is another build with work under way: it is kept until that ends, and this build takes its place at the next connection"
                : "the remote program there is another build with what a session said that no host has read yet: it is kept until it is read, and this build takes its place at the next connection",
          );
          await this.#joinedAndAttach(hostId, existing);
          return { program: existing, failure: null, update: true };
        }
        link.deploying("updating");
        note(
          `stopping the remote program there (${found.sha256.slice(0, 12)}) to put this build in its place${open.length === 0 ? "" : `, and letting go ${open.length} ${open.length === 1 ? "session" : "sessions"} ${open.length === 1 ? "that is" : "that are"} only open in it`}`,
        );
        existing.close();
        await this.#gone(link, found.pid, note);
        running = null;
      }
      if (running !== null)
        throw new DeployFailure(
          "Another remote program of Yuki is running on the machine but does not answer, so this one was not started beside it.",
          "Log in to the machine and end the process named in Settings › Logs, then connect again.",
        );
      link.deploying("uploading");
      const relayName = `${bundle.sha256}.relay.cjs`;
      const programName = `${bundle.sha256}.cjs`;
      if (
        isThere(machine, relayName, bundle.relaySha256, sizeOf(bundle.relay)) &&
        isThere(machine, programName, bundle.sha256, sizeOf(bundle.program))
      )
        note(
          `this build (${bundle.sha256.slice(0, 12)}) is on the machine already`,
        );
      await this.#version(
        link,
        machine,
        bundle.relay,
        relayName,
        bundle.relaySha256,
        note,
      );
      await this.#version(
        link,
        machine,
        bundle.program,
        programName,
        bundle.sha256,
        note,
      );
      link.deploying("starting");
      await this.#start(
        link,
        runner,
        at("versions", `${bundle.sha256}.cjs`),
        machine,
      );
      await this.#up(link);
      const program = await this.#join(hostId, link, runner, bundle.sha256);
      note(
        `the remote program is up (${bundle.sha256.slice(0, 12)}) on Node ${program.hello.node}; it keeps ${program.hello.runtimes.join(", ")}`,
      );
      await this.#sweep(link, bundle.sha256, note);
      await this.#joinedAndAttach(hostId, program);
      return { program, failure: null, update: false };
    } catch (error) {
      const failure =
        error instanceof DeployFailure
          ? error.failure
          : error instanceof NodeFailure
            ? { kind: "other" as const, text: error.text, next: error.next }
            : null;
      if (failure === null) {
        // A fault of the host's own, or the connection going: said in the Details, and thrown for the link.
        note(
          `the remote program could not be put there: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
      // The page has the sentence; what was said of it is kept here.
      const said =
        error instanceof DeployFailure || error instanceof NodeFailure
          ? error.said
          : null;
      note(
        `the remote program could not be put there: ${failure.text}${said === null || said === "" ? "" : ` (${said})`}`,
      );
      return { program: null, failure, update: false };
    }
  }

  /** A client joined: whoever reads the daemon is told before the sessions are attached again, so that the first record replayed is read too. */
  async #joinedAndAttach(
    hostId: string,
    program: RemoteProgram,
  ): Promise<void> {
    this.#options.joined?.(hostId, program);
    await program.reattach();
  }

  /** Which Node runs the program: the machine's own when it will do, else the one the host brings. */
  async #node(
    machine: Machine,
    link: LinkAccess,
    note: (line: string) => void,
  ): Promise<Node> {
    if (machine.node !== null && nodeOk(machine.node.version))
      return {
        kind: "machine",
        word: shellQuote(machine.node.path),
        version: machine.node.version,
      };
    if (machine.node !== null)
      note(
        `the Node on the machine's PATH is ${machine.node.version}, too old for the program`,
      );
    // The PATH of the login shell, where a version manager puts its Node.
    const asked = await link.command(Deployer.LOGIN_PROBE.join("\n"));
    const login = afterFence(asked.stdout, "@@yuki@@");
    const path = login
      .find((line) => line.startsWith("login-node="))
      ?.slice("login-node=".length);
    const version =
      login
        .find((line) => line.startsWith("login-nodeversion="))
        ?.slice("login-nodeversion=".length) ?? "";
    if (path !== undefined && PATH_OK.test(path) && nodeOk(version)) {
      note(`Node ${version} is on the login shell's PATH (${path})`);
      return { kind: "machine", word: shellQuote(path), version };
    }
    // The one the host brings: for a machine a build is pinned for.
    const target = targetOf(machine.os, machine.arch, machine.libc);
    if (target === null) {
      if (machine.libc === "musl")
        throw new DeployFailure(
          "The machine runs Linux on musl (as Alpine does), for which Yuki brings no Node.js, so its remote program cannot run there.",
          `Install Node.js ${MIN_NODE} or later on the machine (its own package will do), then connect again; its folders can be walked meanwhile.`,
        );
      throw new DeployFailure(
        `The machine has no Node.js that Yuki can use, and Yuki brings none for ${machine.os === "" ? "its system" : machine.os} on ${machine.arch === "" ? "its processor" : machine.arch}.`,
        `Install Node.js ${MIN_NODE} or later on the machine, then connect again; its folders can be walked meanwhile.`,
      );
    }
    if (
      machine.libc === "glibc" &&
      machine.glibc !== null &&
      !glibcOk(machine.glibc)
    )
      throw new DeployFailure(
        `The machine's C library is glibc ${machine.glibc}, older than the ${MIN_GLIBC} that the Node.js Yuki brings needs.`,
        `Install Node.js ${MIN_NODE} or later on the machine, or update its system, then connect again.`,
      );
    if (!machine.have.has("tar"))
      throw new DeployFailure(
        "The machine has no tar, which Yuki needs to unpack the Node.js it brings.",
        `Install tar on the machine, or Node.js ${MIN_NODE} or later, then connect again.`,
      );
    if (machine.room !== null && machine.room < ROOM_NEEDED)
      throw new DeployFailure(
        "There is not enough room in the home directory on the machine for Node.js and Yuki's remote program.",
        "Free some space in the home directory on the machine, then connect again.",
      );
    const archiveKind: NodeKind = machine.have.has("xz") ? "tar.xz" : "tar.gz";
    note(
      `no Node.js ${MIN_NODE} or later on the machine: bringing nodejs.org's ${archiveKind} build for ${target}`,
    );
    const { path: local, archive } = await obtainNode(
      target,
      archiveKind,
      this.#options.node,
    );
    return { kind: "brought", target, archive, archiveKind, local };
  }

  /**
   * Send the Node brought and unpack it under the program's root; the node to run, once it ran
   * there. It is unpacked beside where it goes and moved into place whole: what is under the
   * directory's name is a Node that answers, or is made one again from the archive.
   */
  async #unpack(
    link: LinkAccess,
    node: Node & { kind: "brought" },
    machine: Machine,
    note: (line: string) => void,
  ): Promise<Node & { kind: "machine" }> {
    const name = `${node.archive.sha256}.${node.archiveKind}`;
    const dir = at("runtimes", `node-${node.archive.sha256}`);
    await this.#sendIfAbsent(
      link,
      node.local,
      at("runtimes", name),
      name,
      node.archive.sha256,
      machine,
      note,
    );
    const flag = node.archiveKind === "tar.xz" ? "-J" : "-z";
    const script = [
      `d=${dir}`,
      `a=${at("runtimes", name)}`,
      // A Node there that does not answer is taken away with what was being unpacked, and made again.
      `if ! "$d/bin/node" --version >/dev/null 2>&1; then rm -rf "$d" "$d.part"; mkdir -p "$d.part" && chmod 700 "$d.part" 2>/dev/null && tar ${flag} -xf "$a" -C "$d.part" --strip-components=1 && [ -x "$d.part/bin/node" ] && mv "$d.part" "$d" || { rm -rf "$d.part"; printf "failed\\n"; exit 1; }; fi`,
      `chmod 700 "$d" 2>/dev/null`,
      `"$d/bin/node" --version`,
    ].join("\n");
    const run = await link.command(script);
    const version = run.stdout.trim().split("\n").at(-1) ?? "";
    if (run.code !== 0 || !/^v\d+\./.test(version)) {
      note(
        `unpacking Node there did not go (${run.code}): ${[run.stdout, run.stderr].join(" ").trim().slice(0, 300)}`,
      );
      throw new DeployFailure(
        "The Node.js Yuki brought could not be unpacked or started on the machine.",
        `Install Node.js ${MIN_NODE} or later on the machine, then connect again.`,
      );
    }
    note(`Node ${version} is unpacked there`);
    return {
      kind: "machine",
      word: at("runtimes", `node-${node.archive.sha256}`, "bin", "node"),
      version,
    };
  }

  /** Put one of the program's files on the machine under `versions/`, unless it is there as what it is named by. */
  #version(
    link: LinkAccess,
    machine: Machine,
    local: string,
    name: string,
    sha256: string,
    note: (line: string) => void,
  ): Promise<void> {
    return this.#sendIfAbsent(
      link,
      local,
      at("versions", name),
      name,
      sha256,
      machine,
      note,
    );
  }

  /**
   * Send a file through the connection unless it is there as what it is named by (what the
   * machine said of it, `isThere`; one there under the name and not what the name says is sent
   * again, over it). The machine checks what arrived before it takes the name: a transfer cut
   * short leaves nothing under the name, and its half-written file is taken away.
   *
   * What the script says is read after a fence: a login shell that prints a line at every command
   * (a cluster's, with a message in its `.bashrc`) is left out of the answer.
   */
  async #sendIfAbsent(
    link: LinkAccess,
    local: string,
    remote: string,
    name: string,
    sha256: string,
    machine: Machine,
    note: (line: string) => void,
  ): Promise<void> {
    const bytes = readFileSync(local);
    if (isThere(machine, name, sha256, bytes.length)) {
      note(`${name} is there already`);
      return;
    }
    if (machine.files.has(name))
      note(
        `${name} is there but not what it is named by (the machine says ${saidOf(machine, name)}): it is sent again`,
      );
    // What arrived is checked where it lay, before it is given the name: wrong, it is taken away.
    // The script's one line that matters is the first after the fence; the path follows it.
    const run = await writeThrough(link, remote, bytes, sha256);
    const said = run.said;
    const checked = said === sha256 || said === `bytes=${bytes.length}`;
    if (run.code !== 0 || !checked) {
      note(
        `sending ${name} did not go (${run.code}): ${[said, run.stderr.trim()].join(" ").trim().slice(0, 300)}`,
      );
      throw new DeployFailure(
        "Yuki's remote program could not be put on the machine, or what arrived was not what was sent.",
        "Check that there is room in the home directory on the machine and that it can be written to, then connect again.",
        said.startsWith("wrong")
          ? `what arrived there was ${said.slice(6)} for ${name}, which is ${sha256}`
          : null,
      );
    }
    note(
      `put ${name} there (${bytes.length} bytes, ${said.startsWith("bytes=") ? "by its size" : "by its hash"})`,
    );
  }

  /** Start the daemon, detached from the connection, with nothing of the SSH session in its environment. */
  async #start(
    link: LinkAccess,
    node: Node & { kind: "machine" },
    program: string,
    machine: Machine,
  ): Promise<void> {
    const args = [
      shellQuote("daemon"),
      shellQuote("--root"),
      at(),
      ...(this.#options.daemonArgs ?? []).map(shellQuote),
    ];
    // Nothing of the SSH session: the login shell's own PATH is captured by the daemon itself.
    const env = [
      "env",
      "-i",
      'HOME="$HOME"',
      'USER="$(id -un)"',
      'LOGNAME="$(id -un)"',
      'SHELL="${SHELL:-}"',
      'PATH="$PATH"',
      "TERM=dumb",
      node.word,
      program,
      ...args,
    ];
    const run = [
      "exec",
      ...(machine.have.has("setsid") ? ['"$(command -v setsid)"'] : []),
      ...env,
      `</dev/null >>${at("logs", "daemon.out")} 2>&1`,
    ];
    const script = [
      `r=${at()}`,
      'mkdir -p "$r/run" "$r/logs" "$r/versions" "$r/runtimes" "$r/worktrees" && chmod 700 "$r" "$r/run" 2>/dev/null',
      `( trap '' HUP; ${run.join(" ")} ) &`,
      `printf 'started\\n'`,
    ].join("\n");
    const started = await link.command(script);
    if (started.code !== 0 || !started.stdout.includes("started")) {
      link.note(
        `the start did not go (${started.code}): ${[started.stdout, started.stderr].join(" ").trim().slice(0, 300)}`,
      );
      throw new DeployFailure(
        "Yuki's remote program could not be started on the machine.",
        "Look at what is kept of the attempt in Settings › Logs, then connect again.",
      );
    }
    link.note(
      `the remote program is started there (${node.version === "" ? "Node " : `Node ${node.version}, `}detached from this connection)`,
    );
  }

  /** Until the daemon's socket is there, or the time is spent; then what the daemon said is kept in the Details, as the failure's step points there. */
  async #up(link: LinkAccess): Promise<void> {
    const end = Date.now() + (this.#options.startMs ?? DEFAULT_START_MS);
    for (;;) {
      const asked = await link.command(
        `if [ -S ${at("run", AGENT_SOCKET_NAME)} ]; then printf 'up\\n'; fi`,
      );
      if (asked.stdout.includes("up")) return;
      if (Date.now() > end) {
        const said = await link
          .command(
            `if [ -r ${at("logs", "daemon.out")} ]; then tail -n 12 ${at("logs", "daemon.out")}; else printf 'the daemon wrote nothing\\n'; fi`,
          )
          .catch(() => null);
        if (said !== null)
          link.note(
            `what the daemon said there (${said.code}): ${said.stdout.trim().slice(0, 600) || said.stderr.trim().slice(0, 300) || "nothing"}`,
          );
        throw new DeployFailure(
          "Yuki's remote program did not come up on the machine in time.",
          "Look at what is kept of the attempt in Settings › Logs, then connect again.",
        );
      }
      await new Promise((resolve) =>
        setTimeout(resolve, this.#options.pollMs ?? DEFAULT_POLL_MS),
      );
    }
  }

  /** Until the daemon of a pid is gone, or the time is spent (it is left to go on its own then). */
  async #gone(
    link: LinkAccess,
    pid: number,
    note: (line: string) => void,
  ): Promise<void> {
    const end = Date.now() + STOP_MS;
    for (;;) {
      const asked = await link.command(
        `if kill -0 ${pid} 2>/dev/null; then printf 'living\\n'; fi`,
      );
      if (!asked.stdout.includes("living")) return;
      if (Date.now() > end) {
        note(
          `the remote program there (pid ${pid}) did not stop in time: the new one is started anyway`,
        );
        return;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, this.#options.pollMs ?? DEFAULT_POLL_MS),
      );
    }
  }

  /** Join the daemon over the connection, expecting the build `sha256`: the relay of that build, on the machine. */
  async #join(
    hostId: string,
    link: LinkAccess,
    node: Node & { kind: "machine" },
    sha256: string,
  ): Promise<RemoteProgram> {
    const script = `exec ${node.word} ${at("versions", `${sha256}.relay.cjs`)} connect --root ${at()}`;
    return await RemoteProgram.open(
      await link.stream(script),
      { sha256, ...(this.#options.remote ?? {}) },
      this.sessions(hostId),
    );
  }

  /** Take away the builds that are neither the one running nor this one. */
  async #sweep(
    link: LinkAccess,
    sha256: string,
    note: (line: string) => void,
  ): Promise<void> {
    const asked = await link.command(
      `read -r p s h < ${at("run", AGENT_PID_NAME)} 2>/dev/null; printf '%s\\n' "$h"`,
    );
    const running = asked.stdout.trim();
    const keep = new Set([sha256, ...(HASH.test(running) ? [running] : [])]);
    const script = `for f in ${at("versions")}/*; do [ -e "$f" ] || continue; n="$(basename "$f")"; case "$n" in ${[...keep].map((one) => `${one}*`).join("|")}) ;; *) rm -f "$f"; printf 'gone %s\\n' "$n";; esac; done`;
    const run = await link.command(script);
    for (const line of run.stdout
      .split("\n")
      .filter((line) => line.startsWith("gone ")))
      note(`took ${line.slice(5)} away, a build no longer run`);
  }
}

/**
 * Resolve the root directory containing `apps/remote/dist` from the `@yuki/host` package root
 * (`apps/host` in a source checkout, or `Contents/Resources/host/runtime` in a packaged app).
 * Prefers the packaged sibling layout (`../apps/remote/dist`) when present, and falls back to
 * the monorepo checkout root (`../..`).
 */
export function remoteBundleRootOf(hostDir: string): string {
  const packaged = resolve(hostDir, "..");
  if (
    existsSync(
      join(packaged, "apps", "remote", "dist", "yuki-remote.meta.json"),
    )
  ) {
    return packaged;
  }
  return resolve(hostDir, "..", "..");
}

/**
 * Where the built program is: `apps/remote/dist`, built by `scripts/remote.mjs` when it is not or
 * when what it is made of is newer. Built once while it goes; a build that did not go is not kept,
 * and the next connection builds again.
 */
export function bundleOf(root: string): () => Promise<RemoteBundle> {
  const dist = join(root, "apps", "remote", "dist");
  let building: Promise<RemoteBundle> | undefined;
  return () => {
    building ??= (async () => {
      const read = (): RemoteBundle | null => {
        try {
          const parsed = JSON.parse(
            readFileSync(join(dist, "yuki-remote.meta.json"), "utf8"),
          ) as {
            file?: unknown;
            sha256?: unknown;
            relay?: { file?: unknown; sha256?: unknown };
          };
          if (
            typeof parsed.file !== "string" ||
            parsed.file.length === 0 ||
            typeof parsed.sha256 !== "string" ||
            parsed.sha256.length === 0 ||
            typeof parsed.relay?.file !== "string" ||
            parsed.relay.file.length === 0 ||
            typeof parsed.relay.sha256 !== "string" ||
            parsed.relay.sha256.length === 0
          ) {
            return null;
          }
          // The build names its files from the checkout's root (or packaged `Resources/host`).
          const program = join(root, parsed.file);
          const relay = join(root, parsed.relay.file);
          if (!statSync(program).isFile() || !statSync(relay).isFile()) {
            return null;
          }
          return {
            program,
            relay,
            sha256: parsed.sha256,
            relaySha256: parsed.relay.sha256,
          };
        } catch {
          return null;
        }
      };
      let bundle = read();
      if (bundle === null || stale(dist, root)) {
        await new Promise<void>((resolve, reject) =>
          execFile(
            process.execPath,
            [join(root, "scripts", "remote.mjs"), "build"],
            { cwd: root, maxBuffer: 16 * 1024 * 1024 },
            (error, _stdout, stderr) =>
              error === null
                ? resolve()
                : reject(
                    new DeployFailure(
                      "Yuki's remote program is not built on this computer and could not be built.",
                      "Look at what is kept of the attempt in Settings › Logs, then connect again.",
                      `the build ended with ${error.message}; its last words: ${stderr.toString().trim().split("\n").at(-1)?.slice(0, 300) ?? "nothing"}`,
                    ),
                  ),
          ),
        );
        bundle = read();
        if (bundle === null)
          throw new DeployFailure(
            "Yuki's remote program could not be built on this computer.",
            "Look at what is kept of the attempt in Settings › Logs, then connect again.",
          );
      }
      return bundle;
    })().catch((error: unknown) => {
      // A build that did not go is kept for no one: its failure's step is to connect again, and
      // that connection is to build again, not to be told of the one before.
      building = undefined;
      throw error;
    });
    return building;
  };
}

/** Whether anything the bundle is made of changed since it was built. */
function stale(dist: string, root: string): boolean {
  let built: number;
  try {
    built = statSync(join(dist, "yuki-remote.cjs")).mtimeMs;
  } catch {
    return true;
  }
  const newest = (dir: string): number => {
    let most = 0;
    let entries;
    try {
      const info = statSync(dir);
      if (info.isFile()) return info.mtimeMs;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) most = Math.max(most, newest(path));
      else if (/\.(ts|mts|cjs|mjs|json|patch)$/.test(entry.name)) {
        try {
          most = Math.max(most, statSync(path).mtimeMs);
        } catch {
          // Gone meanwhile: nothing of it.
        }
      }
    }
    return most;
  };
  for (const part of [
    "apps/remote/src",
    "apps/host/src/mcp",
    "apps/host/src/skills",
    "apps/host/src/pipe",
    "apps/host/src/git.ts",
    "apps/host/src/store.ts",
    "apps/host/src/wire.ts",
    "apps/remote/library-migrations.json",
    ...LIBRARY_MIGRATIONS.map((name) => `apps/host/src/migrations/${name}.sql`),
    "packages/client-wire-proto/src",
    "apps/remote/package.json",
    "patches",
    "pnpm-lock.yaml",
    "packages/runtimes/src",
    "scripts/remote.mjs",
    "packages/browser-engine/package.json",
    "packages/browser-engine/src",
    "packages/reposcan/package.json",
    "packages/reposcan/src",
    "packages/places/src",
    "packages/client-contracts/src",
  ])
    if (newest(join(root, part)) > built) return true;
  return false;
}
