import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { test } from "node:test";
import {
  checkPrerequisites,
  compareVersionTuples,
  formatSummaryTable,
  parseArgs,
  parseNodeMajor,
  parseOtoolDependencies,
  parseReadelfDependencies,
  parseSqliteVersion,
  selectBuildEnv,
} from "./blood-macos-smoke.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const defaultLinuxSqlite = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const builtBinary = join(repoRoot, "native", "server", "dist", "yuki-server");

test("parseArgs validates flags and rejects unknown or incomplete arguments", () => {
  assert.deepEqual(parseArgs([]), {
    allowLinux: false,
    skipBuild: false,
    binPath: null,
    help: false,
  });
  assert.deepEqual(parseArgs(["--allow-linux", "--skip-build"]), {
    allowLinux: true,
    skipBuild: true,
    binPath: null,
    help: false,
  });
  assert.equal(
    parseArgs(["--bin=/tmp/yuki-server"]).binPath,
    "/tmp/yuki-server",
  );
  assert.throws(() => parseArgs(["--bin"]), /--bin requires/u);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option/u);
});

test("selectBuildEnv picks apple-m1 on darwin arm64 and honors explicit BLOOD_CPU", () => {
  assert.equal(selectBuildEnv("darwin", "arm64", {}).BLOOD_CPU, "apple-m1");
  assert.equal(
    selectBuildEnv("darwin", "arm64", { BLOOD_CPU: "apple-m3" }).BLOOD_CPU,
    "apple-m3",
  );
  assert.equal(selectBuildEnv("darwin", "x64", {}).BLOOD_CPU, "generic");
  assert.equal(selectBuildEnv("linux", "x64", {}).BLOOD_CPU, "generic");
  assert.equal(selectBuildEnv("darwin", "arm64", {}).BLOOD_OFFLINE, "1");
});

test("version parsing helpers handle Node and SQLite versions accurately", () => {
  assert.equal(parseNodeMajor("v24.22.3"), 24);
  assert.equal(parseNodeMajor("v22.11.0"), 22);
  assert.equal(parseNodeMajor("not-a-version"), null);
  assert.equal(parseSqliteVersion("3.50.2 2025-06-28 14:00:48"), "3.50.2");
  assert.equal(parseSqliteVersion("3.34.1"), "3.34.1");
  assert.equal(compareVersionTuples("3.50.2", "3.38.0"), 1);
  assert.equal(compareVersionTuples("3.38.0", "3.38.0"), 0);
  assert.equal(compareVersionTuples("3.34.1", "3.38.0"), -1);
});

test("parseOtoolDependencies accepts pure libSystem.B.dylib and rejects Homebrew or hard-linked libsqlite3", () => {
  const cleanOtool = `
native/server/dist/yuki-server:
\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)
`;
  const clean = parseOtoolDependencies(
    cleanOtool,
    "native/server/dist/yuki-server",
  );
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.libraries, ["/usr/lib/libSystem.B.dylib"]);
  assert.deepEqual(clean.unexpected, []);

  const homebrewLinked = `
native/server/dist/yuki-server:
\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)
\t/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib (compatibility version 9.0.0, current version 9.6.0)
`;
  const badBrew = parseOtoolDependencies(
    homebrewLinked,
    "native/server/dist/yuki-server",
  );
  assert.equal(badBrew.ok, false);
  assert.deepEqual(badBrew.unexpected, [
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
  ]);
  assert.match(badBrew.errors[0], /Unexpected macOS dynamic library/u);

  const systemSqliteHardLink = `
/tmp/yuki-server:
\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)
\t/usr/lib/libsqlite3.dylib (compatibility version 9.0.0, current version 351.5.0)
`;
  const badSqlite = parseOtoolDependencies(
    systemSqliteHardLink,
    "/tmp/yuki-server",
  );
  assert.equal(badSqlite.ok, false);
  assert.deepEqual(badSqlite.unexpected, ["/usr/lib/libsqlite3.dylib"]);

  // Fail closed on empty or unparseable output
  assert.equal(parseOtoolDependencies("").ok, false);
  assert.equal(parseOtoolDependencies("yuki-server:\n").ok, false);
});

test("parseReadelfDependencies accepts pure libc.so.6 and rejects extra NEEDED or RPATH/RUNPATH", () => {
  const cleanElf = `
Dynamic section at offset 0x4df000 contains 21 entries:
  Tag        Type                         Name/Value
 0x0000000000000001 (NEEDED)             Shared library: [libc.so.6]
 0x000000000000000c (INIT)               0x401000
`;
  const clean = parseReadelfDependencies(cleanElf);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.libraries, ["libc.so.6"]);
  assert.deepEqual(clean.unexpected, []);
  assert.deepEqual(clean.rpaths, []);

  const dirtyElf = `
 0x0000000000000001 (NEEDED)             Shared library: [libc.so.6]
 0x0000000000000001 (NEEDED)             Shared library: [libsqlite3.so.0]
 0x000000000000001d (RUNPATH)            Library runpath: [/tmp/custom]
`;
  const dirty = parseReadelfDependencies(dirtyElf);
  assert.equal(dirty.ok, false);
  assert.deepEqual(dirty.unexpected, ["libsqlite3.so.0"]);
  assert.deepEqual(dirty.rpaths, ["RUNPATH=/tmp/custom"]);

  // Fail closed on empty output
  assert.equal(parseReadelfDependencies("").ok, false);
  assert.equal(parseReadelfDependencies("no needed entries").ok, false);
});

function mockExecOk(cmd) {
  if (cmd === "pnpm") {
    return { ok: true, stdout: "12.21.0", stderr: "" };
  }
  if (cmd === "blood") {
    return {
      ok: true,
      stdout: "blood 0.0.25 (store vintage #e480e909)",
      stderr: "",
    };
  }
  if (cmd === "clang") {
    return { ok: true, stdout: "Apple clang version 16.0.0", stderr: "" };
  }
  if (cmd === "sqlite3") {
    return { ok: true, stdout: "3.43.2 2023-10-10", stderr: "" };
  }
  return { ok: false, stdout: "", stderr: `unexpected ${cmd}` };
}

test("checkPrerequisites verifies macOS happy path and reports actionable hints on missing tools", () => {
  const macOk = checkPrerequisites({
    platform: "darwin",
    arch: "arm64",
    nodeVersion: "v24.22.3",
    env: {},
    execCommand: mockExecOk,
    fileExists: () => false,
  });
  assert.equal(macOk.ok, true);
  assert.equal(macOk.checks.length, 6);

  // Fail-closed when YUKI_SQLITE_LIB points to a missing path
  const badSqlite = checkPrerequisites({
    platform: "darwin",
    arch: "arm64",
    nodeVersion: "v24.22.3",
    env: { YUKI_SQLITE_LIB: "/nonexistent/libsqlite3.dylib" },
    execCommand: mockExecOk,
    fileExists: () => false,
  });
  assert.equal(badSqlite.ok, false);
  const sqliteCheck = badSqlite.checks.find((c) => c.name === "sqlite");
  assert.equal(sqliteCheck?.ok, false);
  assert.match(sqliteCheck?.hint ?? "", /brew install sqlite/u);

  // Linux without --allow-linux fails closed with actionable hint
  const linuxBlocked = checkPrerequisites({
    platform: "linux",
    arch: "x64",
    allowLinux: false,
    nodeVersion: "v24.22.3",
    env: { YUKI_SQLITE_LIB: "/tmp/libsqlite3.so.0" },
    execCommand: mockExecOk,
    fileExists: (p) => p === "/tmp/libsqlite3.so.0",
  });
  assert.equal(linuxBlocked.ok, false);
  assert.match(
    linuxBlocked.checks.find((c) => c.name === "platform")?.hint ?? "",
    /--allow-linux/u,
  );

  // Missing tools & old Node report specific hints
  const allMissing = checkPrerequisites({
    platform: "darwin",
    arch: "arm64",
    nodeVersion: "v20.18.0",
    env: {},
    execCommand: () => ({ ok: false, stdout: "", stderr: "not found" }),
    fileExists: () => false,
  });
  assert.equal(allMissing.ok, false);
  for (const name of ["node", "pnpm", "blood", "clang", "sqlite"]) {
    const check = allMissing.checks.find((c) => c.name === name);
    assert.equal(check?.ok, false, `expected ${name} to fail`);
    assert.ok(
      check?.hint && check.hint.length > 10,
      `expected hint for ${name}`,
    );
  }
});

test("formatSummaryTable renders PASS/FAIL rows cleanly", () => {
  const table = formatSummaryTable([
    { name: "prerequisites", status: "PASS", durationMs: 12, detail: "ok" },
    {
      name: "linkage",
      status: "FAIL",
      durationMs: 5,
      detail: "unexpected lib",
    },
  ]);
  assert.match(table, /STATUS\s+STEP/u);
  assert.match(table, /PASS\s+prerequisites\s+12ms\s+ok/u);
  assert.match(table, /FAIL\s+linkage\s+5ms\s+unexpected lib/u);
});

const canRunLinuxE2e =
  process.platform === "linux" &&
  existsSync(builtBinary) &&
  (Boolean(process.env.YUKI_SQLITE_LIB) || existsSync(defaultLinuxSqlite));

test("end-to-end --allow-linux --skip-build smoke against compiled yuki-server in temp dir", {
  skip: !canRunLinuxE2e,
}, () => {
  const sqliteLib = process.env.YUKI_SQLITE_LIB || defaultLinuxSqlite;
  const res = spawnSync(
    process.execPath,
    [
      join(repoRoot, "scripts", "blood-macos-smoke.mjs"),
      "--allow-linux",
      "--skip-build",
      "--bin",
      builtBinary,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        YUKI_SQLITE_LIB: sqliteLib,
      },
    },
  );
  assert.equal(
    res.status,
    0,
    `smoke failed (status=${String(res.status)}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  assert.match(res.stdout, /PASS\s+prerequisites/u);
  assert.match(res.stdout, /PASS\s+linkage\s+\d+ms\s+clean \(libc\.so\.6/u);
  assert.match(res.stdout, /PASS\s+broker-smoke/u);
  assert.match(
    res.stdout,
    /PASS\s+standalone-host\s+\d+ms\s+engine=blood .*ws_hello_ops=60 auth\.status=v1 sigterm=0/u,
  );
  assert.match(res.stdout, /YUKI_BROKER_BACKEND=blood pnpm dev/u);
});
