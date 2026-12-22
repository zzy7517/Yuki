import { spawn, type ChildProcess } from "node:child_process";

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
