import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  posixSessionMembers,
  runBoundedProcess,
  spawnBoundedProcess,
  stopProcessGroup,
  stopProcessSession,
} from "../src/process";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("stopProcessGroup and stopProcessSession", () => {
  it("stops the POSIX group and only falls back to the child when the group is unavailable", () => {
    const child = { pid: 42, kill: vi.fn(() => true) };
    const kill = vi.fn((): true => true);
    stopProcessGroup(child, { platform: "linux", kill });
    expect(kill).toHaveBeenCalledWith(-42, "SIGKILL");
    expect(child.kill).not.toHaveBeenCalled();
    kill.mockImplementationOnce(() => {
      throw new Error("no group");
    });
    stopProcessGroup(child, { platform: "darwin", kill });
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("does not use a process group on Windows or signal a child without a pid", () => {
    const child = { pid: 42, kill: vi.fn(() => true) };
    const kill = vi.fn((): true => true);
    stopProcessGroup({ ...child, pid: undefined }, { platform: "linux", kill });
    expect(child.kill).not.toHaveBeenCalled();
    stopProcessGroup(child, { platform: "win32", kill });
    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("kills every POSIX session member from /proc and still kills the process group when /proc is absent (macOS)", () => {
    const procRoot = mkdtempSync(join(tmpdir(), "yuki-fake-proc-"));
    dirs.push(procRoot);
    mkdirSync(join(procRoot, "self"));
    writeFileSync(join(procRoot, "self", "stat"), "100 (node) S 1 100 100\n");
    // Session leader 500 + job in another process group 505 + unrelated process 600.
    mkdirSync(join(procRoot, "500"));
    writeFileSync(join(procRoot, "500", "stat"), "500 (zsh) S 100 500 500\n");
    mkdirSync(join(procRoot, "505"));
    writeFileSync(join(procRoot, "505", "stat"), "505 (sleep) S 500 505 500\n");
    mkdirSync(join(procRoot, "600"));
    writeFileSync(join(procRoot, "600", "stat"), "600 (other) S 1 600 600\n");

    expect(posixSessionMembers(500, procRoot)).toEqual([500, 505]);

    const child = { pid: 500, kill: vi.fn(() => true) };
    const linuxKill = vi.fn((): true => true);
    stopProcessSession(child, {
      procRoot,
      system: { platform: "linux", kill: linuxKill },
    });
    expect(linuxKill).toHaveBeenCalledWith(500, "SIGKILL");
    expect(linuxKill).toHaveBeenCalledWith(505, "SIGKILL");
    expect(linuxKill).toHaveBeenCalledWith(-500, "SIGKILL");
    expect(linuxKill).not.toHaveBeenCalledWith(600, "SIGKILL");

    // On macOS (/proc absent), stopProcessSession still terminates the detached process group.
    const darwinKill = vi.fn((): true => true);
    stopProcessSession(child, {
      procRoot: join(procRoot, "no-proc"),
      system: { platform: "darwin", kill: darwinKill },
    });
    expect(darwinKill).toHaveBeenCalledWith(-500, "SIGKILL");
  });
});

describe("spawnBoundedProcess and runBoundedProcess", () => {
  it("forwards stdin, caps stdout/stderr, and distinguishes missing binaries", async () => {
    const ok = await runBoundedProcess(
      process.execPath,
      [
        "-e",
        String.raw`process.stdin.on('data', (d) => process.stdout.write(d.toString().toUpperCase())); process.stderr.write('noise\n'.repeat(100) + 'TAIL_ERR');`,
      ],
      {
        input: "hello",
        maxStderr: 64,
        limitMs: 10_000,
      },
    );
    expect(ok.code).toBe(0);
    expect(ok.stdout).toBe("HELLO");
    expect(ok.timedOut).toBe(false);
    expect(ok.tooMuch).toBe(false);
    expect(ok.missing).toBe(false);
    expect(ok.stderrBytes.length).toBeLessThanOrEqual(64);
    expect(ok.stderr).toContain("TAIL_ERR");

    const missing = await runBoundedProcess(
      "/nonexistent/yuki-no-such-binary-xyz",
      [],
    );
    expect(missing.missing).toBe(true);
    expect(missing.errorCode).toBe("ENOENT");
    expect(missing.code).toBeNull();
  });

  it("limits probes requiring complete stderr while preserving bounded trailing diagnostics", async () => {
    const result = await runBoundedProcess(
      process.execPath,
      ["-e", "process.stderr.write('x'.repeat(2048) + 'tail')"],
      { maxStderr: 80, killOnMaxStderr: true, limitMs: 5_000 },
    );
    expect(result.tooMuch).toBe(true);
    expect(result.stderrBytes.length).toBeLessThanOrEqual(80);
    expect(result.stderr.endsWith("tail")).toBe(true);
  });

  it("supports killOnMaxStdout=false for streaming handles while still flagging tooMuch()", async () => {
    const handle = spawnBoundedProcess(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(2048));"],
      {
        maxStdout: 256,
        killOnMaxStdout: false,
      },
    );
    const outcome = await handle.done;
    expect(outcome.code).toBe(0);
    expect(handle.tooMuch()).toBe(true);
    expect(outcome.tooMuch).toBe(true);
    expect(outcome.stdoutBytes.length).toBeLessThanOrEqual(256);
  });

  it("kills the process group on timeout and settles immediately when settleOnTimeout is enabled", async () => {
    const started = Date.now();
    const res = await runBoundedProcess(
      process.execPath,
      [
        "-e",
        "process.stdout.write('partial'); setInterval(() => undefined, 1000);",
      ],
      {
        limitMs: 120,
        settleOnTimeout: true,
        stop: (child) => {
          stopProcessSession(child);
        },
      },
    );
    expect(res.timedOut).toBe(true);
    expect(res.code).toBeNull();
    expect(res.signal).toBe("SIGKILL");
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
