/** The checkout machine's process boundary. Keep command, environment and success policy at the call site. */
import { execFile, type ExecFileOptions, spawn } from "node:child_process";

type Options = Pick<ExecFileOptions, "env" | "cwd" | "maxBuffer" | "timeout">;

function commandFailure(
  error: Error,
  stdout: string | Buffer,
  stderr: string | Buffer,
): Error {
  return Object.assign(error, { stdout, stderr });
}

function endInput(child: ReturnType<typeof execFile>): void {
  // These commands are non-interactive. A child that already exited can close stdin first.
  child.stdin?.on("error", () => {});
  child.stdin?.end();
}

/** Reject with Node's original exit diagnostics, including stderr and timeout status. */
export async function runCommand(
  command: string,
  args: readonly string[],
  options: Options = {},
): Promise<{ stdout: string; stderr: string }> {
  const result = await new Promise<{ stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = execFile(
        command,
        args,
        { ...options, windowsHide: true, encoding: "utf8" },
        (error, stdout, stderr) => {
          if (error !== null) {
            reject(commandFailure(error, stdout, stderr));
            return;
          }
          resolve({ stdout, stderr });
        },
      );
      endInput(child);
    },
  );
  return result;
}

/** Git index snapshots and blobs can contain arbitrary bytes. */
export async function readCommandBytes(
  command: string,
  args: readonly string[],
  options: Options,
): Promise<Buffer> {
  const result = await new Promise<{ stdout: Buffer; stderr: Buffer }>(
    (resolve, reject) => {
      const child = execFile(
        command,
        args,
        { ...options, windowsHide: true, encoding: "buffer" },
        (error, stdout, stderr) => {
          if (error !== null) {
            reject(commandFailure(error, stdout, stderr));
            return;
          }
          resolve({ stdout, stderr });
        },
      );
      endInput(child);
    },
  );
  return result.stdout;
}

interface StreamOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  expectedSize: number;
  label: string;
}

/** Stream a known-size object. Reject partial and oversized output as well as late subprocesses. */
export async function streamCommandBytes(
  program: string,
  args: readonly string[],
  options: StreamOptions,
  consume: (chunk: Buffer) => void,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const { label, expectedSize, timeoutMs } = options;
    const child = spawn(program, args, {
      env: options.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let bytes = 0;
    let settled = false;
    const err: Buffer[] = [];

    const killChild = (): void => {
      child.stdout.destroy();
      child.stderr.destroy();
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, 250).unref();
    };

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const timer = setTimeout(() => {
      killChild();
      fail(new Error(`${label} timed out after ${String(timeoutMs)} ms`));
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      bytes += chunk.length;
      if (bytes > expectedSize) {
        killChild();
        fail(
          new Error(
            `${label} exceeded expected size (${String(bytes)} > ${String(expectedSize)})`,
          ),
        );
        return;
      }
      try {
        consume(chunk);
      } catch (error) {
        killChild();
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!settled && err.length < 16) {
        err.push(chunk);
      }
    });
    const streamFailed = (error: Error): void => {
      if (settled) {
        return;
      }
      killChild();
      fail(error);
    };
    child.stdout.on("error", streamFailed);
    child.stderr.on("error", streamFailed);
    child.on("error", fail);
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new Error(
            Buffer.concat(err).toString("utf8").trim() ||
              `${label} exited ${String(code)}`,
          ),
        );
        return;
      }
      if (bytes !== expectedSize) {
        reject(
          new Error(
            `${label} size mismatch (${String(bytes)} !== ${String(expectedSize)})`,
          ),
        );
        return;
      }
      resolve();
    });
  });
}
