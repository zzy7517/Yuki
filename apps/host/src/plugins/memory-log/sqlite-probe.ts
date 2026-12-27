import { DatabaseSync, constants } from "node:sqlite";
import { isBlankOrCommentTail } from "./readonly-query";
import { inflateSync, deflateSync } from "node:zlib";

/**
 * Verify FTS5 (`unicode61` + `trigram`) insert/update/delete, read-only SQL authorizer,
 * `sourceSQL` multi-statement detection, and deflate blob round-trip via a clean `SAVEPOINT` probe.
 */
export function probeMemoryDatabase(): boolean {
  const probe = new DatabaseSync(":memory:");
  try {
    probe.exec(
      "CREATE VIRTUAL TABLE t_u61 USING fts5(content, tokenize='unicode61')",
    );
    probe.exec(
      "CREATE VIRTUAL TABLE t_tri USING fts5(content, tokenize='trigram')",
    );
    probe.exec("SAVEPOINT sp_selftest");
    probe
      .prepare("INSERT INTO t_u61(rowid, content) VALUES (1, ?)")
      .run("cargo test --release");
    probe
      .prepare("INSERT INTO t_tri(rowid, content) VALUES (1, ?)")
      .run("内存泄漏复现命令");
    const h1 = probe
      .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
      .all('"cargo"');
    const h2 = probe
      .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
      .all('"内存泄漏"');
    probe
      .prepare("UPDATE t_u61 SET content = ? WHERE rowid = 1")
      .run("vitest run --silent");
    probe
      .prepare("UPDATE t_tri SET content = ? WHERE rowid = 1")
      .run("死锁排查手册");
    const u1Old = probe
      .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
      .all('"cargo"');
    const u1New = probe
      .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
      .all('"vitest"');
    const u2Old = probe
      .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
      .all('"内存泄漏"');
    const u2New = probe
      .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
      .all('"死锁排查"');
    probe.prepare("DELETE FROM t_u61 WHERE rowid = 1").run();
    probe.prepare("DELETE FROM t_tri WHERE rowid = 1").run();
    const d1 = probe
      .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
      .all('"vitest"');
    const d2 = probe
      .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
      .all('"死锁排查"');
    probe.exec("ROLLBACK TO SAVEPOINT sp_selftest");
    probe.exec("RELEASE SAVEPOINT sp_selftest");

    // Verify authorizer blocks direct table writes and sourceSQL detects a trailing statement.
    probe.exec("CREATE TABLE t_guard (id INTEGER PRIMARY KEY)");
    probe.setAuthorizer((action) =>
      action === constants.SQLITE_SELECT
        ? constants.SQLITE_OK
        : constants.SQLITE_DENY,
    );
    let writeBlocked = false;
    try {
      probe.prepare("INSERT INTO t_guard VALUES (1)");
    } catch {
      writeBlocked = true;
    }
    const multiSql = "SELECT 1; SELECT 2";
    const singleStmt = probe.prepare(multiSql);
    const multiDetected =
      typeof singleStmt.sourceSQL === "string" &&
      !isBlankOrCommentTail(multiSql.slice(singleStmt.sourceSQL.length));

    const sample = "yuki-memory-log-selftest-payload";
    const blobOk =
      inflateSync(deflateSync(Buffer.from(sample, "utf8"))).toString("utf8") ===
      sample;

    return (
      h1.length === 1 &&
      h2.length === 1 &&
      u1Old.length === 0 &&
      u1New.length === 1 &&
      u2Old.length === 0 &&
      u2New.length === 1 &&
      d1.length === 0 &&
      d2.length === 0 &&
      writeBlocked &&
      multiDetected &&
      blobOk
    );
  } finally {
    probe.close();
  }
}
