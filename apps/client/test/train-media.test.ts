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
