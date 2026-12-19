import type { ChildProcess } from "node:child_process";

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
