import { MemoryLogSource } from "../src/memory/log-source";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { HostPluginManager } from "../src/plugins";
import { MemoryLogPlugin } from "../src/plugins/memory-log";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { MemoryLogStore } from "../src/plugins/memory-log/store";
import type { HostSyncResolvers } from "../src/plugins/memory-log/types";

const migrations = loadMigrations(
  fileURLToPath(new URL("../src/migrations/", import.meta.url)),
);
const scope = "project-p";

function fixture() {
  const host = openDatabase(":memory:");
  applyMigrations(host, migrations);
  host.exec(`
    INSERT INTO project(id,project_mode,name,created_at,updated_at) VALUES ('p','git','project',1,1);
    INSERT INTO task(id,project_id,title,created_at,updated_at) VALUES ('a','p','task a',1,1),('b','p','task b',1,1);
    INSERT INTO agent(id,name,runtime,created_at,updated_at) VALUES ('agent','active','test',1,1);
    INSERT INTO conversation(id,project_id,scope,task_id,kind,name,created_at,updated_at)
      VALUES ('ca','p','task','a','group','a',1,1), ('cb','p','task','b','group','b',1,1);
    INSERT INTO session(id,agent_id,conversation_id,purpose,runtime,cwd,created_at,updated_at)
      VALUES ('sa','agent','ca','task','test','.',1,1), ('sb','agent','cb','task','test','.',1,1);
  `);
  const dir = mkdtempSync(join(tmpdir(), "memory-log-cursors-"));
  const index = join(dir, "memory-log.db");
  let log = new MemoryLogStore(index);
  const entry = host.prepare(
    "INSERT INTO session_entry(session_id,seq,entry_id,message,created_at) VALUES(?,?,?,?,?)",
  );
  const activity = host.prepare(
    "INSERT INTO task_activity(id,task_id,kind,actor,created_at,body) VALUES (?,?,'run_failed','agent',?,?)",
  );
  return {
    dir,
    host,
    index,
    append(id: string, seq: number) {
      const output = id + String(seq);
      const message = JSON.stringify({
        role: "toolResult",
        toolName: "run_cmd",
        content: [{ type: "text", text: output }],
      });
      entry.run(`s${id}`, seq, output, message, seq);
      activity.run(output, id, seq, output);
    },
    sync(
      conversationScope: HostSyncResolvers["conversationScope"] = () => scope,
    ) {
      return log.syncFromHost(new MemoryLogSource(host), {
        conversationScope,
        taskScope: () => scope,
      }).syncedEvents;
    },
    events(id: string) {
      return log.history.readWindow([scope], id, 1, 10)?.events;
    },
    precheck(
      query: string,
      options?: Parameters<typeof log.directory.precheck>[2],
    ) {
      return log.directory.precheck([scope], query, options);
    },
    restart() {
      log.close();
      log = new MemoryLogStore(index);
    },
    close() {
      log.close();
      host.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function oldIndex(f: ReturnType<typeof fixture>) {
  f.append("a", 1);
  f.sync();
  f.append("a", 2);
  f.host.exec(`
    WITH RECURSIVE n(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM n WHERE i<1024)
    INSERT INTO session_entry(session_id,seq,entry_id,message,created_at)
      SELECT 'sa',i,'entry-'||i,'{}',i FROM n;
    WITH RECURSIVE n(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM n WHERE i<1024)
    INSERT INTO task_activity(id,task_id,kind,actor,created_at)
      SELECT 'created-'||i,'a','created','user',i FROM n;
  `);
  const db = new DatabaseSync(f.index);
  try {
    db.exec(`
      DELETE FROM meta WHERE key LIKE '%:token';
      UPDATE meta SET value='1024' WHERE key IN ('sync_cursor:session_entry_rowid','sync_cursor:task_activity_rowid');
    `);
  } finally {
    db.close();
  }
}

describe("memory log source cursors", () => {
  it("passes the persisted conversation scope to the memory policy before backfill and keeps free chats out of precheck", () => {
    const f = fixture();
    try {
      f.host.exec(
        "UPDATE conversation SET scope = 'free', task_id = NULL WHERE id = 'ca'",
      );
      const entry = f.host.prepare(
        "INSERT INTO session_entry(session_id,seq,entry_id,message,created_at) VALUES(?,?,?,?,?)",
      );
      entry.run(
        "sa",
        1,
        "free-1",
        JSON.stringify({
          role: "toolResult",
          toolName: "run_cmd",
          content: [
            { type: "text", text: "FreeScopeEntity_093 secret output" },
          ],
        }),
        1,
      );
      entry.run(
        "sb",
        1,
        "proj-1",
        JSON.stringify({
          role: "toolResult",
          toolName: "run_cmd",
          content: [
            { type: "text", text: "ProjScopeEntity_093 visible output" },
          ],
        }),
        1,
      );
      const projectOnly: HostSyncResolvers["conversationScope"] = (row) =>
        row.scope === "free" ? undefined : scope;
      f.sync(projectOnly);
      expect(f.events("conv:ca") ?? []).toHaveLength(0);
      expect(f.events("conv:cb")).toHaveLength(1);
      // Postmortem 093: free conversation carrying project_id must never surface in project precheck.
      expect(f.precheck("FreeScopeEntity_093").clues).toHaveLength(0);
      expect(f.precheck("ProjScopeEntity_093").clues).toHaveLength(1);

      // Once promoted to project scope and synced, precheck surfaces it for other chats,
      // while still excluding it when queried from conv:ca itself.
      f.host.exec("UPDATE conversation SET scope = 'project' WHERE id = 'ca'");
      f.sync(projectOnly);
      expect(f.events("conv:ca")).toHaveLength(1);
      expect(f.precheck("FreeScopeEntity_093").clues).toHaveLength(1);
      expect(
        f.precheck("FreeScopeEntity_093", { currentSessionId: "conv:ca" })
          .clues,
      ).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  it("rolls back events and both source cursors when the final index write fails", () => {
    const f = fixture();
    const raw = new DatabaseSync(f.index);
    try {
      f.append("a", 1);
      expect(f.sync()).toBe(2);
      const cursors = raw.prepare(
        "SELECT key, value FROM meta WHERE key LIKE 'sync_cursor:%' ORDER BY key",
      );
      const before = cursors.all();
      f.append("a", 2);
      raw.exec(`
        CREATE TRIGGER reject_index BEFORE INSERT ON session_index
        WHEN NEW.session_id = 'task:a'
        BEGIN SELECT RAISE(ABORT, 'index interrupted'); END;
      `);
      expect(() => f.sync()).toThrow(/index interrupted/u);
      expect(cursors.all()).toEqual(before);
      expect(f.events("conv:ca")).toHaveLength(1);
      expect(f.events("task:a")).toHaveLength(1);
      raw.exec("DROP TRIGGER reject_index");
      f.restart();
      expect(f.sync()).toBe(2);
      expect(f.sync()).toBe(0);
      expect(f.events("conv:ca")).toHaveLength(2);
      expect(f.events("task:a")).toHaveLength(2);
    } finally {
      raw.close();
      f.close();
    }
  });

  it("makes progress on old gaps despite a different tail on every page", () => {
    const f = fixture();
    try {
      oldIndex(f);
      for (let i = 0; i < 6; i++) {
        f.host.exec(
          "DELETE FROM session_entry WHERE rowid=1024; DELETE FROM task_activity WHERE rowid=1024;",
        );
        f.append("b", i + 1);
        f.sync();
        if (i === 2) {
          f.restart();
        }
      }
      expect(f.events("conv:ca")?.map((e) => e.content)).toEqual(["a1", "a2"]);
      expect(f.events("task:a")?.map((e) => e.content)).toEqual([
        "[run_failed] a1",
        "[run_failed] a2",
      ]);
      expect(f.events("task:b")).toHaveLength(6);
      expect(f.events("conv:cb")).toHaveLength(6);
    } finally {
      f.close();
    }
  });

  it("finishes old pages while idle, pausing timers while disabled", async () => {
    const f = fixture();
    const warn = vi.fn();
    const manager = new HostPluginManager({ dataDir: f.dir, warn });
    const plugin = new MemoryLogPlugin({
      dataDir: f.dir,
      source: new MemoryLogSource(f.host),
      warn,
      resolvers: {
        taskScope: () => scope,
        conversationScope: () => scope,
      },
    });
    manager.register(plugin);
    vi.useFakeTimers();
    try {
      oldIndex(f);
      await manager.enable(plugin.id);
      await manager.disable(plugin.id);
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.events("conv:ca")).toHaveLength(1);
      await manager.enable(plugin.id);
      const db = new DatabaseSync(f.index);
      try {
        db.exec(`CREATE TRIGGER pause_background BEFORE INSERT ON events WHEN NEW.content = 'a2'
          BEGIN SELECT RAISE(ABORT, 'busy background page'); END;`);
        await vi.advanceTimersByTimeAsync(5000);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("busy background page"),
        );
        expect(f.events("conv:ca")).toHaveLength(1);
        db.exec("DROP TRIGGER pause_background");
      } finally {
        db.close();
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.events("conv:ca")).toHaveLength(2);
      expect(f.events("task:a")).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await manager.stop();
      vi.useRealTimers();
      f.close();
    }
  });
  it.each([
    ["conv:ca", ""],
    ["task:a", "[run_failed] "],
  ])("captures a reused tail row in %s even across a pause", (id, prefix) => {
    const f = fixture();
    try {
      f.append("a", 1);
      f.append("b", 1);
      expect(f.sync()).toBe(4);
      const first = f.events(id)?.[0];
      f.host.exec("DELETE FROM task WHERE id='b'");
      f.append("a", 2);
      f.restart();
      f.sync();
      f.append("a", 3);
      f.sync();
      expect(f.events(id)?.map((row) => row.content)).toEqual(
        ["a1", "a2", "a3"].map((value) => prefix + value),
      );
      expect(f.events(id)?.[0]).toEqual(first);
      expect(f.events("conv:cb")).toBeUndefined();
      expect(f.events("task:b")).toBeUndefined();
      expect(f.sync()).toBe(0);
    } finally {
      f.close();
    }
  });

  it("reconciles both sources if their tails shrink or grow past the saved position", () => {
    for (const batch of [1, 3]) {
      const f = fixture();
      try {
        f.append("a", 1);
        f.append("b", 1);
        f.append("b", 2);
        expect(f.sync()).toBe(6);
        f.host.exec("DELETE FROM task WHERE id='b'");
        for (let seq = 2; seq <= batch + 1; seq++) {
          f.append("a", seq);
        }
        expect(f.sync()).toBe(batch * 2);
        expect(f.sync()).toBe(0);
        f.append("a", batch + 2);
        expect(f.sync()).toBe(2);
      } finally {
        f.close();
      }
    }
  });

  it("repairs old cursors in pages across restart without restoring hidden data or changing existing evidence", () => {
    const f = fixture();
    try {
      f.append("a", 1);
      f.append("b", 1);
      f.sync();
      const original = f.events("conv:ca")?.[0];
      f.host.exec("UPDATE task SET archived_at=2 WHERE id='b'");
      f.append("a", 2);
      f.append("b", 2);
      // Simulate an old index whose numeric cursors passed both missing records.
      f.host.exec(`
        WITH RECURSIVE n(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM n WHERE i<400)
        INSERT INTO session_entry(session_id,seq,entry_id,message,created_at)
          SELECT 'sa',i,'entry-'||i,'{}',i FROM n;
        WITH RECURSIVE n(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM n WHERE i<400)
        INSERT INTO task_activity(id,task_id,kind,actor,created_at)
          SELECT 'created-'||i,'a','created','user',i FROM n;
      `);
      const raw = new DatabaseSync(f.index);
      try {
        raw.exec(`
          DELETE FROM meta WHERE key NOT IN ('sync_cursor:session_entry_rowid','sync_cursor:task_activity_rowid');
          UPDATE meta SET value='402';
        `);
        expect(f.sync()).toBe(0);
        f.restart();
        f.append("a", 401);
        raw.exec(`
          CREATE TRIGGER interrupt_repair BEFORE INSERT ON events WHEN NEW.content = '[run_failed] a2'
          BEGIN SELECT RAISE(ABORT,'repair interrupted'); END;
        `);
        expect(() => f.sync()).toThrow(/repair interrupted/u);
        raw.exec("DROP TRIGGER interrupt_repair");
      } finally {
        raw.close();
      }
      f.restart();
      expect(f.sync()).toBe(4);
      expect(f.events("conv:ca")?.[0]).toEqual(original);
      expect(f.events("conv:ca")?.map((row) => row.content)).toEqual([
        "a1",
        "a2",
        "a401",
      ]);
      expect(f.events("task:a")?.map((row) => row.content)).toEqual([
        "[run_failed] a1",
        "[run_failed] a2",
        "[run_failed] a401",
      ]);
      expect(f.events("conv:cb")).toBeUndefined();
      expect(f.events("task:b")).toBeUndefined();
      expect(f.sync()).toBe(0);
    } finally {
      f.close();
    }
  });
});
