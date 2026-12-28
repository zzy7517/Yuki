import { nativeBinary } from "@yuki/native";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { expect, it } from "vitest";
import { openPty, ptyBackend } from "../src/terminal/pty";

it.runIf(
  process.env.YUKI_TEST_NATIVE === "1" &&
    process.platform === "linux" &&
    process.arch === "x64",
)("drains native PTY output before signal exit", async () => {
  expect(nativeBinary("pty")).toBeDefined();
  expect(ptyBackend()).toBe(true);
  const cwd = mkdtempSync(join(tmpdir(), "yuki-native-pty-"));
  const exit = Promise.withResolvers<number | null>();
  let text = "";
  try {
    const terminal = openPty({
      file: "/bin/sh",
      args: [
        "-c",
        String.raw`readlink /proc/$PPID/exe; test -z "$PTY_TEST" && stty size; head -c 131072 /dev/zero | tr "\000" x; printf 尾; kill -TERM $$`,
      ],
      cwd,
      env: { PATH: "/usr/bin:/bin", HOME: cwd, PTY_TEST: "helper only" },
      cols: 119,
      rows: 32,
      onData: (data) => {
        text += data;
      },
      onExit: exit.resolve,
    });
    try {
      expect(await exit.promise).toBe(143);
      expect(text).toBe(
        `${nativeBinary("pty")}\r\n32 119\r\n${"x".repeat(131_072)}尾`,
      );
    } finally {
      terminal.kill();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
