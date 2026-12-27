import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isUpgradeOwnedBy,
  readStatusFile,
  readStoredUpgradeStatus,
  upgradeStatusPath,
  UpgradeStatusWriter,
  writeUpgradeStatus,
} from "../src/upgrade/status";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yuki-upgrade-status-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("UpgradeStatusWriter cross-process ownership hand-off", () => {
  it("yields and does not clobber supervisor status once supervisor takes ownership", () => {
    const dir = tempDir();
    const writer = new UpgradeStatusWriter(
      dir,
      { id: "upg-1", from: "aaaaaaa", owner: "host", pid: 1001 },
      { flushMs: 0, now: () => 1000 },
    );
    writer.phase("stopping");
    expect(isUpgradeOwnedBy(dir, "upg-1", "host")).toBe(true);
    expect(isUpgradeOwnedBy(dir, "upg-1", "supervisor")).toBe(false);

    // Supervisor takes over the same upgrade id on disk.
    const onDisk = expectPresent(readStoredUpgradeStatus(dir));
    writeUpgradeStatus(dir, {
      ...onDisk,
      owner: "supervisor",
      pid: 2002,
      phase: "restarting",
      state: "running",
    });

    expect(isUpgradeOwnedBy(dir, "upg-1", "supervisor")).toBe(true);
    expect(writer.yielded).toBe(false);

    // Host later sees a lost /restart response and tries to mark the upgrade failed:
    // it must yield instead of overwriting the supervisor's running status.
    writer.finish("failed", "lost response");
    expect(writer.yielded).toBe(true);

    const after = readStoredUpgradeStatus(dir);
    expect(after).toMatchObject({
      id: "upg-1",
      owner: "supervisor",
      pid: 2002,
      state: "running",
      phase: "restarting",
    });
    expect(after?.error).toBeUndefined();
  });

  it("yields when a newer upgrade id replaces the status file", () => {
    const dir = tempDir();
    const first = new UpgradeStatusWriter(
      dir,
      { id: "upg-old", from: "1111111", owner: "host", pid: 1001 },
      { flushMs: 0 },
    );
    const second = new UpgradeStatusWriter(
      dir,
      { id: "upg-new", from: "2222222", owner: "host", pid: 1002 },
      { flushMs: 0 },
    );
    second.phase("fetching");

    first.finish("cancelled", "stale");
    expect(first.yielded).toBe(true);
    expect(readStoredUpgradeStatus(dir)).toMatchObject({
      id: "upg-new",
      phase: "fetching",
      state: "running",
    });
  });

  it("fails closed and does not overwrite upgrade-status.json when the file on disk is unreadable or unparseable (V-43)", () => {
    const dir = tempDir();
    const writer = new UpgradeStatusWriter(
      dir,
      { id: "upg-unknown", from: "1111111", owner: "host", pid: 1001 },
      { flushMs: 0, now: () => 1000 },
    );
    const path = upgradeStatusPath(dir);
    writeFileSync(path, "{unparseable-partial-status", "utf8");
    expect(readStatusFile(dir)).toBe("unknown");

    writer.phase("building");
    writer.finish("failed", "should not clobber unknown status file");

    expect(readFileSync(path, "utf8")).toBe("{unparseable-partial-status");
  });
});
