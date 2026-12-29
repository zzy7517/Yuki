/**
 * Production Linux x64 PTY backend backed by compiled Blood `yuki-server pty-serve`.
 *
 * Speaks NDJSON over stdin/stdout with base64-encoded raw byte chunks so arbitrary control
 * characters and multi-byte UTF-8 sequences split across kernel PTY reads decode losslessly.
 * Process-group & session-member reaping (Postmortems 141 & 146) runs natively in Blood.
 */
import { ptyStep } from "@yuki/native";
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import process from "node:process";
import type { LivePty, OpenPty } from "./pty";

const repoRootDir = resolvePath(import.meta.dirname, "..", "..", "..", "..");
const defaultBloodServerBin = join(
  repoRootDir,
  "native",
  "server",
  "dist",
  process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
);

const KILL_ESCALATION_MS = 3000;
const WRITE_CHUNK_BYTES = 32_768;

export interface BloodPtyOptions {
  /** Explicit path to the compiled `yuki-server` native binary. */
  readonly bin?: string | undefined;
}

/** Blood `pty-serve` is currently verified on Linux x64; macOS/Windows preserve fallback. */
export function bloodPtySupported(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return platform === "linux" && arch === "x64";
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

/** Resolves the compiled `yuki-server` binary when supported on this platform and present on disk. */
export function resolveBloodPtyBinary(explicit?: string): string | null {
  if (!bloodPtySupported()) {
    return null;
  }
  const candidate =
    nonEmpty(explicit) ??
    nonEmpty(process.env.YUKI_BLOOD_SERVER_BIN) ??
    nonEmpty(process.env.YUKI_TEST_SERVER_BIN) ??
    defaultBloodServerBin;
  return existsSync(candidate) ? resolvePath(candidate) : null;
}

function readStringField(target: object, key: string): string | undefined {
  const value: unknown = Reflect.get(target, key);
  return typeof value === "string" ? value : undefined;
}

function readNullableNumberField(target: object, key: string): number | null {
  const value: unknown = Reflect.get(target, key);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Opens one interactive PTY through the compiled Blood `yuki-server pty-serve` helper. */
export function openBloodPty(
  input: OpenPty,
  options?: BloodPtyOptions,
): LivePty {
  const bin = resolveBloodPtyBinary(options?.bin);
  if (bin === null) {
    throw new Error(
      `Blood PTY binary not available on ${process.platform}/${process.arch} (checked YUKI_BLOOD_SERVER_BIN, YUKI_TEST_SERVER_BIN, and ${defaultBloodServerBin})`,
    );
  }
  if (input.file.includes("/")) {
    try {
      accessSync(resolvePath(input.cwd, input.file), constants.X_OK);
    } catch {
      queueMicrotask(() => {
        input.onData(`could not start ${input.file}\r\n`);
        input.onExit(127);
      });
      return {
        write: () => {},
        resize: () => {},
        kill: () => {},
      };
    }
  }

  // Pass ONLY the caller's sanitized terminal environment; `yuki-server` depends solely on libc.so.6.
  const childEnv: Record<string, string> = {
    ...input.env,
    TERM: input.env.TERM ?? "xterm-256color",
  };
  const proc = spawn(bin, ["pty-serve"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv,
  });

  const state = new Uint32Array([0, 0, input.cols, input.rows]);
  const decoder = new TextDecoder("utf-8");
  let spawned = false;
  let spawnFailed = false;
  let lineBuffer = "";

  const deliverExit = (code: number | null): void => {
    const alreadyExited = state[1] === 1;
    const statusArg = code === null ? 0 : code >>> 0;
    const result = ptyStep(state, 3, statusArg, 0);
    if (!alreadyExited) {
      const tail = decoder.decode();
      if (tail !== "") {
        input.onData(tail);
      }
      input.onExit(code === null ? null : result);
    }
  };

  const sendJson = (payload: Record<string, unknown>): void => {
    if (proc.stdin.destroyed || proc.stdin.writableEnded) {
      return;
    }
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Child already exited; close/exit listeners settle state.
    }
  };

  proc.stdin.on("error", () => {
    // Expected EPIPE if the PTY exits concurrently with a write/close.
  });
  proc.stderr.resume();

  const handleLine = (line: string): void => {
    if (line.trim() === "") {
      return;
    }
    let parsed: unknown = undefined;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) {
      return;
    }
    const type = readStringField(parsed, "type");
    if (type === "spawned") {
      spawned = true;
      return;
    }
    if (type === "data") {
      const b64 = readStringField(parsed, "b64");
      if (b64 !== undefined && b64 !== "") {
        const text = decoder.decode(Buffer.from(b64, "base64"), {
          stream: true,
        });
        if (text !== "") {
          input.onData(text);
        }
      }
      return;
    }
    if (type === "error") {
      if (!spawned && !spawnFailed) {
        // The helper waits for a new frame after a framing error. Host only sends one spawn.
        spawnFailed = true;
        proc.stdin.end();
        input.onData(`could not start ${input.file}\r\n`);
      }
      return;
    }
    if (type === "exit") {
      deliverExit(readNullableNumberField(parsed, "code"));
    }
  };

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    lineBuffer += chunk;
    for (;;) {
      const nl = lineBuffer.indexOf("\n");
      if (nl === -1) {
        break;
      }
      const line = lineBuffer.slice(0, nl);
      lineBuffer = lineBuffer.slice(nl + 1);
      handleLine(line);
    }
  });

  proc.once("error", () => {
    if (!spawned) {
      input.onData(`could not start ${input.file}\r\n`);
    }
    deliverExit(127);
  });

  proc.once("close", () => {
    if (lineBuffer !== "") {
      const tailLine = lineBuffer;
      lineBuffer = "";
      handleLine(tailLine);
    }
    deliverExit(spawnFailed ? 127 : null);
  });

  sendJson({
    op: "spawn",
    file: input.file,
    args: input.args,
    cwd: input.cwd,
    cols: input.cols,
    rows: input.rows,
  });

  return {
    write(data) {
      if (data !== "" && ptyStep(state, 0) === 0) {
        const raw = Buffer.from(data, "utf8");
        for (let offset = 0; offset < raw.length; offset += WRITE_CHUNK_BYTES) {
          const slice = raw.subarray(offset, offset + WRITE_CHUNK_BYTES);
          sendJson({ op: "write", b64: slice.toString("base64") });
        }
      }
    },
    resize(cols, rows) {
      if (ptyStep(state, 1, cols, rows) === 0) {
        sendJson({ op: "resize", cols, rows });
      }
    },
    kill() {
      if (ptyStep(state, 2) === 0) {
        sendJson({ op: "close" });
        if (!proc.stdin.destroyed && !proc.stdin.writableEnded) {
          proc.stdin.end();
        }
        const guard = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // Already gone.
            }
          }
        }, KILL_ESCALATION_MS);
        guard.unref();
        proc.once("exit", () => {
          clearTimeout(guard);
        });
      }
    },
  };
}
