/*
 * Running a program on this machine for the daemon: git, a coding CLI's `--version`, a probe.
 * Delegates directly to `@yuki/runtimes/process` (`runBoundedProcess`) so detached process-group
 * cleanup, timeout handling, and stdout/stderr memory bounds stay identical across host and remote.
 */
import { runBoundedProcess } from "@yuki/runtimes/process";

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
export async function runProgram(
  program: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const result = await runBoundedProcess(program, args, options);
  return {
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    tooMuch: result.tooMuch,
    missing: result.missing,
    ms: result.ms,
  };
}
