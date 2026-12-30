/*
 * Wave 5 Track 5 (N6 Prod Wire): Blood Machine Library catalog projection tests
 * (large-catalog paging across restart and lost-receipt idempotency).
 */
import { Catalog } from "@yuki/machine-library/mcp/catalog";
import { loadLibraryMigrations } from "@yuki/machine-library/migrations";
import { Store } from "@yuki/host-core/store";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BLOOD_LIBRARY_MAX_LINE_BYTES,
  createHostBloodLibrary,
} from "../src/mcp";
import { openBloodCatalog } from "../src/mcp/blood-catalog-store";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(
    repoRoot,
    "native",
    "server",
    "dist",
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const bloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(process.env.TMPDIR ?? "/tmp", prefix));
}

describe("Wave 5 Track 5 (N6 Prod Wire): Blood Catalog Projection", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
  }, 60_000);

  bloodTest(
    "legacy upgrade and restart page a catalog larger than the library frame cap",
    async () => {
      const dir = makeTempDir("n6-pages-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });
      const legacy = new Store(new DatabaseSync(":memory:"));
      cleanups.push(() => {
        legacy.db.close();
      });
      for (const migration of loadLibraryMigrations()) {
        legacy.db.exec(migration.sql);
      }
      const large = "x".repeat(860_000);
      const catalog = new Catalog(legacy, Date.now);
      for (let i = 0; i < 5; i += 1) {
        catalog.add({
          name: `mock${i}`,
          transport: "stdio",
          command: "fixture",
          env: { TEST: large },
        });
      }
      const options = {
        dataDir: dir,
        backend: "blood",
        binPath: bloodServerBin,
      } as const;
      for (let i = 0; i < 2; i += 1) {
        const library = createHostBloodLibrary(options);
        try {
          await library.start();
          const projection = await library.catalogStore(legacy, "primary");
          expect(
            new Catalog(projection, Date.now)
              .rows()
              .map((row) => row.env.TEST?.length),
          ).toEqual(Array.from({ length: 5 }, () => large.length));
        } finally {
          await library.stop();
        }
        legacy.run("DELETE FROM mcp_server");
      }
    },
    45_000,
  );

  it("publishes exactly once after a lost receipt only when the committed revision and id match", async () => {
    const legacy = new Store(new DatabaseSync(":memory:"));
    cleanups.push(() => {
      legacy.db.close();
    });
    let commitId: unknown = null;
    let revision = 1;
    let submitted = 0;
    const projection = await openBloodCatalog(
      legacy,
      async (method, params) => {
        if (method === "catalog.read") {
          return { revision, rows: [], more: false };
        }
        if (method === "catalog.commit") {
          submitted += 1;
          revision += 1;
          commitId = submitted === 1 ? params.commitId : "different";
          throw new Error("lost receipt");
        }
        await Promise.resolve();
        return { revision, commitId };
      },
      BLOOD_LIBRARY_MAX_LINE_BYTES,
    );
    cleanups.push(async () => {
      await projection.close();
    });
    const catalog = new Catalog(projection, Date.now);
    const add = async (name: string): Promise<void> => {
      await projection.commitCatalog(() =>
        catalog.add({ name, transport: "stdio", command: "fixture" }),
      );
    };
    await add("first");
    await expect(add("second")).rejects.toThrow(/lost receipt/u);
    expect(catalog.rows().map((row) => row.name)).toEqual(["first"]);
    expect(submitted).toBe(2);
  });
});
