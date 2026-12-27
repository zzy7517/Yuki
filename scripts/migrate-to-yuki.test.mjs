import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("migrating store paths preserves literal text in old messages", (t) => {
  const home = mkdtempSync(join(tmpdir(), "review-migrate-"));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  assert.equal(
    execFileSync(process.execPath, ["-p", "require('node:os').homedir()"], {
      env,
      encoding: "utf8",
    }).trim(),
    home,
  );
  const old = join(home, ".setsuna");
  mkdirSync(old);
  const db = new DatabaseSync(join(old, "setsuna.sqlite"));
  const recent = [
    { path: "C:\\Users\\test\\.setsuna-remote\\work", usedAt: 1 },
    { path: "/tmp/.setsuna-card", usedAt: 2 },
  ];
  const message = "The CSS selector is .setsuna-card";
  try {
    db.exec(
      readFileSync(
        new URL("../apps/host/src/migrations/0001-init.sql", import.meta.url),
        "utf8",
      ),
    );
    db.exec(`
      CREATE TABLE task_run(workspace TEXT);
      INSERT INTO task_run VALUES('/remote/.setsuna-remote/tasks/test');
      CREATE TABLE skill(source_kind TEXT, source TEXT);
      INSERT INTO skill VALUES('folder','/me/.setsuna/skills/test'),('git','https://example.org/.setsuna/test');
      INSERT INTO machine(id,kind,name,created_at) VALUES('m','primary','test',1);
      INSERT INTO project(id,machine_id,path,name,created_at,updated_at) VALUES('p','m','/home/demo/.setsuna/test','p',1,1);
      INSERT INTO conversation(id,project_id,kind,name,created_at,updated_at) VALUES('c','p','group','c',1,1);
    `);
    db.prepare(
      "INSERT INTO setting(key,value,updated_at) VALUES('places.recent',?,1)",
    ).run(JSON.stringify(recent));
    db.prepare(
      "INSERT INTO message(id,conversation_id,seq,kind,author,text,created_at,updated_at) VALUES('a','c',1,'message','user',?,1,1)",
    ).run(message);
  } finally {
    db.close();
  }
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL("./migrate-to-yuki.mjs", import.meta.url))],
    { env },
  );
  const migrated = new DatabaseSync(join(home, ".yuki", "yuki.sqlite"), {
    readOnly: true,
  });
  try {
    assert.equal(
      migrated.prepare("SELECT path FROM project").get().path,
      "/home/demo/.yuki/test",
    );
    assert.equal(
      migrated.prepare("SELECT workspace FROM task_run").get().workspace,
      "/remote/.yuki-remote/tasks/test",
    );
    assert.deepEqual(
      migrated
        .prepare("SELECT source FROM skill ORDER BY source_kind")
        .all()
        .map((row) => row.source),
      ["/me/.yuki/skills/test", "https://example.org/.setsuna/test"],
    );
    assert.deepEqual(
      JSON.parse(
        migrated
          .prepare("SELECT value FROM setting WHERE key='places.recent'")
          .get().value,
      ),
      [
        {
          path: recent[0].path.replace(".setsuna-remote", ".yuki-remote"),
          usedAt: 1,
        },
        recent[1],
      ],
    );
    assert.equal(
      migrated.prepare("SELECT text FROM message").get().text,
      message,
    );
  } finally {
    migrated.close();
  }
});
