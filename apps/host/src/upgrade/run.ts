/*
 * Running the programs an update is made of (git, pnpm, node) from the host: each to its end or
 * to its time, killed when the host is stopping, and with what it says read line by line for the
 * upgrade's log.
 */
import { type ChildProcess, spawn } from "node:child_process";

/** How a program ended. One that had its time or was stopped ends with its signal's code and `ended` saying which. */
export interface CommandEnd {
  code: number;
  /** `"timeout"` when it was killed for running past its time, `"stopped"` when the host is going away. */
  ended?: "timeout" | "stopped";
}

export interface CommandOptions {
  cwd: string;
  ms: number;
  env?: NodeJS.ProcessEnv | undefined;
  /** When it is aborted the program is stopped and the promise ends. */
  signal?: AbortSignal | undefined;
  /** A line the program said, as it said it. */
  line?: ((line: string, stream: "out" | "err") => void) | undefined;
  /**
   * A shell stands between, for a program that is one only a shell can run (a `.cmd` on
   * Windows). The words are quoted for it; one a shell would read beyond that is refused.
   */
  shell?: boolean | undefined;
}

/**
 * A word for a shell: as it is when it has nothing a shell reads, in quotes when it has only
 * spaces; refused otherwise, since what it would run is not what was meant.
 */
export function shellWord(word: string): string {
  if (!/[\s"&|<>^%`()!$;?*\[\]{}]/u.test(word)) {
    return word;
  }
  if (!/["&|<>^%`()!$;?*\[\]{}\r\n]/u.test(word)) {
    return `"${word}"`;
  }
  throw new Error(
    `cannot be given to the shell as meant: ${JSON.stringify(word)}; run pnpm by its full path`,
  );
}

/** Reads a stream line by line; what is left at the end is a line too. */
function lines(
  stream: NodeJS.ReadableStream,
  which: "out" | "err",
  give: (line: string, stream: "out" | "err") => void,
): void {
  let held = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    held += chunk;
    const parts = held.split(/\r?\n/u);
    held = parts.pop() ?? "";
    for (const part of parts) {
      if (part.trim() !== "") give(part.slice(0, 400), which);
    }
  });
  stream.on("end", () => {
    if (held.trim() !== "") {
      give(held.slice(0, 400), which);
    }
  });
}

/**
 * Runs `program` with `args` and resolves with how it ended: a child of this process, with
 * nothing of a terminal, killed when it runs past `ms` or when `signal` is aborted (which never
 * rejects: the caller reads `ended`).
 */
export function command(
  program: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<CommandEnd> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted === true) {
      resolve({ code: 1, ended: "stopped" });
      return;
    }
    let sent = args;
    if (options.shell === true) {
      try {
        sent = args.map(shellWord);
      } catch (error) {
        reject(error);
        return;
      }
    }
    const child: ChildProcess = spawn(program, sent, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: options.shell === true,
    });
    let ended: CommandEnd["ended"];
    const stop = (why: "timeout" | "stopped"): void => {
      ended = why;
      if (process.platform === "win32") {
        // There a signal ends the program alone, not what it started: the whole tree goes.
        if (child.pid !== undefined) {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        }
        return;
      }
      child.kill("SIGTERM");
      // One that does not hear a term is ended all the same, a little later.
      setTimeout(() => {
        child.kill("SIGKILL");
      }, 5000).unref();
    };
    const timer = setTimeout(() => {
      stop("timeout");
    }, options.ms);
    const aborted = (): void => {
      stop("stopped");
    };
    options.signal?.addEventListener("abort", aborted, { once: true });
    if (options.line !== undefined) {
      lines(child.stdout!, "out", options.line);
      lines(child.stderr!, "err", options.line);
    }
    child.once("error", () => {
      // No such program: it ended before it began.
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", aborted);
      resolve({ code: 127, ...(ended === undefined ? {} : { ended }) });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", aborted);
      resolve({
        code: code ?? (signal === null ? 1 : 128),
        ...(ended === undefined ? {} : { ended }),
      });
    });
  });
}
