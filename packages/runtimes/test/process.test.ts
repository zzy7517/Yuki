import { expect, it, vi } from "vitest";
import { stopProcessGroup } from "../src/process";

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
