import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { CLAUDE, registryOf, World } from "./world";

function seedLegacyDatabase(dataDir: string) {
  const migrations = loadMigrations(
    fileURLToPath(new URL("../src/migrations/", import.meta.url)),
  );
  const db = openDatabase(join(dataDir, "yuki.sqlite"));
  try {
    applyMigrations(
      db,
      migrations.filter(({ id }) => id < "0016"),
    );
    expect(
      db
        .prepare("SELECT checksum FROM schema_migration WHERE id = ?")
        .get("0015-open-pull-requests"),
    ).toEqual({
      checksum:
        "29747c7e719ecc8422a130ef64d4cd8d37f7737f94b2111633b4bd134e53fed5",
    });
    // Both a startup scan and an hourly scan used to prune old closed rows.
    db.exec(`INSERT INTO open_pull_request
      (id, repo, number, title, body, url, state, discovered_at, checked_at)
      VALUES ('example/app#1', 'example/app', 1, 'First', NULL,
              'https://github.com/example/app/pull/1', 'CLOSED', 1, 2),
             ('example/app#2', 'example/app', 2, 'Second', NULL,
              'https://github.com/example/app/pull/2', 'OPEN', 3, 4)`);
  } finally {
    db.close();
  }
}

it("upgrades a 0015 database without publishing, refreshing or pruning the old PR list", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "yuki-legacy-pr-"));
  let world: World | undefined;
  try {
    seedLegacyDatabase(dataDir);
    // Log any query for the open row without contacting GitHub.
    const gh = join(dataDir, "gh");
    writeFileSync(gh, '#!/bin/sh\necho "$@" >> "$0.log"\nexit 1\n', {
      mode: 0o755,
    });
    vi.stubEnv("PATH", `${dataDir}${delimiter}${process.env.PATH}`);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    world = await World.start({
      dataDir,
      runtimes: registryOf(CLAUDE),
      timer: true,
    });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    const { ops, targets } = world.client.state();
    expect(ops).toContain("workspaces.scan");
    expect(ops).toContain("inbox.markRead");
    expect(ops.some((op) => op.startsWith("pullRequests."))).toBe(false);
    expect(targets).not.toHaveProperty("pullRequests");
    expect(existsSync(`${gh}.log`)).toBe(false);
    expect(
      world.host.store.all(
        "SELECT id, state, checked_at FROM open_pull_request ORDER BY number",
      ),
    ).toEqual([
      { id: "example/app#1", state: "CLOSED", checked_at: 2 },
      { id: "example/app#2", state: "OPEN", checked_at: 4 },
    ]);
  } finally {
    await world?.halt();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
