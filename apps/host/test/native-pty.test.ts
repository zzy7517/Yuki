import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { expect, it } from "vitest";
import { findShell, shellProbe } from "../src/terminal/shell";
import { openPty, ptyBackend } from "../src/terminal/pty";

it.runIf(process.platform !== "win32")(
  "drains native PTY output before signal exit",
  async () => {
    expect(ptyBackend()).toBe(true);
    const cwd = mkdtempSync(join(tmpdir(), "yuki-native-pty-"));
    const exit = Promise.withResolvers<number | null>();
    let text = "";
    try {
      const terminal = openPty({
        file: "/bin/sh",
        args: [
          "-c",
          String.raw`stty size; head -c 131072 /dev/zero | tr "\000" x; printf 尾; kill -TERM $$`,
        ],
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: cwd },
        cols: 119,
        rows: 32,
        onData: (data) => {
          text += data;
        },
        onExit: exit.resolve,
      });
      try {
        expect(await exit.promise).toBe(143);
        expect(text).toBe(`32 119\r\n${"x".repeat(131_072)}尾`);
      } finally {
        terminal.kill();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it.runIf(process.platform === "win32")(
  "runs a Windows console through ConPTY",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "yuki-conpty-"));
    const exit = Promise.withResolvers<number | null>();
    let text = "";
    try {
      const shell = findShell(
        shellProbe({
          ComSpec: process.env.ComSpec,
          SystemRoot: process.env.SystemRoot,
          USERPROFILE: cwd,
        }),
      );
      const terminal = openPty({
        ...shell,
        args: ["/d", "/c", "echo yuki-terminal & exit /b 42"],
        cwd,
        cols: 80,
        rows: 24,
        onData: (chunk) => {
          text += chunk;
        },
        onExit: exit.resolve,
      });
      try {
        expect(await exit.promise).toBe(42);
        expect(text).toContain("yuki-terminal");
      } finally {
        terminal.kill();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it("chooses Windows shells without POSIX flags or host credentials", () => {
  const file = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`;
  const cmd = String.raw`C:\Windows\System32\cmd.exe`;
  const probe = {
    platform: "win32" as const,
    env: { ComSpec: cmd, Path: "safe", HOST_SECRET: "private" },
    loginShell: () => undefined,
    runnable: (path: string) => path === cmd || path === file,
  };
  const shell = findShell(probe);
  expect(shell).toMatchObject({ file: cmd, args: [], env: { PATH: "safe" } });
  expect(shell.env).not.toHaveProperty("HOST_SECRET");
  expect(
    findShell({ ...probe, env: { ...probe.env, YUKI_TERMINAL_SHELL: file } }),
  ).toMatchObject({ file, args: ["-NoLogo"] });
});
