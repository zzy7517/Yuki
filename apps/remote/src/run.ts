/*
 * Running a program on this machine for the daemon: git, a coding CLI's `--version`, a probe.
 * Started with an argument array and no shell, in a session of its own with no terminal, in a
 * process group that is stopped whole when its time runs out or it says more than it may, and
 * with what it may say bounded. (The host runs `ssh` and `git` the same way: `ssh/run.ts`,
 * `git.ts`.)
 */
import { stopProcessGroup } from "@yuki/runtimes/process";
import { spawn, type ChildProcess } from "node:child_process";

export interface RunOptions {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** How long it has; none when left out. */
  readonly limitMs?: number | undefined;
  readonly maxStdout?: number | undefined;
  readonly maxStderr?: number | undefined;
  readonly input?: string | Buffer | undefined;
}

export interface RunResult {
  /** Its exit status; null when it was stopped or could not start. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** Stdout exceeded `maxStdout` and the process was stopped. */
  readonly tooMuch: boolean;
  /** There is no such program. */
  readonly missing: boolean;
  readonly ms: number;
}

/** ssh's own failure status is 255; a program that never ran is told apart by `missing`. */
export function runProgram(
  program: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const maxStdout = options.maxStdout ?? 1024 * 1024;
    const maxStderr = options.maxStderr ?? 64 * 1024;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outSize = 0;
    let errSize = 0;
    let notThere = false;
    let timedOut = false;
    let tooMuch = false;
    let done = false;
    let child: ChildProcess;
    const settle = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
        tooMuch,
        missing: notThere,
        ms: Date.now() - startedAt,
      });
    };
    try {
      child = spawn(program, [...args], {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env ?? process.env,
        stdio: [
          options.input === undefined ? "ignore" : "pipe",
          "pipe",
          "pipe",
        ],
        // On POSIX a session of its own: no terminal, and a process group a stop takes whole.
        detached: process.platform !== "win32",
      });
    } catch {
      settle(null);
      return;
    }
    if (options.input !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      outSize += chunk.length;
      if (outSize <= maxStdout) out.push(chunk);
      else if (!tooMuch) {
        tooMuch = true;
        stopProcessGroup(child);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      // Keep only the trailing `maxStderr` bytes of stderr so verbose progress/ref output
      // never kills a healthy command while preserving trailing fatal errors and bounding memory.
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
    const timer =
      options.limitMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            stopProcessGroup(child);
          }, options.limitMs);
    // A program that is not there is said by an error and no code; the run ends as it is.
    child.on("error", () => {
      notThere = true;
      settle(null);
    });
    child.on("close", (code) => settle(code));
  });
}
