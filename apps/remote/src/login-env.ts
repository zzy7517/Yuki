/*
 * The login shell's environment, as `ssh host cmd` does not give it: a program started over ssh
 * begins with sshd's spare environment (PATH, HOME, SHELL, a few SSH_* variables), not with
 * what the user's `~/.profile`, `~/.bashrc` or `~/.zshrc` set up. The coding CLIs the daemon
 * starts are often installed by nvm, volta or fnm and live on a PATH only the login shell adds;
 * and they are signed in, and pointed at their model, by what those files export
 * (`ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`): started without them, a CLI
 * on a machine so configured says it is not signed in, where the same files make it work at a
 * terminal.
 *
 * Ported from orca (stablyai/orca, MIT, at the commit in `scripts/vendor/ORCA_COMMIT`; its
 * notice is kept whole in `scripts/vendor/orca-LICENSE`):
 * `src/main/startup/shell-environment/login-shell-environment.ts`, `shell-path-probe.ts`,
 * `hydrate-shell-path.ts`, and the allowlist in
 * `orcad/host-runtime/orcad-wsl-host-login-environment.ts`. Changed: written for
 * `child_process` where orca has its own process helpers; the probe's whole session is killed
 * at the deadline, by `/proc`, and not waited for; the PATH is read off the whole
 * environment's capture when that is clean, so one login shell is started and not two; and every
 * variable of the login shell is handed on, where orca's orcad takes those of a list (it asks
 * for its git and its own daemon, which need a few: a coding CLI needs whatever its user set).
 *
 * - the whole environment: `$SHELL -ilc "printf '\\0<START>\\0'; /usr/bin/env -0; printf '\\0<END>\\0"`
 *   (NUL separated, so a value with newlines survives), five seconds, then a fallback to what
 *   the process already has;
 * - the probe's environment carries a marker variable, so an rc file that knows about it can
 *   skip its slow parts (orca's name for the marker is carried too, for an rc file written for it);
 * - merged PATH: the login shell's order first, then what the process had, without repeats;
 * - besides PATH, every variable the login shell has that the process has not, or has
 *   differently, the probe's own markers except: they are the user's own on this machine, and
 *   no list of names would know which of them a CLI is configured by.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";

const START = "__YUKI_LOGIN_SHELL_ENV_START__";
export const END = "__YUKI_LOGIN_SHELL_ENV_END__";
const PATH_DELIMITER = "__YUKI_SHELL_PATH__";
/** orca's name for the same marker: an rc file written for it skips its slow parts for us too. */
const PROBE_MARKER_ENV = ["YUKI_SHELL_PROBE", "ORCA_SHELL_PATH_PROBE"] as const;

type ShellName = "bash" | "zsh" | "sh" | "fish" | "nu" | "csh" | "unknown";

function shellName(shell: string): ShellName {
  const base = shell.split("/").at(-1) ?? "";
  if (base === "bash") {
    return "bash";
  }
  if (base === "zsh") {
    return "zsh";
  }
  if (base === "sh" || base === "dash" || base === "ash") {
    return "sh";
  }
  if (base === "fish") {
    return "fish";
  }
  if (base === "nu") {
    return "nu";
  }
  if (base === "csh" || base === "tcsh") {
    return "csh";
  }
  return "unknown";
}

export function profileShell(env: NodeJS.ProcessEnv = process.env): string {
  const shell = env.SHELL;
  if (typeof shell === "string" && shell !== "") {
    return shell;
  }
  return process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
}

/** The flags and the command that print a whole environment between two NUL-framed markers. */
function environmentProbe(shell: string): {
  args: string[];
  parse: (output: Buffer) => Record<string, string> | null;
} | null {
  const name = shellName(shell);
  if (name === "bash" || name === "zsh" || name === "sh") {
    const command = `printf '\\0${START}\\0'; /usr/bin/env -0 2>/dev/null || env -0; printf '\\0${END}\\0'`;
    // `sh` (dash) has no `-i` that reads a profile: only a login shell there.
    const args = name === "sh" ? ["-lc", command] : ["-ilc", command];
    return { args, parse: parseNulEnvironment };
  }
  if (name === "fish") {
    // fish's `printf` is a builtin; `env -0` is GNU coreutils' only.
    const command = `printf '\\0${START}\\0'; /usr/bin/env -0 2>/dev/null; printf '\\0${END}\\0'`;
    return { args: ["-ilc", command], parse: parseNulEnvironment };
  }
  if (name === "csh") {
    const command = `printf '\\0${START}\\0'; /usr/bin/env | tr '\\n' '\\0'; printf '\\0${END}\\0'`;
    return { args: ["-ilc", command], parse: parseNulEnvironment };
  }
  return null;
}

/** The flags and the command that print PATH alone between two markers. */
function pathProbe(
  shell: string,
): { args: string[]; delimiter: string } | null {
  const name = shellName(shell);
  const command = `printf '%s' '${PATH_DELIMITER}'; printf '%s' "$PATH"; printf '%s' '${PATH_DELIMITER}'`;
  if (name === "bash" || name === "zsh") {
    return { args: ["-ilc", command], delimiter: ":" };
  }
  if (name === "sh") {
    return { args: ["-lc", command], delimiter: ":" };
  }
  if (name === "fish") {
    return {
      args: [
        "-ilc",
        `printf '%s' '${PATH_DELIMITER}'; printf '%s' (string join : $PATH); printf '%s' '${PATH_DELIMITER}'`,
      ],
      delimiter: ":",
    };
  }
  if (name === "nu") {
    return {
      args: [
        "-ilc",
        `print -n '${PATH_DELIMITER}'; print -n ($env.PATH | str join (char esep)); print -n '${PATH_DELIMITER}'`,
      ],
      delimiter: ":",
    };
  }
  return null;
}

function parseNulEnvironment(output: Buffer): Record<string, string> | null {
  const start = output.indexOf(Buffer.from(`\0${START}\0`));
  if (start === -1) {
    return null;
  }
  const end = output.indexOf(
    Buffer.from(`\0${END}\0`),
    start + START.length + 2,
  );
  if (end === -1) {
    return null;
  }
  const body = output.subarray(start + START.length + 2, end).toString("utf8");
  const env: Record<string, string> = {};
  for (const entry of body.split("\0")) {
    const cut = entry.indexOf("=");
    if (cut > 0) {
      env[entry.slice(0, cut)] = entry.slice(cut + 1);
    }
  }
  return Object.keys(env).length > 0 ? env : null;
}

/** ANSI escapes and other control characters a prompt or a banner can leave in captured output. */
function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function parseCapturedPath(stdout: string, delimiter: string): string[] {
  const cleaned = stripAnsi(stdout);
  const first = cleaned.indexOf(PATH_DELIMITER);
  if (first === -1) {
    return [];
  }
  const second = cleaned.indexOf(PATH_DELIMITER, first + PATH_DELIMITER.length);
  if (second === -1) {
    return [];
  }
  const value = cleaned.slice(first + PATH_DELIMITER.length, second).trim();
  if (value === "") {
    return [];
  }
  return [
    ...new Set(
      value
        .split(delimiter)
        .map((part) => part.trim())
        .filter((part) => part !== ""),
    ),
  ];
}

/** Login-shell order wins; what the process already had follows without repeats. */
function mergePathSegments(
  segments: string[],
  current: string | undefined,
  delimiter = ":",
): string {
  const have = (current ?? "").split(delimiter).filter((part) => part !== "");
  const seen = new Set(segments);
  return [...segments, ...have.filter((part) => !seen.has(part))].join(
    delimiter,
  );
}

interface ProbeRun {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly ms: number;
}

/** Every process of a session, by `/proc`: the probe's own, since `detached` made it a session leader. */
function sessionMembers(sid: number): number[] {
  if (!existsSync("/proc/self/stat")) {
    return [];
  }
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) {
      continue;
    }
    // pid, state, ppid, pgrp, session: a parenthesis inside the comm would misalign this, as it would ps.
    const match = /^(\d+) \(.+\) \S (\d+) (\d+) (\d+)/.exec(
      readFileSync(`/proc/${entry}/stat`, "utf8"),
    );
    if (match !== null && (Number(match[4]) === sid || pid === sid)) {
      pids.push(pid);
    }
  }
  return pids;
}

/**
 * Run one probe to its end, or kill it at `timeoutMs`: answered at the deadline, with nothing
 * left of the session. An interactive shell gives each job a process group of its own, and a
 * grandchild holding the pipes would keep `close` from coming until it ended by itself.
 */
function runProbe(
  shell: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ProbeRun> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    let child: ChildProcess;
    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      timedOut = false,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        exitCode,
        signal,
        timedOut,
        ms: Date.now() - startedAt,
      });
    };
    const timer = setTimeout(() => {
      // The whole session, not the group.
      if (child.pid !== undefined) {
        for (const pid of sessionMembers(child.pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      // Answered now: what is left of the session is killed, and not waited for.
      finish(null, "SIGKILL", true);
    }, timeoutMs);
    try {
      child = spawn(shell, args, {
        env,
        // On POSIX a session of its own: an interactive shell cannot take the foreground.
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish(null, null);
      void error;
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("error", () => undefined);
    child.on("error", () => finish(null, null));
    child.on("close", (code, signal) => finish(code, signal));
  });
}

export interface LoginShellCapture {
  readonly status: "captured" | "fallback";
  readonly shell: string;
  readonly ms: number;
  readonly timedOut: boolean;
  /** On a capture: the names the login shell has with another value than the process had, the probe's markers except. Values are never logged. */
  readonly changed: readonly string[];
  /** On a capture: the PATH the login shell reported, in its order. */
  readonly pathSegments: readonly string[];
  /** A sentence about what went wrong, for the log. */
  readonly problem?: string;
  /** What to add to what the process has: PATH reordered, and the variables the login shell set differently. */
  readonly overlay: Record<string, string>;
  /** The whole environment as the login shell has it (never logged, never sent over the wire). */
  readonly env: Record<string, string>;
}

interface CaptureOptions {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly shell?: string;
  readonly marker?: boolean;
}

/** The probe's own two: in its capture, and of no process the daemon starts. */
const MARKS: ReadonlySet<string> = new Set(PROBE_MARKER_ENV);

/**
 * Every variable the login shell has that the process has not, or has differently: a value the
 * login shell leaves empty is left as the process has it. PATH is not here (it is merged apart),
 * nor the probe's markers.
 */
function overlayOf(
  captured: Record<string, string>,
  current: Record<string, string | undefined>,
): Record<string, string> {
  const overlay: Record<string, string> = {};
  for (const [name, value] of Object.entries(captured)) {
    if (name === "PATH" || value === "" || value === current[name]) {
      continue;
    }
    if (MARKS.has(name)) {
      continue;
    }
    overlay[name] = value;
  }
  return overlay;
}

/**
 * The environment to hand a coding CLI on this machine: what the process has, PATH reordered
 * as the login shell has it, and all that the login shell set. With no capture, the process's
 * own.
 */
export async function loginShellEnvironment(
  options: CaptureOptions = {},
): Promise<LoginShellCapture> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const current = { ...(options.env ?? process.env) } as Record<
    string,
    string | undefined
  >;
  const shell = options.shell ?? profileShell(options.env);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(current)) {
    if (value !== undefined) env[name] = value;
  }
  if (options.marker !== false) {
    for (const name of PROBE_MARKER_ENV) env[name] = "1";
  }
  const fallback = (
    problem: string,
    ms = 0,
    timedOut = false,
  ): LoginShellCapture => {
    const have: Record<string, string> = {};
    for (const [name, value] of Object.entries(current)) {
      if (value !== undefined) have[name] = value;
    }
    return {
      status: "fallback",
      shell,
      ms,
      timedOut,
      changed: [],
      pathSegments: [],
      problem,
      overlay: {},
      env: have,
    };
  };
  const probe = environmentProbe(shell);
  if (probe === null) {
    return fallback(`no environment probe for shell ${shell}`);
  }
  const whole = await runProbe(shell, probe.args, env, timeoutMs);
  const parsed = whole.timedOut ? null : probe.parse(whole.stdout);
  if (parsed === null) {
    const stderr =
      stripAnsi(whole.stderr.toString("utf8")).trim().split("\n").at(-1) ?? "";
    return fallback(
      whole.timedOut
        ? `the login shell did not answer within ${timeoutMs} ms`
        : `the login shell answered without the markers (exit ${whole.exitCode ?? "nothing"}${stderr === "" ? "" : `: ${stderr.slice(0, 200)}`})`,
      whole.ms,
      whole.timedOut,
    );
  }
  // PATH: read off the whole capture when it is a clean one, else off a probe of its own.
  let segments = cleanSegments(parsed.PATH);
  let ms = whole.ms;
  let problem: string | undefined;
  if (segments.length === 0) {
    const path = pathProbe(shell);
    const run =
      path === null ? null : await runProbe(shell, path.args, env, timeoutMs);
    segments =
      run === null || run.timedOut
        ? []
        : parseCapturedPath(
            run.stdout.toString("utf8"),
            path?.delimiter ?? ":",
          );
    if (segments.length > 0) {
      ms += run?.ms ?? 0;
    } else {
      problem = "the login shell's PATH was not read";
    }
  }
  const overlay = overlayOf(parsed, current);
  if (segments.length > 0) {
    overlay.PATH = mergePathSegments(segments, current.PATH);
  }
  return {
    status: "captured",
    shell,
    ms,
    timedOut: false,
    changed: Object.keys(parsed)
      .filter((name) => parsed[name] !== current[name] && !MARKS.has(name))
      .sort(),
    pathSegments: segments,
    ...(problem === undefined ? {} : { problem }),
    overlay,
    env: parsed,
  };
}

/** A PATH as segments when nothing but separators and names is in it: a prompt's noise makes it none. */
function cleanSegments(path: string | undefined): string[] {
  if (path === undefined || /[^A-Za-z0-9_./:+@%\-,=^\u0080-￿-]/.test(path)) {
    return [];
  }
  const parts = path.split(":").filter((part) => part !== "");
  return parts.length === 0 ? [] : parts;
}
