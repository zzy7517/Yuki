import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";

/** Commands started detached on POSIX have a process group of their own.
 * Windows launches them normally and can only stop the direct child here. */
export function stopProcessGroup(
  child: Pick<ChildProcess, "pid" | "kill">,
  system: Pick<NodeJS.Process, "platform" | "kill"> = process,
): void {
  if (child.pid === undefined) return;
  if (system.platform !== "win32") {
    try {
      system.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // The group might already be gone.
    }
  }
  child.kill("SIGKILL");
}

/**
 * Enumerate every PID belonging to POSIX session `sid` via `/proc/<pid>/stat` (Linux).
 * Interactive login shells place job-control children into separate process groups while keeping
 * them in the detached session (`sid === child.pid`).
 */
export function posixSessionMembers(sid: number, procRoot = "/proc"): number[] {
  if (!existsSync(`${procRoot}/self/stat`)) return [];
  const pids: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  for (const entry of entries) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) continue;
    try {
      // pid, comm, state, ppid, pgrp, session
      const match = /^(\d+) \(.+\) \S (\d+) (\d+) (\d+)/.exec(
        readFileSync(`${procRoot}/${entry}/stat`, "utf8"),
      );
      if (match !== null && (Number(match[4]) === sid || pid === sid)) {
        pids.push(pid);
      }
    } catch {
      // Process exited while scanning /proc.
    }
  }
  return pids;
}

/**
 * Terminate an entire detached POSIX session (`setsid` leader + any jobs it placed into separate
 * process groups), falling back to `stopProcessGroup` so macOS and Windows never leak the leader.
 */
export function stopProcessSession(
  child: Pick<ChildProcess, "pid" | "kill">,
  options: {
    readonly procRoot?: string;
    readonly system?: Pick<NodeJS.Process, "platform" | "kill">;
  } = {},
): void {
  const system = options.system ?? process;
  if (child.pid !== undefined && system.platform !== "win32") {
    for (const pid of posixSessionMembers(child.pid, options.procRoot)) {
      try {
        system.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  stopProcessGroup(child, system);
}

export const DEFAULT_MAX_STDOUT = 1024 * 1024;
export const DEFAULT_MAX_STDERR = 64 * 1024;

export interface SpawnBoundedOptions {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: "ignore" | "pipe" | undefined;
  readonly input?: string | Buffer | undefined;
  /** Maximum stdout bytes captured (default 1 MiB). */
  readonly maxStdout?: number | undefined;
  /** Maximum trailing stderr bytes retained (default 64 KiB). */
  readonly maxStderr?: number | undefined;
  /**
   * Stop the child immediately when stdout exceeds `maxStdout` (default `true`).
   * Long-lived bidirectional streams (`spawnSshStream`) pass `false` so transport traffic past
   * `maxStdout` does not tear down the stream while bounded callers still inspect `tooMuch()`.
   */
  readonly killOnMaxStdout?: boolean | undefined;
  /** Custom termination strategy (defaults to `stopProcessGroup`). */
  readonly stop?: ((child: ChildProcess) => void) | undefined;
}

export interface BoundedProcessOutcome {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: Buffer;
  readonly stderrBytes: Buffer;
  readonly tooMuch: boolean;
  readonly missing: boolean;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly ms: number;
}

export interface BoundedProcessHandle {
  readonly child: ChildProcess;
  readonly stdin: ChildProcess["stdin"];
  readonly stdout: ChildProcess["stdout"];
  readonly stderr: ChildProcess["stderr"];
  readonly done: Promise<BoundedProcessOutcome>;
  ended(): boolean;
  missing(): boolean;
  tooMuch(): boolean;
  kill(): void;
}

export interface RunBoundedOptions extends SpawnBoundedOptions {
  /** Maximum execution time in milliseconds; unbounded when omitted. */
  readonly limitMs?: number | undefined;
  /**
   * Settle the returned promise immediately at `limitMs` after calling `stop(child)` rather than
   * waiting for `"close"`, so leaked grandchildren holding pipes open cannot hang past the deadline.
   */
  readonly settleOnTimeout?: boolean | undefined;
}

export interface BoundedProcessResult extends BoundedProcessOutcome {
  readonly timedOut: boolean;
}

/**
 * Spawn a child process without a shell (`detached` on POSIX so it leads its own session/group
 * with no controlling terminal), bounding captured stdout/stderr in memory.
 */
export function spawnBoundedProcess(
  program: string,
  args: readonly string[],
  options: SpawnBoundedOptions = {},
): BoundedProcessHandle {
  const startedAt = Date.now();
  const maxStdout = options.maxStdout ?? DEFAULT_MAX_STDOUT;
  const maxStderr = options.maxStderr ?? DEFAULT_MAX_STDERR;
  const killOnMaxStdout = options.killOnMaxStdout !== false;
  const stop = options.stop ?? ((proc: ChildProcess) => stopProcessGroup(proc));
  const stdinMode =
    options.stdin ?? (options.input === undefined ? "ignore" : "pipe");

  const child = spawn(program, [...args], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: options.env ?? process.env,
    stdio: [stdinMode, "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let outSize = 0;
  let errSize = 0;
  let notThere = false;
  let overflowed = false;
  let settled = false;
  let errorCode: string | undefined;
  let errorMessage: string | undefined;

  let resolveDone!: (outcome: BoundedProcessOutcome) => void;
  const done = new Promise<BoundedProcessOutcome>((resolve) => {
    resolveDone = resolve;
  });

  const snapshot = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): BoundedProcessOutcome => {
    const stdoutBytes = Buffer.concat(out);
    const stderrBytes = Buffer.concat(err);
    return {
      code,
      signal,
      stdout: stdoutBytes.toString("utf8"),
      stderr: stderrBytes.toString("utf8"),
      stdoutBytes,
      stderrBytes,
      tooMuch: overflowed,
      missing: notThere,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(errorMessage === undefined ? {} : { errorMessage }),
      ms: Date.now() - startedAt,
    };
  };

  const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (settled) return;
    settled = true;
    resolveDone(snapshot(code, signal));
  };

  if (options.input !== undefined) {
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);
  }

  child.stdout?.on("error", () => undefined);
  child.stderr?.on("error", () => undefined);

  child.stdout?.on("data", (chunk: Buffer) => {
    outSize += chunk.length;
    if (outSize <= maxStdout) {
      out.push(chunk);
    } else if (!overflowed) {
      overflowed = true;
      if (killOnMaxStdout) stop(child);
    }
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    // Retain trailing `maxStderr` bytes so verbose progress output never kills a healthy command
    // while preserving trailing fatal diagnostics and bounding memory.
    if (maxStderr <= 0) return;
    err.push(chunk);
    errSize += chunk.length;
    while (errSize > maxStderr && err.length > 0) {
      const overflow = errSize - maxStderr;
      const first = err[0];
      if (first === undefined) break;
      if (first.length <= overflow) {
        err.shift();
        errSize -= first.length;
      } else {
        err[0] = first.subarray(overflow);
        errSize -= overflow;
      }
    }
  });

  child.on("error", (error: NodeJS.ErrnoException) => {
    notThere = true;
    errorCode = error.code ?? "ENOENT";
    errorMessage = error.message;
    finish(null, null);
  });

  child.on("close", (code, signal) => finish(code, signal));

  return {
    child,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    ended: () => settled,
    missing: () => notThere,
    tooMuch: () => overflowed,
    kill: () => stop(child),
  };
}

/**
 * Run a child process to completion with optional execution deadline (`limitMs`), bounded
 * stdout/stderr capture, and whole-group (or whole-session) cleanup on timeout or overflow.
 */
export function runBoundedProcess(
  program: string,
  args: readonly string[],
  options: RunBoundedOptions = {},
): Promise<BoundedProcessResult> {
  const startedAt = Date.now();
  let handle: BoundedProcessHandle;
  try {
    handle = spawnBoundedProcess(program, args, options);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    const empty = Buffer.alloc(0);
    return Promise.resolve({
      code: null,
      signal: null,
      stdout: "",
      stderr: "",
      stdoutBytes: empty,
      stderrBytes: empty,
      timedOut: false,
      tooMuch: false,
      missing: true,
      ...(err?.code === undefined ? {} : { errorCode: err.code }),
      errorMessage: err instanceof Error ? err.message : String(error),
      ms: Date.now() - startedAt,
    });
  }

  return new Promise<BoundedProcessResult>((resolve) => {
    let timedOut = false;
    let settled = false;
    // Partial buffers captured up to timeout in case `settleOnTimeout` resolves before `"close"`.
    const partialOut: Buffer[] = [];
    const partialErr: Buffer[] = [];
    const maxStdout = options.maxStdout ?? DEFAULT_MAX_STDOUT;
    const maxStderr = options.maxStderr ?? DEFAULT_MAX_STDERR;
    let partialOutSize = 0;
    let partialErrSize = 0;
    if (options.settleOnTimeout === true && options.limitMs !== undefined) {
      handle.stdout?.on("data", (chunk: Buffer) => {
        partialOutSize += chunk.length;
        if (partialOutSize <= maxStdout) partialOut.push(chunk);
      });
      handle.stderr?.on("data", (chunk: Buffer) => {
        if (maxStderr <= 0) return;
        partialErr.push(chunk);
        partialErrSize += chunk.length;
        while (partialErrSize > maxStderr && partialErr.length > 0) {
          const overflow = partialErrSize - maxStderr;
          const first = partialErr[0];
          if (first === undefined) break;
          if (first.length <= overflow) {
            partialErr.shift();
            partialErrSize -= first.length;
          } else {
            partialErr[0] = first.subarray(overflow);
            partialErrSize -= overflow;
          }
        }
      });
    }

    const timer =
      options.limitMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            handle.kill();
            if (options.settleOnTimeout === true && !settled) {
              settled = true;
              const stdoutBytes = Buffer.concat(partialOut);
              const stderrBytes = Buffer.concat(partialErr);
              resolve({
                code: null,
                signal: "SIGKILL",
                stdout: stdoutBytes.toString("utf8"),
                stderr: stderrBytes.toString("utf8"),
                stdoutBytes,
                stderrBytes,
                timedOut: true,
                tooMuch: handle.tooMuch(),
                missing: handle.missing(),
                ms: Date.now() - startedAt,
              });
            }
          }, options.limitMs);

    void handle.done.then((outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ...outcome,
        timedOut,
      });
    });
  });
}

export interface ProcessGuard {
  /** Release the guardian without signalling the child (called on normal exit or explicit stop). */
  release(): void;
}

const NOOP_GUARD: ProcessGuard = {
  release() {
    // Nothing to release.
  },
};

const POSIX_GUARD_SCRIPT = [
  'root="$1"',
  'grace_ms="$2"',
  'line=""',
  "IFS= read -r line || true",
  'if [ "$line" = "release" ]; then exit 0; fi',
  'kill -TERM -- "-$root" 2>/dev/null || kill -TERM "$root" 2>/dev/null || true',
  "grace_s=$(( (grace_ms + 999) / 1000 ))",
  'if [ "$grace_s" -lt 1 ]; then grace_s=1; fi',
  "i=0",
  'while [ "$i" -lt "$grace_s" ]; do',
  '  kill -0 -- "-$root" 2>/dev/null || kill -0 "$root" 2>/dev/null || exit 0',
  "  sleep 1",
  "  i=$((i + 1))",
  "done",
  'kill -KILL -- "-$root" 2>/dev/null || true',
  'kill -KILL "$root" 2>/dev/null || true',
].join("\n");

/**
 * Guard a detached POSIX process group against parent SIGKILL/OOM.
 * Mirrors OAR's host-exit guardian: a detached `/bin/sh` watches stdin EOF;
 * if the parent dies before calling `release()`, the guardian terminates the
 * child's process group with SIGTERM followed by SIGKILL.
 */
export function guardProcessGroup(
  child: Pick<ChildProcess, "pid">,
  options: { readonly graceMs?: number } = {},
): ProcessGuard {
  if (process.platform === "win32" || child.pid === undefined) {
    return NOOP_GUARD;
  }
  const graceMs = Math.max(0, Math.trunc(options.graceMs ?? 2_000));
  let guardian: ChildProcess;
  try {
    guardian = spawn(
      "/bin/sh",
      [
        "-c",
        POSIX_GUARD_SCRIPT,
        "yuki-process-guard",
        String(child.pid),
        String(graceMs),
      ],
      {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      },
    );
  } catch {
    return NOOP_GUARD;
  }
  guardian.unref();
  guardian.stdin?.on("error", () => undefined);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        guardian.stdin?.end("release\n");
      } catch {
        // Guardian already gone.
      }
    },
  };
}
