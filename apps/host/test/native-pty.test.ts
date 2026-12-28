import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { expect, it } from "vitest";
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
      const terminal = openPty({
        file: process.env.ComSpec ?? "cmd.exe",
        args: ["/d", "/c", "echo yuki-terminal & exit /b 42"],
        cwd,
        env: {
          SystemRoot: process.env.SystemRoot ?? String.raw`C:\Windows`,
          USERPROFILE: cwd,
        },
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
