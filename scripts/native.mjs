// Regenerate the portable modules. Normal installs and SSH hosts never invoke a compiler.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const MIGRATION_FILE_RE = /^(\d{4})-([a-z0-9-]+)\.sql$/u;
const MIN_PRODUCT_MIGRATIONS = 85;
const EXPECTED_85TH_MIGRATION_ID = "0085-blood-native-tables";
const EMBEDDED_MIGRATIONS_REL_PATH = join(
  "native",
  "server",
  "host_migrations_embedded.gen.blood",
);

const validModes = new Set([
  "build",
  "test",
  "server:gen-migrations",
  "server:check",
  "server:test",
  "server:build",
  "server:probe",
  "server:relay",
]);

function parseMigrationId(dir, filename) {
  const match = MIGRATION_FILE_RE.exec(filename);
  if (match === null) {
    throw new Error(`${dir}: not a migration: ${filename}`);
  }
  return `${match[1]}-${match[2]}`;
}

export function escapeBloodString(text) {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (ch === "\\") {
      out += String.raw`\\`;
    } else if (ch === '"') {
      out += String.raw`\"`;
    } else if (ch === "$") {
      out += "$$";
    } else if (ch === "\n") {
      out += String.raw`\n`;
    } else if (ch === "\r") {
      out += String.raw`\r`;
    } else if (ch === "\t") {
      out += String.raw`\t`;
    } else if (code !== undefined && (code < 32 || code === 127)) {
      out += `\\u{${code.toString(16)}}`;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

export function computeMigrationsDigest(migrations) {
  const hash = createHash("sha256");
  for (const migration of migrations) {
    hash.update(migration.id, "utf8");
    hash.update("\0", "utf8");
    hash.update(migration.checksum, "utf8");
    hash.update("\n", "utf8");
  }
  return hash.digest("hex");
}

export function loadProductMigrations(repoRoot = root) {
  const hostMigrationsDir = join(repoRoot, "apps", "host", "src", "migrations");
  const libraryManifestPath = join(
    repoRoot,
    "packages",
    "machine-library",
    "src",
    "library-migrations.json",
  );
  const libraryMigrationsDir = join(
    repoRoot,
    "packages",
    "machine-library",
    "src",
    "migrations",
  );

  const migrations = [];
  for (const filename of readdirSync(hostMigrationsDir)) {
    const id = parseMigrationId(hostMigrationsDir, filename);
    const sql = readFileSync(join(hostMigrationsDir, filename), "utf8");
    const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
    migrations.push({ id, sql, checksum });
  }

  const rawManifest = JSON.parse(readFileSync(libraryManifestPath, "utf8"));
  if (!Array.isArray(rawManifest)) {
    throw new TypeError(`${libraryManifestPath}: expected a JSON array`);
  }
  for (const entry of rawManifest) {
    if (typeof entry !== "string") {
      throw new TypeError(
        `${libraryManifestPath}: expected string migration names`,
      );
    }
    const id = parseMigrationId(libraryMigrationsDir, `${entry}.sql`);
    const sql = readFileSync(join(libraryMigrationsDir, `${id}.sql`), "utf8");
    const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
    migrations.push({ id, sql, checksum });
  }

  if (migrations.length === 0) {
    throw new Error(`${hostMigrationsDir}: no migrations found`);
  }

  const numbers = new Map();
  for (const migration of migrations) {
    const prefix = migration.id.slice(0, 4);
    const existing = numbers.get(prefix);
    if (existing !== undefined) {
      throw new Error(
        `${hostMigrationsDir}: ${existing} and ${migration.id} claim one number`,
      );
    }
    numbers.set(prefix, migration.id);
  }

  migrations.sort((left, right) => {
    if (left.id < right.id) {
      return -1;
    }
    if (left.id > right.id) {
      return 1;
    }
    return 0;
  });

  if (
    migrations.length < MIN_PRODUCT_MIGRATIONS ||
    migrations[MIN_PRODUCT_MIGRATIONS - 1]?.id !== EXPECTED_85TH_MIGRATION_ID
  ) {
    throw new Error(
      `${hostMigrationsDir}: incomplete product migrations through 0085`,
    );
  }

  for (let index = 0; index < migrations.length; index += 1) {
    const prefix = migrations[index].id.slice(0, 4);
    if (Math.trunc(Number(prefix)) !== index + 1) {
      throw new Error(
        `${hostMigrationsDir}: incomplete migration sequence at ${prefix}`,
      );
    }
  }

  const digest = computeMigrationsDigest(migrations);
  return { migrations, count: migrations.length, digest };
}

export function renderEmbeddedMigrationsBlood({ migrations, digest }) {
  const count = migrations.length;
  const firstId = migrations[0].id;
  const lastId = migrations[count - 1].id;
  const lines = [
    "// Generated by `node scripts/native.mjs server:gen-migrations`. Do not edit by hand.",
    "// Source: apps/host/src/migrations/*.sql + packages/machine-library/src/library-migrations.json",
    "namespace yuki_server",
    "",
    `/// Total number of compile-time embedded product SQLite migrations (\`0001..${String(count).padStart(4, "0")}\`).`,
    `pub const EMBEDDED_MIGRATIONS_COUNT: u64 = ${String(count)}`,
    "",
    '/// Canonical SHA-256 digest over all embedded migrations (`id + "\\0" + checksum + "\\n"`),',
    "/// matching `HostMigrationReport.migrations_digest` / `HostSchemaSnapshot.migrations_digest`.",
    `pub const EMBEDDED_MIGRATIONS_DIGEST: str = ${escapeBloodString(digest)}`,
    "",
    `/// Returns all compile-time embedded product SQLite migrations (\`0001..${String(count).padStart(4, "0")}\`) in strict`,
    "/// numeric order with precomputed SHA-256 checksums, enabling standalone `yuki-server host`",
    "/// and `yuki-server db-check` outside the Git monorepo without `--migrations-dir`.",
    "pub fn host_embedded_migrations() -> Vec<HostMigration> {",
    "    let out: Vec<HostMigration> = Vec.with_capacity(EMBEDDED_MIGRATIONS_COUNT)",
  ];

  for (const migration of migrations) {
    lines.push(
      "    out.push(HostMigration {",
      `        id: ${escapeBloodString(migration.id)},`,
      `        sql: ${escapeBloodString(migration.sql)},`,
      `        checksum: ${escapeBloodString(migration.checksum)},`,
      "    })",
    );
  }

  lines.push(
    "    out",
    "}",
    "",
    `test "host_embedded_migrations decodes all ${String(count)} product migrations with exact SHA-256 checksums and digest" {`,
    "    let migs = host_embedded_migrations()",
    "    assert migs.len() == EMBEDDED_MIGRATIONS_COUNT",
    `    assert migs.len() == ${String(count)}`,
    `    assert migs[0].id == ${escapeBloodString(firstId)}`,
    `    assert migs[${String(count - 1)}].id == ${escapeBloodString(lastId)}`,
    "    let buf = std.bytes.Bytes.with_capacity(migs.len() * 80)",
    "    for i in 0..migs.len() {",
    "        let m = migs[i]",
    "        if i > 0 {",
    "            assert migs[i - 1].id < m.id",
    "        }",
    "        let num_bytes = std.bytes.Bytes.with_capacity(4)",
    "        for j in 0u64..4u64 {",
    "            num_bytes.push_byte(m.id.byte(j))",
    "        }",
    "        let num_str = num_bytes.into_str_lossy()",
    "        assert (std.num.parse_u64(num_str) ?? 0) == i + 1",
    "        assert m.checksum.len() == 64",
    "        assert host_sha256_str(m.sql) == m.checksum",
    "        buf.push_str(m.id)",
    "        buf.push_byte(0u8)",
    "        buf.push_str(m.checksum)",
    String.raw`        buf.push_byte('\n')`,
    "    }",
    "    assert host_sha256_hex(buf.view_of()) == EMBEDDED_MIGRATIONS_DIGEST",
    "}",
    "",
    'test "host_embedded_migrations applies cleanly to a standalone SQLite database without monorepo files" {',
    "    provide { std.sys.Host, SqliteFfi } {",
    "        let ver_num = sqlite_version_number()?",
    "        if ver_num < HOST_MIN_SQLITE_VERSION_NUMBER {",
    "            return",
    "        }",
    '        let tmp = std.r#test.TempDir.with_prefix("ys-embmig")?',
    "        defer tmp.close_quiet()",
    '        let db_path = std.path.join(tmp.path(), "yuki.sqlite")',
    "        let db = SqliteDb.open(db_path, 5000)?",
    "        defer db.close_quiet()",
    "        let migs = host_embedded_migrations()",
    "        let report = host_apply_migrations(db, migs)?",
    "        assert report.total_migrations == EMBEDDED_MIGRATIONS_COUNT",
    "        assert report.applied_now.len() == EMBEDDED_MIGRATIONS_COUNT",
    `        assert report.latest_id == ${escapeBloodString(lastId)}`,
    "        assert report.migrations_digest == EMBEDDED_MIGRATIONS_DIGEST",
    "    }",
    "}",
    "",
  );
  return lines.join("\n");
}

export function generateEmbeddedMigrations(options = {}) {
  const repoRoot = options.repoRoot ?? root;
  const outputPath =
    options.outputPath ?? join(repoRoot, EMBEDDED_MIGRATIONS_REL_PATH);
  const loaded = loadProductMigrations(repoRoot);
  const source = renderEmbeddedMigrationsBlood(loaded);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, source, "utf8");
  return {
    outputPath,
    count: loaded.count,
    digest: loaded.digest,
    migrations: loaded.migrations,
    source,
  };
}

export function checkEmbeddedMigrations(options = {}) {
  const repoRoot = options.repoRoot ?? root;
  const outputPath =
    options.outputPath ?? join(repoRoot, EMBEDDED_MIGRATIONS_REL_PATH);
  const loaded = loadProductMigrations(repoRoot);
  const expected = renderEmbeddedMigrationsBlood(loaded);
  if (!existsSync(outputPath)) {
    throw new Error(
      `Missing embedded migrations file (${outputPath}). Rebuild with: node scripts/native.mjs server:gen-migrations`,
    );
  }
  const actual = readFileSync(outputPath, "utf8");
  if (actual !== expected) {
    throw new Error(
      `Embedded migrations drift detected (${outputPath}). Rebuild with: node scripts/native.mjs server:gen-migrations`,
    );
  }
  return {
    outputPath,
    count: loaded.count,
    digest: loaded.digest,
  };
}

function makeBloodEnv(isServer) {
  const rawCpu = process.env.BLOOD_CPU;
  const defaultCpu =
    process.platform === "darwin" && process.arch === "arm64"
      ? "apple-m1"
      : "generic";
  const serverCpu = rawCpu !== undefined && rawCpu !== "" ? rawCpu : defaultCpu;
  const env = {
    ...process.env,
    BLOOD_OFFLINE: "1",
    BLOOD_CPU: isServer ? serverCpu : "generic",
  };
  const version = execFileSync("blood", ["--version"], {
    env,
    encoding: "utf8",
  });
  if (!version.startsWith("blood 0.0.25 ")) {
    throw new Error("Expected Blood 0.0.25");
  }
  return env;
}

function runServerCommand(mode, env) {
  const cwd = join(root, "native", "server");
  const run = (...args) =>
    execFileSync("blood", args, { cwd, env, stdio: "inherit" });
  if (mode === "server:check") {
    checkEmbeddedMigrations();
    run("check");
    run("lint", "--dead", "--entry", "yuki_server.main");
    return;
  }
  if (mode === "server:test") {
    checkEmbeddedMigrations();
    run("check");
    run("lint", "--dead", "--entry", "yuki_server.main");
    run("test");
    if (process.platform !== "win32") {
      const dir = mkdtempSync(join(tmpdir(), "ys-test-"));
      try {
        const bin = join(dir, "yuki-server");
        run("build", "--release", "--emit", "exe", "-o", bin);
        execFileSync(
          process.execPath,
          [
            join(
              root,
              "apps/host/test/fixtures/acp-extensions/extensions.test.mjs",
            ),
          ],
          {
            cwd: root,
            env: { ...env, YUKI_TEST_SERVER_BIN: bin },
            stdio: "inherit",
          },
        );
        execFileSync(
          process.execPath,
          [
            join(root, "node_modules/vitest/vitest.mjs"),
            "run",
            "apps/host/test/blood-",
            "packages/relay-contract/test/blood-relay-server.test.ts",
          ],
          {
            cwd: root,
            env: {
              ...env,
              YUKI_TEST_SERVER_BIN: bin,
              YUKI_BLOOD_SERVER_BIN: bin,
              YUKI_REQUIRE_BLOOD_BIN: "1",
            },
            stdio: "inherit",
          },
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    return;
  }
  if (mode === "server:build") {
    checkEmbeddedMigrations();
    const exeName =
      process.platform === "win32" ? "yuki-server.exe" : "yuki-server";
    const out = process.argv[3]
      ? resolve(process.cwd(), process.argv[3])
      : join(cwd, "dist", exeName);
    mkdirSync(dirname(out), { recursive: true });
    run("build", "--release", "--emit", "exe", "-o", out);
    return;
  }
  if (mode === "server:relay") {
    const exeName =
      process.platform === "win32" ? "yuki-server.exe" : "yuki-server";
    const bin = process.env.YUKI_BLOOD_SERVER_BIN || join(cwd, "dist", exeName);
    if (!existsSync(bin)) {
      checkEmbeddedMigrations();
      mkdirSync(dirname(bin), { recursive: true });
      run("build", "--release", "--emit", "exe", "-o", bin);
    }
    execFileSync(bin, ["relay", ...process.argv.slice(3)], {
      cwd: process.cwd(),
      env: process.env,
      stdio: "inherit",
    });
    return;
  }
  if (mode === "server:probe") {
    checkEmbeddedMigrations();
    const target = process.argv[3] ?? "all";
    const dir = mkdtempSync(join(tmpdir(), "ys-"));
    try {
      const exeName =
        process.platform === "win32" ? "yuki-server.exe" : "yuki-server";
      const bin = join(dir, exeName);
      run("build", "--release", "--emit", "exe", "-o", bin);
      execFileSync(bin, ["probe", target, "--dir", dir], {
        cwd: root,
        env,
        stdio: "inherit",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function buildWasm(name, dir, mode, env) {
  const cwd = join(root, "native", name);
  const target = join(root, "packages/native/src", `${name}.gen.mjs`);
  const run = (...args) =>
    execFileSync("blood", args, { cwd, env, stdio: "inherit" });
  if (mode === "test") {
    run("check");
    run("lint");
    run("test");
  }
  const file = join(dir, `${name}.wasm`);
  run(
    "build",
    "--target",
    "wasm32",
    "--emit",
    "cdylib",
    "--release",
    "--opt",
    "z",
    "-o",
    file,
  );
  const bytes = readFileSync(file);
  const compiled = new WebAssembly.Module(bytes);
  if (WebAssembly.Module.imports(compiled).length > 0) {
    throw new Error("Unexpected host import");
  }
  const inputs = createHash("sha256");
  for (const filename of readdirSync(cwd)
    .filter((n) => n.endsWith(".blood"))
    .toSorted()) {
    inputs
      .update(filename)
      .update("\0")
      .update(readFileSync(join(cwd, filename)))
      .update("\0");
  }
  const payload = deflateRawSync(bytes, { level: 9 }).toString("base64");
  const source = `// Generated by pnpm build:native from native/${name}.\nexport const digest =\n  "${inputs.digest(
    "hex",
  )}";\nexport const ${name} =\n  "${payload}";\n`;
  if (mode === "build") {
    writeFileSync(target, source);
  } else if (source !== readFileSync(target, "utf8")) {
    throw new Error("Rebuild with pnpm build:native");
  }
}

function main() {
  const mode = process.argv[2];
  if (!validModes.has(mode)) {
    throw new Error(
      "Expected build, test, server:gen-migrations, server:check, server:test, server:build, or server:probe",
    );
  }
  if (mode === "server:gen-migrations") {
    const result = generateEmbeddedMigrations();
    console.log(
      `Generated ${String(result.count)} embedded migrations (${result.digest}) -> ${result.outputPath}`,
    );
    return;
  }
  if (mode === "server:relay") {
    const exeName =
      process.platform === "win32" ? "yuki-server.exe" : "yuki-server";
    const bin =
      process.env.YUKI_BLOOD_SERVER_BIN ||
      join(root, "native", "server", "dist", exeName);
    if (existsSync(bin)) {
      execFileSync(bin, ["relay", ...process.argv.slice(3)], {
        cwd: process.cwd(),
        env: process.env,
        stdio: "inherit",
      });
      return;
    }
    runServerCommand(mode, makeBloodEnv(true));
    return;
  }
  const isServer = mode.startsWith("server:");
  const env = makeBloodEnv(isServer);
  if (isServer) {
    runServerCommand(mode, env);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "yuki-wasm-"));
  try {
    buildWasm("core", dir, mode, env);
    buildWasm("frame", dir, mode, env);
    buildWasm("transport", dir, mode, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (mode === "test") {
    execFileSync(
      process.execPath,
      [
        join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        "packages/mcp-bridge/test",
        "apps/host/test/mcp-frame.test.ts",
        "packages/browser-engine/test/aria-line-delta.test.ts",
        "packages/browser-engine/test/aria-and-tab.test.ts",
        "apps/host/test/local-mcp-bridge.test.ts",
        "apps/remote/test/library.test.ts",
        "packages/reposcan/test/native-scan.test.ts",
        "apps/host/test/nested.test.ts",
        "packages/reposcan/test/workspace-shared.test.ts",
        "packages/reposcan/test/workspace-comparison-rules.test.ts",
        "packages/reposcan/test/worktree.test.ts",
        "apps/host/test/native-pty.test.ts",
        "apps/host/test/terminal.test.ts",
        "apps/host/test/terminal-manager.test.ts",
        "apps/remote/test/native-sysmon.test.ts",
        "apps/remote/test/monitor.test.ts",
        "packages/reposcan/test/native-git.test.ts",
        "packages/reposcan/test/native-diff.test.ts",
        "packages/reposcan/test/workspace-search.test.ts",
        "packages/client-contracts/test/task-workspace.test.ts",
        "packages/remote-protocol/test/frames.test.ts",
        "apps/remote/test/protocol.test.ts",
        "apps/remote/test/relay.test.ts",
        "apps/remote/test/workspace-image.test.ts",
        "apps/host/test/native-usage.test.ts",
        "apps/host/test/usage-counters.test.ts",
        "apps/host/test/artifact-layout.test.ts",
        "apps/host/test/media-header.test.ts",
        "packages/reposcan/test/workspace-summary.test.ts",
        "packages/reposcan/test/pull-request-diff.test.ts",
        "apps/host/test/pricing.test.ts",
        "apps/host/test/usage-ledger.test.ts",
        "apps/host/test/request-usage.test.ts",
        "apps/host/test/fold-usage.test.ts",
        "apps/host/test/memory-log-precheck-pure.test.ts",
        "apps/host/test/task-lifecycle-pure.test.ts",
        "apps/host/test/cleanup.test.ts",
        "apps/host/test/workspace-edit.test.ts",
        "apps/host/test/ssh-config-lexer.test.ts",
        "apps/host/test/ssh-connection-policy.test.ts",
        "apps/host/test/ssh-hosts-unit.test.ts",
        "apps/host/test/ssh-replay-connection.test.ts",
        "apps/host/test/session-resilience.test.ts",
        "apps/host/test/p6-module-boundaries.test.ts",
        "apps/host/test/p6-ssh-disconnect-replay.test.ts",
        "apps/remote/test/workspace-ops.test.ts",
        "packages/native/test",
        "packages/relay-contract/test",
        "packages/relay-core/test",
        "apps/relay-cloudflare/test",
      ],
      { cwd: root, env, stdio: "inherit" },
    );
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  main();
}
