import { expect, test } from "nsh/test";
import { sendMediaKey } from "../src/plugins/train-media";

test("only the three transport actions go to the desktop, through fixed commands", async () => {
  const calls: string[][] = [];
  const execute = async (command: string, args?: string[] | null) => {
    calls.push([command, ...(args ?? [])]);
    return { code: 0, stdout: "", stderr: "" };
  };
  for (const action of ["previous", "play-pause", "next"] as const) {
    expect(await sendMediaKey("linux", action, execute)).toBe(undefined);
    expect(await sendMediaKey("macos", action, execute)).toBe(undefined);
    expect(await sendMediaKey("web", action, execute)).toBe("trainMediaFailed");
  }
  expect(calls.length).toBe(6);
  expect(calls.filter((_, i) => i % 2 === 0)).toEqual([
    ["env", "/usr/bin/playerctl", "previous"],
    ["env", "/usr/bin/playerctl", "play-pause"],
    ["env", "/usr/bin/playerctl", "next"],
  ]);
  expect(
    calls.filter((_, i) => i % 2 === 1).map((args) => args.at(-1)),
  ).toEqual(["18", "16", "17"]);
});

test("an unavailable player, denied permission and a timeout each report a failure", async () => {
  expect(
    await sendMediaKey("linux", "next", async () => ({
      code: 1,
      stdout: "",
      stderr: "No players found",
    })),
  ).toBe("trainPlayerctlFailed");
  expect(
    await sendMediaKey("macos", "next", async () => ({
      code: 0,
      stdout: "permission\n",
      stderr: "",
    })),
  ).toBe("trainMediaPermission");
  expect(
    await sendMediaKey("macos", "next", () =>
      Promise.reject(new Error("timeout")),
    ),
  ).toBe("trainMediaFailed");
});

test("NetEase mode targets one Mac app and never falls through to system media keys", async () => {
  const calls: string[][] = [];
  let stdout = "ok";
  const execute = async (cmd: string, args?: string[] | null) => {
    calls.push([cmd, ...(args ?? [])]);
    return { code: 0, stdout, stderr: "" };
  };
  for (const action of ["previous", "play-pause", "next"] as const) {
    expect(await sendMediaKey("macos", action, execute, "netease")).toBe(
      undefined,
    );
  }
  for (const [response, error] of [
    ["permission", "trainMediaPermission"],
    ["closed", "trainNetEaseClosed"],
    ["unavailable", "trainNetEaseMenu"],
    ["", "trainNetEaseMenu"],
  ] as const) {
    stdout = response;
    expect(await sendMediaKey("macos", "next", execute, "netease")).toBe(error);
  }
  expect(calls.length).toBe(7);
  expect(calls.slice(0, 3).map((call) => call.at(-1))).toEqual([
    "previous",
    "play-pause",
    "next",
  ]);
  for (const call of calls) {
    expect(call.slice(0, 5)).toEqual([
      "env",
      "/usr/bin/osascript",
      "-l",
      "JavaScript",
      "-e",
    ]);
    expect(call[5]).toContain("com.netease.163music");
    expect(call[5]?.includes("CGEventPost")).toBe(false);
  }
});
