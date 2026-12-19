/*
 * Trusted verification check runner shared by the host (for primary-machine workspaces) and the
 * remote daemon (`apps/remote`, for SSH-host workspaces).
 *
 * Runs a user-configured project check command inside a verified workspace directory with
 * repository-pointing GIT_* variables stripped (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, ...),
 * non-interactive git prompts (`GIT_TERMINAL_PROMPT=0`), `CI=1` unless already set, bounded runtime
 * and output ceiling, process-group termination on timeout, and redacted output summaries so raw
 * secrets never cross SSH or enter SQLite.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  MAX_CHECK_COMMAND_LENGTH,
  MAX_CHECK_TIMEOUT_MS,
} from "@eta/client-contracts";

/** Strip repository-pointing git variables while keeping user locale/UTF-8 environment intact. */
const REPO_GIT_VARS =
  /^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE|GIT_PREFIX)$/;

/** Rolling tail buffer per stream (64 KiB) and total runaway output ceiling (64 MiB). */
const STREAM_TAIL_BYTES = 64 * 1024;
const TOTAL_OUTPUT_CEILING_BYTES = 64 * 1024 * 1024;
export const MAX_VERIFICATION_SUMMARY_CHARS = 600;
const MAX_SUMMARY_LINES = 12;

export interface CheckRunInput {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs?: number | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Optional ceiling override for unit tests. */
  readonly maxTotalBytes?: number | undefined;
}

export interface CheckRunResult {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly tooMuch: boolean;
  readonly missing: boolean;
  readonly workspaceMissing: boolean;
  readonly ms: number;
  readonly summary: string;
}

class TailBuffer {
  #chunks: Buffer[] = [];
  #bytes = 0;
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.#limit) {
      const sliced = Buffer.from(chunk.subarray(chunk.length - this.#limit));
      this.#chunks = [sliced];
      this.#bytes = sliced.length;
      return;
    }
    this.#chunks.push(chunk);
    this.#bytes += chunk.length;
    while (this.#bytes > this.#limit && this.#chunks.length > 0) {
      const head = this.#chunks[0];
      if (!head) break;
      const excess = this.#bytes - this.#limit;
      if (head.length <= excess) {
        this.#chunks.shift();
        this.#bytes -= head.length;
      } else {
        this.#chunks[0] = head.subarray(excess);
        this.#bytes -= excess;
      }
    }
  }

  toString(): string {
    return Buffer.concat(this.#chunks).toString("utf8");
  }
}

export function cleanCheckEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!REPO_GIT_VARS.test(key)) out[key] = value;
  }
  return {
    ...out,
    CI: out.CI ?? "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

const ANSI_ESCAPE =
  // eslint-disable-next-line no-control-regex
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;

const CONTROL_CHARS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Strip terminal escape codes, redact common credentials/tokens/private keys, and keep a concise
 * tail summary suitable for task verification records.
 */
export function sanitizeVerificationText(
  raw: string,
  maxChars = MAX_VERIFICATION_SUMMARY_CHARS,
): string {
  const cleaned = raw
    .replace(ANSI_ESCAPE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(CONTROL_CHARS, "")
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@")
    .replace(
      /\b(Authorization\s*:\s*)(?:Bearer|Basic|Token)\s+[^\s"',;]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [REDACTED]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
      "[REDACTED]",
    )
    .replace(
      /\b([A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|password|passwd|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)(\s*[:=]\s*["']?)([^\s"',;}{]+)/gi,
      "$1$2[REDACTED]",
    );

  const lines = cleaned
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return "";

  const tail = lines.slice(-MAX_SUMMARY_LINES).join("\n");
  if (tail.length <= maxChars) return tail;
  return `…${tail.slice(tail.length - Math.max(1, maxChars - 1))}`;
}

export function summarizeCheckOutput(
  stdout: string,
  stderr: string,
  failed: boolean,
  maxChars = MAX_VERIFICATION_SUMMARY_CHARS,
): string {
  const combined = failed
    ? [stdout, stderr].filter((part) => part.trim().length > 0).join("\n")
    : [stderr, stdout].filter((part) => part.trim().length > 0).join("\n");
  return sanitizeVerificationText(combined, maxChars);
}

export async function runVerificationCheck(
  input: CheckRunInput,
): Promise<CheckRunResult> {
  const command = input.command.trim();
  if (command.length === 0 || command.length > MAX_CHECK_COMMAND_LENGTH) {
    return {
      code: null,
      timedOut: false,
      tooMuch: false,
      missing: false,
      workspaceMissing: false,
      ms: 0,
      summary: "Invalid verification check command.",
    };
  }

  const info = await stat(input.cwd).catch(() => null);
  if (!info || !info.isDirectory()) {
    return {
      code: null,
      timedOut: false,
      tooMuch: false,
      missing: false,
      workspaceMissing: true,
      ms: 0,
      summary: "The task workspace directory does not exist.",
    };
  }

  const timeoutMs = Math.min(
    Math.max(input.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, 500),
    MAX_CHECK_TIMEOUT_MS,
  );
  const maxTotalBytes = input.maxTotalBytes ?? TOTAL_OUTPUT_CEILING_BYTES;
  const env = cleanCheckEnv(input.env ?? process.env);

  return await new Promise<CheckRunResult>((resolve) => {
    const startedAt = Date.now();
    const out = new TailBuffer(STREAM_TAIL_BYTES);
    const err = new TailBuffer(STREAM_TAIL_BYTES);
    let totalBytes = 0;
    let timedOut = false;
    let tooMuch = false;
    let spawnMissing = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcess;

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      const missing = spawnMissing || (!timedOut && !tooMuch && code === 127);
      const failed =
        timedOut || tooMuch || missing || code === null || code !== 0;
      const summary = summarizeCheckOutput(
        out.toString(),
        err.toString(),
        failed,
      );
      resolve({
        code,
        timedOut,
        tooMuch,
        missing,
        workspaceMissing: false,
        ms: Date.now() - startedAt,
        summary,
      });
    };

    const stopGroup = (): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        return;
      }
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      killTimer = setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, 1_500);
      killTimer.unref();
    };

    const program =
      process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "sh";
    const args =
      process.platform === "win32"
        ? ["/d", "/s", "/c", command]
        : ["-c", command];

    try {
      child = spawn(program, args, {
        cwd: input.cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch {
      spawnMissing = true;
      finish(null);
      return;
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      out.push(chunk);
      if (totalBytes > maxTotalBytes && !tooMuch) {
        tooMuch = true;
        stopGroup();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      err.push(chunk);
      if (totalBytes > maxTotalBytes && !tooMuch) {
        tooMuch = true;
        stopGroup();
      }
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      stopGroup();
    }, timeoutMs);

    child.once("error", () => {
      spawnMissing = true;
      finish(null);
    });
    child.once("close", (code) => {
      finish(code);
    });
  });
}
