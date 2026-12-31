import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  checkEmbeddedMigrations,
  computeMigrationsDigest,
  escapeBloodString,
  generateEmbeddedMigrations,
  loadProductMigrations,
} from "./native.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const EMBEDDED_FILE = join(
  REPO_ROOT,
  "native",
  "server",
  "host_migrations_embedded.gen.blood",
);

function copyMigrationSources(destRoot) {
  const hostSrc = join(REPO_ROOT, "apps", "host", "src", "migrations");
  const libSrc = join(REPO_ROOT, "packages", "machine-library", "src");
  const hostDst = join(destRoot, "apps", "host", "src", "migrations");
  const libDst = join(destRoot, "packages", "machine-library", "src");
  mkdirSync(dirname(hostDst), { recursive: true });
  mkdirSync(dirname(libDst), { recursive: true });
  cpSync(hostSrc, hostDst, { recursive: true });
  cpSync(join(libSrc, "migrations"), join(libDst, "migrations"), {
    recursive: true,
  });
  cpSync(
    join(libSrc, "library-migrations.json"),
    join(libDst, "library-migrations.json"),
  );
}

test("loadProductMigrations merges all 85 product and library migrations in contiguous 0001..0085 order with exact SHA-256 parity", () => {
  const loaded = loadProductMigrations(REPO_ROOT);
  assert.equal(loaded.count, 85);
  assert.equal(loaded.migrations.length, 85);
  assert.equal(loaded.migrations[0].id, "0001-init");
  assert.equal(loaded.migrations[84].id, "0085-blood-native-tables");

  const hostDir = join(REPO_ROOT, "apps", "host", "src", "migrations");
  const libDir = join(
    REPO_ROOT,
    "packages",
    "machine-library",
    "src",
    "migrations",
  );
  const libNames = JSON.parse(
    readFileSync(
      join(
        REPO_ROOT,
        "packages",
        "machine-library",
        "src",
        "library-migrations.json",
      ),
      "utf8",
    ),
  );
  assert.ok(Array.isArray(libNames));
  assert.equal(libNames.length, 4);

  const expectedById = new Map();
  for (const file of readdirSync(hostDir)) {
    const id = file.replace(/\.sql$/u, "");
    const sql = readFileSync(join(hostDir, file), "utf8");
    const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
    expectedById.set(id, { sql, checksum });
  }
  for (const name of libNames) {
    const sql = readFileSync(join(libDir, `${name}.sql`), "utf8");
    const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
    expectedById.set(name, { sql, checksum });
  }
  assert.equal(expectedById.size, 85);

  const digestHash = createHash("sha256");
  for (let index = 0; index < loaded.migrations.length; index += 1) {
    const migration = loaded.migrations[index];
    const num = Math.trunc(Number(migration.id.slice(0, 4)));
    assert.equal(
      num,
      index + 1,
      `expected contiguous number at index ${index}`,
    );
    if (index > 0) {
      assert.ok(loaded.migrations[index - 1].id < migration.id);
    }
    const expected = expectedById.get(migration.id);
    assert.ok(expected !== undefined, `unexpected migration ${migration.id}`);
    assert.equal(migration.sql, expected.sql);
    assert.equal(migration.checksum, expected.checksum);
    digestHash.update(migration.id, "utf8");
    digestHash.update("\0", "utf8");
    digestHash.update(migration.checksum, "utf8");
    digestHash.update("\n", "utf8");
  }

  for (const libId of libNames) {
    assert.ok(
      loaded.migrations.some((migration) => migration.id === libId),
      `missing library migration ${libId}`,
    );
  }

  const expectedDigest = digestHash.digest("hex");
  assert.equal(loaded.digest, expectedDigest);
  assert.equal(computeMigrationsDigest(loaded.migrations), expectedDigest);
});

test("checked-in host_migrations_embedded.gen.blood matches source files and has zero monorepo path dependencies", () => {
  const loaded = loadProductMigrations(REPO_ROOT);
  const checked = checkEmbeddedMigrations({ repoRoot: REPO_ROOT });
  assert.equal(checked.count, 85);
  assert.equal(checked.digest, loaded.digest);

  const source = readFileSync(EMBEDDED_FILE, "utf8");
  assert.ok(source.includes("pub const EMBEDDED_MIGRATIONS_COUNT: u64 = 85\n"));
  assert.ok(
    source.includes(
      `pub const EMBEDDED_MIGRATIONS_DIGEST: str = "${loaded.digest}"\n`,
    ),
  );
  assert.ok(
    source.includes(
      "pub fn host_embedded_migrations() -> Vec<HostMigration> {",
    ),
  );

  for (const migration of loaded.migrations) {
    assert.ok(source.includes(`id: "${migration.id}",`));
    assert.ok(source.includes(`checksum: "${migration.checksum}",`));
  }

  const codeWithoutComments = source
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
  assert.equal(codeWithoutComments.includes("packages/machine-library"), false);
  assert.equal(codeWithoutComments.includes("apps/host/src/migrations"), false);
  assert.equal(codeWithoutComments.includes("library-migrations.json"), false);
  assert.equal(codeWithoutComments.includes("std.sys.Fs.read_text"), false);
  assert.equal(codeWithoutComments.includes("host_load_migrations"), false);
});

test("escapeBloodString escapes quotes, backslashes, dollar signs, control characters, and preserves UTF-8", () => {
  const sample = `a\\b"c$d\${e}\n\r\t\u0000\u001F—`;
  const expected = `"a\\\\b\\"c$$d$\${e}\\n\\r\\t\\u{0}\\u{1f}—"`;
  assert.equal(escapeBloodString(sample), expected);
});

test("checkEmbeddedMigrations detects missing, tampered, and stale .gen.blood files", (t) => {
  const tmpRepo = mkdtempSync(join(tmpdir(), "yuki-emb-mig-"));
  t.after(() => rmSync(tmpRepo, { recursive: true, force: true }));
  copyMigrationSources(tmpRepo);

  assert.throws(
    () => checkEmbeddedMigrations({ repoRoot: tmpRepo }),
    /Missing embedded migrations file/u,
  );

  const generated = generateEmbeddedMigrations({ repoRoot: tmpRepo });
  assert.equal(generated.count, 85);
  const ok = checkEmbeddedMigrations({ repoRoot: tmpRepo });
  assert.equal(ok.digest, generated.digest);

  // Tampering with the generated Blood file must be rejected.
  writeFileSync(
    generated.outputPath,
    `${generated.source}\n// stale trailing edit\n`,
    "utf8",
  );
  assert.throws(
    () => checkEmbeddedMigrations({ repoRoot: tmpRepo }),
    /Embedded migrations drift detected/u,
  );

  // Restore clean generated file, then mutate a host SQL migration.
  writeFileSync(generated.outputPath, generated.source, "utf8");
  const firstSqlPath = join(
    tmpRepo,
    "apps",
    "host",
    "src",
    "migrations",
    "0001-init.sql",
  );
  const originalFirstSql = readFileSync(firstSqlPath, "utf8");
  writeFileSync(firstSqlPath, `${originalFirstSql}\n-- mutated\n`, "utf8");
  assert.throws(
    () => checkEmbeddedMigrations({ repoRoot: tmpRepo }),
    /Embedded migrations drift detected/u,
  );

  // Regenerating updates the digest and restores a clean check.
  const regenerated = generateEmbeddedMigrations({ repoRoot: tmpRepo });
  assert.notEqual(regenerated.digest, generated.digest);
  assert.equal(
    checkEmbeddedMigrations({ repoRoot: tmpRepo }).digest,
    regenerated.digest,
  );

  // Mutating a shared machine-library migration must also be caught.
  const libSqlPath = join(
    tmpRepo,
    "packages",
    "machine-library",
    "src",
    "migrations",
    "0025-mcp-catalog.sql",
  );
  const originalLibSql = readFileSync(libSqlPath, "utf8");
  writeFileSync(libSqlPath, `${originalLibSql}\n-- library edit\n`, "utf8");
  assert.throws(
    () => checkEmbeddedMigrations({ repoRoot: tmpRepo }),
    /Embedded migrations drift detected/u,
  );
});

test("loadProductMigrations fails closed on malformed filenames, duplicate prefixes, and sequence gaps", (t) => {
  const tmpRepo = mkdtempSync(join(tmpdir(), "yuki-emb-bad-"));
  t.after(() => rmSync(tmpRepo, { recursive: true, force: true }));
  copyMigrationSources(tmpRepo);

  const hostDir = join(tmpRepo, "apps", "host", "src", "migrations");
  const badPath = join(hostDir, "not-a-migration.sql");
  writeFileSync(badPath, "SELECT 1;\n", "utf8");
  assert.throws(
    () => loadProductMigrations(tmpRepo),
    /not a migration: not-a-migration\.sql/u,
  );
  unlinkSync(badPath);

  const dupPath = join(hostDir, "0001-duplicate.sql");
  writeFileSync(dupPath, "SELECT 1;\n", "utf8");
  assert.throws(() => loadProductMigrations(tmpRepo), /claim one number/u);
  unlinkSync(dupPath);

  const removed = readdirSync(hostDir).find((file) => file.startsWith("0042-"));
  assert.ok(removed !== undefined);
  unlinkSync(join(hostDir, removed));
  assert.throws(
    () => loadProductMigrations(tmpRepo),
    /incomplete product migrations through 0085/u,
  );
});

test("server:gen-migrations CLI runs without blood on PATH and is deterministic", () => {
  const before = readFileSync(EMBEDDED_FILE, "utf8");
  const output = execFileSync(
    process.execPath,
    [join(REPO_ROOT, "scripts", "native.mjs"), "server:gen-migrations"],
    {
      cwd: REPO_ROOT,
      env: { PATH: "" },
      encoding: "utf8",
    },
  );
  const after = readFileSync(EMBEDDED_FILE, "utf8");
  assert.equal(after, before);
  assert.match(output, /Generated 85 embedded migrations \([0-9a-f]{64}\)/u);
});
