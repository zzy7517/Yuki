import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import * as database from "../src/db";
import { Engine } from "../src/conversations/engine";
import { startHost } from "../src/host";
import { SshHosts } from "../src/ssh/hosts";
import { Upgrader } from "../src/upgrade";
import { registryOf } from "./world";

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "host-startup-"));
  const opened = vi.spyOn(database, "openDatabase");
  const options = {
    dataDir,
    port: 0,
    timer: false,
    localDaemon: false as const,
    runtimes: registryOf(),
    warn: vi.fn(),
  };
  return {
    options,
    handle: () => opened.mock.results[0]?.value as database.DB,
    cleanup() {
      for (const { value } of opened.mock.results)
        if (value?.isOpen) value.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

it("closes a newly opened SQLite handle if the database cannot be configured", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-corrupt-"));
  const path = join(dir, "broken.sqlite");
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  try {
    writeFileSync(path, "invalid sqlite header".repeat(20));
    expect(() => database.openDatabase(path)).toThrow(/not a database/);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("closes SQLite if a migration checksum is refused before the wire exists", async () => {
  const { options, handle, cleanup } = fixture();
  try {
    const seed = database.openDatabase(join(options.dataDir, "yuki.sqlite"));
    seed.exec(
      "CREATE TABLE schema_migration(id TEXT PRIMARY KEY,checksum TEXT NOT NULL,applied_at INTEGER NOT NULL); INSERT INTO schema_migration VALUES('0001-init','bad',1)",
    );
    seed.close();
    vi.mocked(database.openDatabase).mockClear();
    await expect(startHost(options)).rejects.toThrow(
      /changed after it was applied/,
    );
    expect(handle().isOpen).toBe(false);
  } finally {
    cleanup();
  }
});

it("unwinds a failed port bind even when a separate disposer fails", async () => {
  const { options, handle, cleanup } = fixture();
  const blocker = createServer();
  const shutdown = vi.spyOn(Engine.prototype, "shutdown");
  vi.spyOn(Upgrader.prototype, "halt").mockRejectedValueOnce(
    new Error("upgrade cleanup failed"),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const address = blocker.address();
    if (!address || typeof address === "string")
      throw new Error("Expected a TCP port");
    await expect(
      startHost({ ...options, port: address.port }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(shutdown).toHaveBeenCalledOnce();
    expect(options.warn).toHaveBeenCalledWith(
      expect.stringContaining("cleanup failed"),
    );
    expect(handle().isOpen).toBe(false);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    cleanup();
  }
});

it("disposes SSH before product registration and preserves the startup error", async () => {
  const { options, handle, cleanup } = fixture();
  const failure = new Error("cannot recover SSH masters");
  const dispose = vi.spyOn(SshHosts.prototype, "dispose");
  vi.spyOn(SshHosts.prototype, "clearMasters").mockRejectedValueOnce(failure);
  try {
    await expect(startHost(options)).rejects.toBe(failure);
    expect(dispose).toHaveBeenCalledOnce();
    expect(handle().isOpen).toBe(false);
  } finally {
    cleanup();
  }
});

it("shuts down a recovered product on a late startup failure and restarts from the same data directory", async () => {
  const { options, handle, cleanup } = fixture();
  const failure = new Error("unavailable checkout");
  vi.spyOn(Upgrader.prototype, "commit").mockRejectedValueOnce(failure);
  const shutdown = vi.spyOn(Engine.prototype, "shutdown");
  const dispose = vi.spyOn(SshHosts.prototype, "dispose");
  try {
    await expect(startHost(options)).rejects.toBe(failure);
    expect(shutdown).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(handle().isOpen).toBe(false);
    const host = await startHost(options);
    await Promise.all([host.stop(), host.stop()]);
    expect(shutdown).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(host.store.db.isOpen).toBe(false);
  } finally {
    cleanup();
  }
});
