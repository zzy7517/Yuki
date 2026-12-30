/*
 * Wave 4 Track 4 (N7 / T01):
 * Real Node <-> Blood Cross-Engine Product SQLite Handover, Migration SHA-256 Parity,
 * Exclusive Host Ownership Lock, Failure Refusal, and Downgrade Guard E2E Tests.
 *
 * Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyMigrations,
  type DB,
  loadMigrations,
  openDatabase,
} from "./host-database";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
const libraryMigrationsDir = `${repoRoot}/packages/machine-library/src/migrations`;
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const testToken = randomBytes(32).toString("hex");
const probeHeaders = {
  authorization: `Bearer ${testToken}`,
  "content-type": "application/json",
};
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

function requirePresent<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`expected ${label} to be present`);
  }
  return value;
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError(`expected JSON object, got ${typeof parsed}`);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    out[k] = v;
  }
  return out;
}

async function fetchJsonRecord(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, init);
  const text = await res.text();
  return { status: res.status, body: parseJsonRecord(text) };
}

function numberField(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== "number") {
    throw new TypeError(`expected numeric field '${key}', got ${typeof v}`);
  }
  return v;
}

function bloodEnv(
  overrides?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (overrides !== undefined) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }
  return env;
}

function readSessionRow(db: DB, id: string) {
  const row: unknown = db
    .prepare(
      "SELECT agent_id, conversation_id, last_seq, remote_seq, usage_seq, charged_usage FROM session WHERE id = ?",
    )
    .get(id);
  if (
    typeof row !== "object" ||
    row === null ||
    !("agent_id" in row) ||
    typeof row.agent_id !== "string" ||
    !("last_seq" in row) ||
    typeof row.last_seq !== "number"
  ) {
    return undefined;
  }
  const conversationId =
    "conversation_id" in row && typeof row.conversation_id === "string"
      ? row.conversation_id
      : null;
  const remoteSeq =
    "remote_seq" in row && typeof row.remote_seq === "number"
      ? row.remote_seq
      : null;
  const usageSeq =
    "usage_seq" in row && typeof row.usage_seq === "number"
      ? row.usage_seq
      : null;
  const chargedRaw =
    "charged_usage" in row && typeof row.charged_usage === "string"
      ? row.charged_usage
      : null;
  const chargedUsage: unknown =
    chargedRaw === null ? null : JSON.parse(chargedRaw);
  return {
    agentId: row.agent_id,
    conversationId,
    lastSeq: row.last_seq,
    remoteSeq,
    usageSeq,
    chargedUsage,
  };
}

function appendNodeTurn(db: DB, turn: number, text: string): void {
  const row = requirePresent(readSessionRow(db, "chat"), "session chat");
  const seq = turn * 2;
  const entrySeq = row.lastSeq + 1;
  const message = JSON.stringify({
    id: `node-reply-${String(turn)}`,
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: seq,
    status: "complete",
  });
  db.exec("BEGIN");
  try {
    db.prepare(
      "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run("chat", entrySeq, `node-entry-${String(turn)}`, message, seq);
    db.prepare(
      `INSERT INTO usage (at, session_id, agent_id, conversation_id, task_id, task_run_id,
        provider, model, input, output, cache_read, cache_write, cache_write_1h, reasoning, total, cache_reported,
        cost, price_known, provider_cost, status, error, native_root, thread_id, parent_thread_id, turn_id, request_key, usage_source)
       VALUES (?, ?, ?, ?, NULL, NULL, 'claude', 'model', 10, 1, 0, 0, 0, NULL, 11, 0, 0, 0, 0, 'ok', NULL, 'native', 'native', NULL, NULL, ?, 'delta')`,
    ).run(
      100,
      "chat",
      row.agentId,
      row.conversationId,
      `node-req-${String(turn)}`,
    );
    db.prepare(
      "UPDATE session SET last_seq = ?, remote_seq = ?, usage_seq = ?, charged_usage = ?, updated_at = 100 WHERE id = ?",
    ).run(
      entrySeq,
      seq,
      seq,
      JSON.stringify({ root: { input: 10 * turn, output: turn } }),
      "chat",
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function computeExpectedMigrationsDigest(): {
  count: number;
  latestId: string;
  latestSha256: string;
  digest: string;
} {
  const migs = loadMigrations(migrationsDir);
  const hash = createHash("sha256");
  let latestId = "";
  let latestSha256 = "";
  for (const m of migs) {
    const sum = createHash("sha256").update(m.sql).digest("hex");
    hash.update(m.id).update("\0").update(sum).update("\n");
    latestId = m.id;
    latestSha256 = sum;
  }
  return {
    count: migs.length,
    latestId,
    latestSha256,
    digest: hash.digest("hex"),
  };
}

function copyAllMigrationsTo(targetDir: string): void {
  mkdirSync(targetDir, { recursive: true });
  for (const name of readdirSync(migrationsDir)) {
    copyFileSync(`${migrationsDir}/${name}`, `${targetDir}/${name}`);
  }
  for (const name of readdirSync(libraryMigrationsDir)) {
    if (name.endsWith(".sql")) {
      copyFileSync(`${libraryMigrationsDir}/${name}`, `${targetDir}/${name}`);
    }
  }
}

describe.skipIf(process.platform === "win32")(
  "N7 standalone Blood Host boot, 85-migration SQLite parity, and Node<->Blood handover/rollback gate",
  () => {
    const dirs: string[] = [];
    const children: ChildProcess[] = [];

    afterEach(async () => {
      for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await new Promise<void>((resolve) => {
            child.once("exit", () => {
              resolve();
            });
          });
        }
      }
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function makeTempDir(prefix: string): string {
      const dir = mkdtempSync(`${tempBaseDir}/${prefix}`);
      dirs.push(dir);
      return dir;
    }

    async function bootBloodHost(opts: {
      dataDir: string;
      migsDir: string;
      readyFile: string;
      env?: NodeJS.ProcessEnv;
      extraArgs?: readonly string[];
    }): Promise<{
      child: ChildProcess;
      ready: Record<string, unknown>;
      port: number;
      exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
      output: () => string;
    }> {
      const child = spawn(
        bloodServerBin,
        [
          "host",
          "--data-dir",
          opts.dataDir,
          "--migrations-dir",
          opts.migsDir,
          "--port",
          "0",
          "--ready-file",
          opts.readyFile,
          ...(opts.extraArgs ?? []),
        ],
        {
          cwd: repoRoot,
          env: opts.env ?? bloodEnv({ YUKI_N7_TEST_TOKEN: testToken }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      children.push(child);
      let combined = "";
      child.stdout.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf8");
      });
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("exit", (code, signal) => {
          resolve({ code, signal });
        });
      });

      await vi.waitFor(
        () => {
          if (child.exitCode !== null) {
            throw new Error(
              `yuki-server host exited early (${String(child.exitCode)}): ${combined}`,
            );
          }
          expect(existsSync(opts.readyFile)).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );

      const ready = parseJsonRecord(readFileSync(opts.readyFile, "utf8"));
      return {
        child,
        ready,
        port: numberField(ready, "port"),
        exited,
        output: () => combined,
      };
    }

    const test = it.skipIf(!requireBloodBin && !existsSync(bloodServerBin));

    test("1. Node -> Blood -> Node full cross-engine handover preserves all 85 SHA-256 migrations, transcripts, usage, cursors, and enforces exclusive host.lock", async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dataDir = makeTempDir("yuki-n7-handover-");
      const dbPath = `${dataDir}/yuki.sqlite`;
      const expectedMigs = computeExpectedMigrationsDigest();

      // Step 1: Boot real Node db.ts + SessionStore -> migrate to 0085 & commit Turn 1 ("Before").
      {
        const db = openDatabase(dbPath);
        try {
          const applied = applyMigrations(db, loadMigrations(migrationsDir));
          expect(applied).toHaveLength(expectedMigs.count);
          expect(applied.at(-1)).toBe("0085-blood-native-tables");
          db.exec(`
            INSERT INTO agent (id, name, runtime, created_at, updated_at)
              VALUES ('a-n7', 'N7 Agent', 'claude', 1, 1);
            INSERT INTO project (id, project_mode, machine_id, name, kind, created_at, updated_at)
              VALUES ('p-node', 'git', NULL, 'Node Project', 'project', 1, 1);
            INSERT INTO conversation (id, project_id, kind, name, scope, created_at, updated_at)
              VALUES ('c-node', 'p-node', 'group', 'Node Chat', 'project', 1, 1);
            INSERT INTO session (id, agent_id, conversation_id, project_id, runtime, native_id, cwd, created_at, updated_at)
              VALUES ('chat', 'a-n7', 'c-node', 'p-node', 'claude', 'native', '.', 1, 1);
            INSERT INTO usage_turn (session_id, thread_id, turn_id, task_run_id)
              VALUES ('chat', 'native', 'node-turn-1', 'run-node-1');
          `);
          appendNodeTurn(db, 1, "Before");
        } finally {
          db.close();
        }
      }

      // Step 2: Boot compiled Blood `yuki-server host` against the EXACT Node-migrated DB.
      const readyFile = `${dataDir}/ready.json`;
      const host = await bootBloodHost({
        dataDir,
        migsDir: migrationsDir,
        readyFile,
      });

      expect(host.port).toBeGreaterThan(0);
      expect(host.ready).toMatchObject({
        ready: true,
        engine: "blood",
        pid: host.child.pid,
        port: host.port,
        schemaMigrations: expectedMigs.count,
        latestMigrationId: expectedMigs.latestId,
        latestMigrationSha256: expectedMigs.latestSha256,
      });

      // Verify /health, /up, /version, /ready, and /api/n7/status.
      const base = `http://127.0.0.1:${String(host.port)}`;
      const upRes = await fetch(`${base}/up`);
      expect(upRes.status).toBe(200);
      expect(await upRes.text()).toBe("ok\n");

      const healthRes = await fetchJsonRecord(`${base}/health`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.body).toMatchObject({
        ok: true,
        status: "ok",
        engine: "blood",
        pid: host.child.pid,
      });

      const versionRes = await fetchJsonRecord(`${base}/version`);
      expect(versionRes.status).toBe(200);
      expect(versionRes.body).toMatchObject({
        name: "yuki",
        engine: "blood",
        pid: host.child.pid,
      });

      const readyRes = await fetchJsonRecord(`${base}/ready`);
      expect(readyRes.status).toBe(200);
      expect(readyRes.body).toMatchObject({
        ready: true,
        pid: host.child.pid,
        port: host.port,
        lockOwnerPid: host.child.pid,
        schemaMigrations: expectedMigs.count,
        latestMigrationId: expectedMigs.latestId,
        latestMigrationSha256: expectedMigs.latestSha256,
      });

      const statusBefore = await fetchJsonRecord(`${base}/api/n7/status`, {
        headers: probeHeaders,
      });
      expect(statusBefore.status).toBe(200);
      expect(statusBefore.body).toMatchObject({
        engine: "blood",
        pid: host.child.pid,
        port: host.port,
        lockOwnerPid: host.child.pid,
        schemaMigrations: expectedMigs.count,
        latestMigrationId: expectedMigs.latestId,
        latestMigrationSha256: expectedMigs.latestSha256,
        migrationsDigest: expectedMigs.digest,
        counts: {
          agents: 1,
          projects: 1,
          conversations: 1,
          sessions: 1,
          sessionEntries: 1,
          usageRows: 1,
          usageTurns: 1,
        },
      });

      // Execute a Blood-side committed session/usage write + project/conversation write.
      const commitPayload = {
        sessionId: "chat",
        entryId: "blood-entry-2",
        text: "During (blood)",
        turnId: "blood-turn-2",
        threadId: "native",
        taskRunId: "run-blood-2",
        requestKey: "blood-turn-2:4:0",
        provider: "claude",
        model: "model",
        input: 10,
        output: 1,
        remoteSeq: 4,
        usageSeq: 4,
        chargedInput: 20,
        chargedOutput: 2,
        at: 200,
      };
      const commitRes = await fetchJsonRecord(`${base}/api/n7/commit-turn`, {
        method: "POST",
        headers: probeHeaders,
        body: JSON.stringify(commitPayload),
      });
      expect(commitRes.status).toBe(200);
      expect(commitRes.body).toEqual({
        ok: true,
        sessionId: "chat",
        entrySeq: 2,
        remoteSeq: 4,
        usageSeq: 4,
        usageInserted: 1,
      });

      // Replay of the exact same commit must be idempotent (0 duplicate rows).
      const replayRes = await fetchJsonRecord(`${base}/api/n7/commit-turn`, {
        method: "POST",
        headers: probeHeaders,
        body: JSON.stringify(commitPayload),
      });
      expect(replayRes.status).toBe(200);
      expect(replayRes.body).toMatchObject({
        ok: true,
        entrySeq: 2,
        remoteSeq: 4,
        usageSeq: 4,
        usageInserted: 0,
      });

      // Stale replay of an earlier turn MUST NOT rewind remote_seq, usage_seq, or charged_usage!
      const staleReplayRes = await fetchJsonRecord(
        `${base}/api/n7/commit-turn`,
        {
          method: "POST",
          headers: probeHeaders,
          body: JSON.stringify({
            ...commitPayload,
            entryId: "blood-entry-2",
            remoteSeq: 2,
            usageSeq: 2,
            chargedInput: 10,
            chargedOutput: 1,
            at: 120,
          }),
        },
      );
      expect(staleReplayRes.status).toBe(200);
      expect(staleReplayRes.body).toMatchObject({
        ok: true,
        entrySeq: 2,
        remoteSeq: 4,
        usageSeq: 4,
        usageInserted: 0,
      });

      // Reusing an entry ID cannot issue another charge or advance cursors.
      for (const patch of [
        { remoteSeq: 99, usageSeq: 99, requestKey: "another-request" },
        { remoteSeq: 4, usageSeq: 4, entryId: "another-entry" },
        { remoteSeq: 6, usageSeq: 6, entryId: "duplicate-request" },
      ]) {
        const conflict = await fetchJsonRecord(`${base}/api/n7/commit-turn`, {
          method: "POST",
          headers: probeHeaders,
          body: JSON.stringify({ ...commitPayload, ...patch }),
        });
        expect.soft(conflict.status).toBe(409);
      }

      const unauthorized = await fetchJsonRecord(`${base}/api/n7/commit-turn`, {
        method: "POST",
        body: JSON.stringify(commitPayload),
      });
      expect(unauthorized.status).toBe(403);

      const projRes = await fetchJsonRecord(`${base}/api/n7/project`, {
        method: "POST",
        headers: probeHeaders,
        body: JSON.stringify({
          projectId: "p-blood",
          projectName: "Blood Project",
          conversationId: "c-blood",
          conversationName: "Blood Chat",
          at: 210,
        }),
      });
      expect(projRes.status).toBe(200);
      expect(projRes.body).toEqual({
        ok: true,
        projectId: "p-blood",
        conversationId: "c-blood",
      });

      const statusAfter = await fetchJsonRecord(`${base}/api/n7/status`, {
        headers: probeHeaders,
      });
      expect(statusAfter.status).toBe(200);
      expect(statusAfter.body.counts).toEqual({
        agents: 1,
        projects: 2,
        conversations: 2,
        sessions: 1,
        sessionEntries: 2,
        usageRows: 2,
        usageTurns: 2,
      });

      // Exclusive lock check A: second Blood Host on same dataDir is blocked and NEVER publishes ready.
      const contenderReady = `${dataDir}/contender-ready.json`;
      const contender = spawnSync(
        bloodServerBin,
        [
          "host",
          "--data-dir",
          dataDir,
          "--migrations-dir",
          migrationsDir,
          "--port",
          "0",
          "--ready-file",
          contenderReady,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(contender.status).not.toBe(0);
      expect(existsSync(contenderReady)).toBe(false);
      expect(contender.stderr).toMatch(
        /exclusive lock|host\.lock|Another Yuki host/iu,
      );

      // Exclusive lock check B: concurrent Node Host lock acquisition on host.lock is ALSO blocked!
      const nodeLock = new DatabaseSync(`${dataDir}/host.lock`);
      try {
        expect(() => {
          nodeLock.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
        }).toThrow(/locked/iu);
      } finally {
        nodeLock.close();
      }

      // Gracefully stop Blood Host via SIGTERM -> clean exit 0, WAL checkpointed, lock released.
      host.child.kill("SIGTERM");
      expect(await host.exited).toEqual({ code: 0, signal: null });
      await expect(fetch(`${base}/health`)).rejects.toThrow();

      // Verify reverse mutual exclusion: while Node holds host.lock (shared lock as in host.ts),
      // Blood Host MUST refuse startup without binding HTTP or writing ready-file!
      const nodeLockAfter = new DatabaseSync(`${dataDir}/host.lock`);
      try {
        nodeLockAfter.exec("BEGIN; SELECT count(*) FROM sqlite_schema;");
        const blockedReady = `${dataDir}/blocked-by-node-ready.json`;
        const blockedRun = spawnSync(
          bloodServerBin,
          [
            "host",
            "--data-dir",
            dataDir,
            "--migrations-dir",
            migrationsDir,
            "--port",
            "0",
            "--ready-file",
            blockedReady,
          ],
          { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
        );
        expect(blockedRun.status).not.toBe(0);
        expect(existsSync(blockedReady)).toBe(false);
        expect(blockedRun.stderr).toMatch(
          /exclusive lock|host\.lock|Another Yuki host/iu,
        );
        nodeLockAfter.exec("ROLLBACK;");
      } finally {
        nodeLockAfter.close();
      }

      // Step 3: Re-open the SAME SQLite file with real Node db.ts + SessionStore!
      {
        const db = openDatabase(dbPath);
        try {
          expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
            integrity_check: "ok",
          });
          expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
          expect(applyMigrations(db, loadMigrations(migrationsDir))).toEqual(
            [],
          );

          const rec = requirePresent(
            readSessionRow(db, "chat"),
            "session chat",
          );
          expect(rec).toMatchObject({
            lastSeq: 2,
            remoteSeq: 4,
            usageSeq: 4,
            chargedUsage: { root: { input: 20, output: 2 } },
          });

          const entryCount = db
            .prepare(
              "SELECT COUNT(*) AS n FROM session_entry WHERE session_id = 'chat'",
            )
            .get();
          expect(entryCount).toEqual({ n: 2 });
          expect(
            db
              .prepare(
                "SELECT seq, json_extract(message, '$.content[0].text') AS text FROM session_entry ORDER BY seq",
              )
              .all(),
          ).toEqual([
            { seq: 1, text: "Before" },
            { seq: 2, text: "During (blood)" },
          ]);

          expect(
            db.prepare("SELECT input, output FROM usage ORDER BY id").all(),
          ).toEqual([
            { input: 10, output: 1 },
            { input: 10, output: 1 },
          ]);
          expect(
            db
              .prepare(
                "SELECT turn_id, task_run_id FROM usage_turn ORDER BY turn_id",
              )
              .all(),
          ).toEqual([
            { turn_id: "blood-turn-2", task_run_id: "run-blood-2" },
            { turn_id: "node-turn-1", task_run_id: "run-node-1" },
          ]);
          expect(
            db.prepare("SELECT id, name FROM project ORDER BY id").all(),
          ).toEqual([
            { id: "p-blood", name: "Blood Project" },
            { id: "p-node", name: "Node Project" },
          ]);

          // Node continues writing Turn 3 ("Recovered") after same-schema handover!
          appendNodeTurn(db, 3, "Recovered");
          expect(
            db
              .prepare(
                "SELECT seq, json_extract(message, '$.content[0].text') AS text FROM session_entry ORDER BY seq",
              )
              .all(),
          ).toEqual([
            { seq: 1, text: "Before" },
            { seq: 2, text: "During (blood)" },
            { seq: 3, text: "Recovered" },
          ]);
        } finally {
          db.close();
        }
      }
    });

    test("2. Fresh Blood migration matches Node SHA-256 byte-for-byte, and tampered/broken/unknown migrations refuse startup without publishing readiness", async () => {
      const dataDir = makeTempDir("yuki-n7-fresh-");
      const readyFile = `${dataDir}/ready.json`;
      const expectedMigs = computeExpectedMigrationsDigest();

      // Fresh DB created & migrated entirely by Blood Host!
      const host = await bootBloodHost({
        dataDir,
        migsDir: migrationsDir,
        readyFile,
      });
      expect(host.ready.schemaMigrations).toBe(expectedMigs.count);
      host.child.kill("SIGTERM");
      expect(await host.exited).toEqual({ code: 0, signal: null });

      const dbPath = `${dataDir}/yuki.sqlite`;
      // Verify Node accepts ALL 85 Blood-written migration checksums byte-for-byte!
      {
        const db = openDatabase(dbPath);
        try {
          expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
            integrity_check: "ok",
          });
          expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
          const shipped = loadMigrations(migrationsDir);
          expect(applyMigrations(db, shipped)).toEqual([]);
          expect(
            db
              .prepare("SELECT id, checksum FROM schema_migration ORDER BY id")
              .all(),
          ).toEqual(
            shipped.map(({ id, sql }) => ({
              id,
              checksum: createHash("sha256").update(sql).digest("hex"),
            })),
          );
          db.exec(`
            INSERT INTO agent (id, name, runtime, created_at, updated_at)
              VALUES ('a1', 'Kept', 'claude', 1, 1);
            INSERT INTO session (id, agent_id, runtime, native_id, cwd, created_at, updated_at)
              VALUES ('s1', 'a1', 'claude', 'n1', '.', 1, 1);
          `);
        } finally {
          db.close();
        }
      }

      // Failure refusal A: tampered migration checksum (0025-mcp-catalog.sql modified).
      const tamperedMigs = makeTempDir("yuki-n7-tampered-migs-");
      copyAllMigrationsTo(tamperedMigs);
      const target0025 = `${tamperedMigs}/0025-mcp-catalog.sql`;
      writeFileSync(
        target0025,
        `${readFileSync(target0025, "utf8")}\n-- tampered`,
      );
      const badReadyA = `${dataDir}/bad-ready-a.json`;
      const tamperRun = spawnSync(
        bloodServerBin,
        [
          "host",
          "--data-dir",
          dataDir,
          "--migrations-dir",
          tamperedMigs,
          "--port",
          "0",
          "--ready-file",
          badReadyA,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(tamperRun.status).not.toBe(0);
      expect(existsSync(badReadyA)).toBe(false);
      expect(tamperRun.stderr).toContain(
        "0025-mcp-catalog changed after it was applied",
      );

      // Failure refusal B: broken SQL rebuild migration (0086-broken-rebuild.sql violating FK).
      const brokenMigs = makeTempDir("yuki-n7-broken-migs-");
      copyAllMigrationsTo(brokenMigs);
      writeFileSync(
        `${brokenMigs}/0086-broken-rebuild.sql`,
        `-- rebuild: foreign keys off
CREATE TABLE broken_table (id INTEGER PRIMARY KEY);
UPDATE session SET agent_id = 'missing-agent';
`,
      );
      const badReadyB = `${dataDir}/bad-ready-b.json`;
      const brokenRun = spawnSync(
        bloodServerBin,
        [
          "host",
          "--data-dir",
          dataDir,
          "--migrations-dir",
          brokenMigs,
          "--port",
          "0",
          "--ready-file",
          badReadyB,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(brokenRun.status).not.toBe(0);
      expect(existsSync(badReadyB)).toBe(false);
      expect(brokenRun.stderr).toContain("0086-broken-rebuild");

      // Original DB must remain completely intact, rolled back, and readable by Node!
      {
        const db = openDatabase(dbPath);
        try {
          expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
            integrity_check: "ok",
          });
          expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
          expect(
            db
              .prepare(
                "SELECT name FROM sqlite_schema WHERE name = 'broken_table'",
              )
              .get(),
          ).toBeUndefined();
          expect(
            db.prepare("SELECT agent_id FROM session WHERE id = 's1'").get(),
          ).toEqual({ agent_id: "a1" });
          expect(applyMigrations(db, loadMigrations(migrationsDir))).toEqual(
            [],
          );
        } finally {
          db.close();
        }
      }

      // Failure refusal C: unknown migration on a DELETE-journal DB refuses startup with ZERO disk mutation (bytes 18-19 stay 0101)!
      const unknownDir = makeTempDir("yuki-n7-unknown-");
      const unknownDbPath = `${unknownDir}/yuki.sqlite`;
      copyFileSync(dbPath, unknownDbPath);
      {
        const db = new DatabaseSync(unknownDbPath);
        try {
          db.exec("PRAGMA journal_mode = DELETE;");
          db.exec(
            "INSERT INTO schema_migration (id, checksum, applied_at) VALUES ('0099-future-only', 'deadbeef', 999);",
          );
        } finally {
          db.close();
        }
      }
      const beforeBytes = readFileSync(unknownDbPath);
      expect(beforeBytes[18]).toBe(1);
      expect(beforeBytes[19]).toBe(1);
      const beforeSha = createHash("sha256").update(beforeBytes).digest("hex");
      const badReadyC = `${unknownDir}/bad-ready-c.json`;
      const unknownRun = spawnSync(
        bloodServerBin,
        [
          "host",
          "--data-dir",
          unknownDir,
          "--migrations-dir",
          migrationsDir,
          "--port",
          "0",
          "--ready-file",
          badReadyC,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(unknownRun.status).not.toBe(0);
      expect(existsSync(badReadyC)).toBe(false);
      expect(unknownRun.stderr).toContain(
        "unknown migration '0099-future-only'",
      );
      const afterBytes = readFileSync(unknownDbPath);
      expect(afterBytes[18]).toBe(1);
      expect(afterBytes[19]).toBe(1);
      expect(createHash("sha256").update(afterBytes).digest("hex")).toBe(
        beforeSha,
      );

      // Failure refusal C2: missing --migrations-dir on fresh dataDir must NOT create yuki.sqlite!
      const missingMigsDataDir = makeTempDir("yuki-n7-missing-migs-");
      const missingMigsRun = spawnSync(
        bloodServerBin,
        [
          "host",
          "--data-dir",
          missingMigsDataDir,
          "--migrations-dir",
          `${missingMigsDataDir}/does-not-exist`,
          "--port",
          "0",
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(missingMigsRun.status).not.toBe(0);
      expect(existsSync(`${missingMigsDataDir}/yuki.sqlite`)).toBe(false);

      // Failure refusal D: invalid explicit YUKI_SQLITE_LIB must fail closed (never fall back).
      const failClosedRun = spawnSync(
        bloodServerBin,
        ["db-check", "--db", dbPath, "--migrations-dir", migrationsDir],
        {
          cwd: repoRoot,
          env: bloodEnv({ YUKI_SQLITE_LIB: "/nonexistent/libsqlite3.so.0" }),
          encoding: "utf8",
        },
      );
      expect(failClosedRun.status).not.toBe(0);

      // Bundled sibling <exe-dir>/libsqlite3.so.0 discovery works with YUKI_SQLITE_LIB unset.
      const sqliteLib = process.env.YUKI_SQLITE_LIB;
      if (process.platform === "linux" && sqliteLib !== undefined) {
        const bundleDir = makeTempDir("yuki-n7-bundle-");
        const bundledExe = `${bundleDir}/yuki-server`;
        const bundledLib = `${bundleDir}/libsqlite3.so.0`;
        copyFileSync(bloodServerBin, bundledExe);
        copyFileSync(sqliteLib, bundledLib);
        const siblingRun = spawnSync(
          bundledExe,
          ["db-check", "--db", dbPath, "--migrations-dir", migrationsDir],
          {
            cwd: repoRoot,
            env: bloodEnv({ YUKI_SQLITE_LIB: undefined }),
            encoding: "utf8",
          },
        );
        expect(siblingRun.status).toBe(0);
        const siblingJson = parseJsonRecord(siblingRun.stdout.trim());
        expect(siblingJson).toMatchObject({
          ok: true,
          migrations: expectedMigs.count,
        });
      }
    });

    test("3. yuki-server db-check allows same-schema rollback preserving [Before, During, Recovered] and hard-blocks automatic downgrade on DDL/migration/FK changes (Postmortem 161)", () => {
      const workDir = makeTempDir("yuki-n7-dbcheck-");
      const dbPath = `${workDir}/yuki.sqlite`;
      const snapPath = `${workDir}/pre-upgrade.snapshot.json`;

      // Create baseline 0085 DB with "Before" agent.
      {
        const db = openDatabase(dbPath);
        try {
          applyMigrations(db, loadMigrations(migrationsDir));
          db.exec(`
            INSERT INTO agent (id, name, runtime, created_at, updated_at)
              VALUES ('a-before', 'Before', 'claude', 1, 1);
          `);
        } finally {
          db.close();
        }
      }

      // Capture pre-upgrade schema + migration snapshot.
      const snapRes = spawnSync(
        bloodServerBin,
        [
          "db-check",
          "--db",
          dbPath,
          "--migrations-dir",
          migrationsDir,
          "--write-snapshot",
          snapPath,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(snapRes.status).toBe(0);
      expect(parseJsonRecord(snapRes.stdout.trim())).toMatchObject({
        ok: true,
        downgradeSafe: false,
        snapshotMatched: false,
      });
      const baseline = readFileSync(snapPath, "utf8").trim();
      const snapshot = parseJsonRecord(baseline);
      const expected = computeExpectedMigrationsDigest();
      expect(snapshot).toMatchObject({
        migrationCount: expected.count,
        latestMigrationId: expected.latestId,
        latestMigrationSha256: expected.latestSha256,
      });
      const invalidPath = `${workDir}/invalid.snapshot.json`;
      for (const invalid of [
        baseline.slice(0, -1),
        `${baseline}{}`,
        JSON.stringify({ ...snapshot, latestMigrationId: "other" }),
        JSON.stringify({ ...snapshot, latestMigrationSha256: "other" }),
      ]) {
        writeFileSync(invalidPath, invalid);
        const rejected = spawnSync(
          bloodServerBin,
          [
            "db-check",
            "--db",
            dbPath,
            "--migrations-dir",
            migrationsDir,
            "--snapshot",
            invalidPath,
          ],
          { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
        );
        expect(rejected.status, rejected.stdout).toBe(1);
        expect(rejected.stdout).not.toContain('"downgradeSafe":true');
      }

      // Candidate writes "During" with unchanged schema -> db-check MUST pass and preserve [Before, During]!
      {
        const db = openDatabase(dbPath);
        try {
          db.exec(`
            INSERT INTO agent (id, name, runtime, created_at, updated_at)
              VALUES ('a-during', 'During', 'claude', 2, 2);
          `);
        } finally {
          db.close();
        }
      }
      const sameSchemaRes = spawnSync(
        bloodServerBin,
        [
          "db-check",
          "--db",
          dbPath,
          "--migrations-dir",
          migrationsDir,
          "--snapshot",
          snapPath,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(sameSchemaRes.status).toBe(0);
      expect(parseJsonRecord(sameSchemaRes.stdout.trim())).toMatchObject({
        ok: true,
        downgradeSafe: true,
        integrityOk: true,
        foreignKeysOk: true,
        migrationsValid: true,
        snapshotMatched: true,
      });

      // Old engine resumes on live DB and writes "Recovered" -> [Before, During, Recovered] intact!
      {
        const db = openDatabase(dbPath);
        try {
          db.exec(`
            INSERT INTO agent (id, name, runtime, created_at, updated_at)
              VALUES ('a-rec', 'Recovered', 'claude', 3, 3);
          `);
          expect(
            db
              .prepare("SELECT name FROM agent ORDER BY created_at")
              .all()
              .map((r) => String(r.name)),
          ).toEqual(["Before", "During", "Recovered"]);
        } finally {
          db.close();
        }
      }

      // Case A: Unrecorded DDL (extra table) -> HARD BLOCK automatic downgrade!
      const ddlCopy = `${workDir}/ddl-changed.sqlite`;
      copyFileSync(dbPath, ddlCopy);
      {
        const db = openDatabase(ddlCopy);
        try {
          db.exec("CREATE TABLE candidate_only (id INTEGER PRIMARY KEY);");
        } finally {
          db.close();
        }
      }
      const ddlRes = spawnSync(
        bloodServerBin,
        [
          "db-check",
          "--db",
          ddlCopy,
          "--migrations-dir",
          migrationsDir,
          "--snapshot",
          snapPath,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(ddlRes.status).toBe(1);
      const ddlJson = parseJsonRecord(ddlRes.stdout.trim());
      expect(ddlJson).toMatchObject({
        ok: false,
        downgradeSafe: false,
        snapshotMatched: false,
      });
      expect(String(ddlJson.reason)).toContain(
        "sqlite_schema definitions changed",
      );

      // Case B: Migration digest / checksum changed -> HARD BLOCK automatic downgrade!
      const migCopy = `${workDir}/mig-changed.sqlite`;
      copyFileSync(dbPath, migCopy);
      {
        const db = openDatabase(migCopy);
        try {
          db.exec(
            "UPDATE schema_migration SET checksum = 'drifted' WHERE id = '0001-init';",
          );
        } finally {
          db.close();
        }
      }
      const migRes = spawnSync(
        bloodServerBin,
        [
          "db-check",
          "--db",
          migCopy,
          "--migrations-dir",
          migrationsDir,
          "--snapshot",
          snapPath,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(migRes.status).toBe(1);
      expect(parseJsonRecord(migRes.stdout.trim())).toMatchObject({
        ok: false,
        downgradeSafe: false,
        migrationsValid: false,
        snapshotMatched: false,
      });

      // Case C: Foreign key corruption -> HARD BLOCK automatic downgrade!
      const fkCopy = `${workDir}/fk-broken.sqlite`;
      copyFileSync(dbPath, fkCopy);
      {
        const db = openDatabase(fkCopy);
        try {
          db.exec(`
            PRAGMA foreign_keys = OFF;
            INSERT INTO session (id, agent_id, runtime, native_id, cwd, created_at, updated_at)
              VALUES ('orphan-s', 'nonexistent-agent', 'claude', 'n', '.', 1, 1);
          `);
        } finally {
          db.close();
        }
      }
      const fkRes = spawnSync(
        bloodServerBin,
        [
          "db-check",
          "--db",
          fkCopy,
          "--migrations-dir",
          migrationsDir,
          "--snapshot",
          snapPath,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(fkRes.status).toBe(1);
      expect(parseJsonRecord(fkRes.stdout.trim())).toMatchObject({
        ok: false,
        downgradeSafe: false,
        foreignKeysOk: false,
      });

      // Case D: Candidate applied a new migration (0086) -> old 0085 Host MUST hard-block downgrade!
      const upgradedCopy = `${workDir}/upgraded-0086.sqlite`;
      copyFileSync(dbPath, upgradedCopy);
      {
        const db = openDatabase(upgradedCopy);
        try {
          db.exec(
            "CREATE TABLE candidate_0086 (id INTEGER PRIMARY KEY); INSERT INTO schema_migration (id, checksum, applied_at) VALUES ('0086-candidate', 'abcd1234', 100);",
          );
        } finally {
          db.close();
        }
      }
      const upRes = spawnSync(
        bloodServerBin,
        [
          "db-check",
          "--db",
          upgradedCopy,
          "--migrations-dir",
          migrationsDir,
          "--snapshot",
          snapPath,
        ],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(upRes.status).toBe(1);
      const upJson = parseJsonRecord(upRes.stdout.trim());
      expect(upJson).toMatchObject({
        ok: false,
        downgradeSafe: false,
        migrationsValid: false,
        snapshotMatched: false,
      });
      expect(String(upJson.reason)).toContain(
        "unknown migration '0086-candidate'",
      );
    });

    test("Fixture endpoints deny all requests without an explicit test token", async () => {
      const dataDir = makeTempDir("yuki-n7-auth-");
      const host = await bootBloodHost({
        dataDir,
        migsDir: migrationsDir,
        readyFile: `${dataDir}/ready.json`,
        env: bloodEnv({ YUKI_N7_TEST_TOKEN: undefined }),
      });
      const base = `http://127.0.0.1:${String(host.port)}`;
      const result = await fetchJsonRecord(`${base}/api/n7/project`, {
        method: "POST",
        headers: probeHeaders,
        body: JSON.stringify({
          projectId: "unauthorized",
          projectName: "Unauthorized",
          conversationId: "chat",
          conversationName: "Chat",
        }),
      });
      expect(result.status).toBe(403);
      const status = await fetchJsonRecord(`${base}/api/n7/status`);
      expect(status.status).toBe(403);
      host.child.kill("SIGTERM");
      expect(await host.exited).toEqual({ code: 0, signal: null });
      const db = new DatabaseSync(`${dataDir}/yuki.sqlite`, { readOnly: true });
      try {
        expect(db.prepare("SELECT id FROM project").all()).toEqual([]);
      } finally {
        db.close();
      }
    });

    test("WAL host.lock still excludes Node readers during handover", async () => {
      const dataDir = makeTempDir("yuki-n7-lock-");
      const path = `${dataDir}/host.lock`;
      const walLock = openDatabase(path);
      walLock.close();
      const host = await bootBloodHost({
        dataDir,
        migsDir: migrationsDir,
        readyFile: `${dataDir}/ready.json`,
      });
      const nodeLock = new DatabaseSync(path);
      try {
        expect(() => {
          nodeLock.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
        }).toThrow(/locked/iu);
      } finally {
        nodeLock.close();
      }
      host.child.kill("SIGTERM");
      expect(await host.exited).toEqual({ code: 0, signal: null });
    });

    test("Another data directory cannot bypass host.lock via a database symlink", () => {
      const owner = makeTempDir("yuki-n7-owner-");
      const dir = makeTempDir("yuki-n7-link-");
      const path = `${owner}/yuki.sqlite`;
      const db = openDatabase(path);
      db.close();
      symlinkSync(path, `${dir}/yuki.sqlite`);
      const result = spawnSync(
        bloodServerBin,
        [
          "host",
          "--data-dir",
          dir,
          "--migrations-dir",
          migrationsDir,
          "--port",
          "0",
        ],
        { env: bloodEnv(), encoding: "utf8", timeout: 5000 },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("yuki.sqlite");
      const reopened = new DatabaseSync(path, { readOnly: true });
      try {
        expect(
          reopened.prepare("SELECT name FROM sqlite_schema").all(),
        ).toEqual([]);
      } finally {
        reopened.close();
      }
    });

    test("Incomplete migration bundles cannot initialize or publish a Host", () => {
      const migs = makeTempDir("yuki-n7-incomplete-");
      const dir = makeTempDir("yuki-n7-incomplete-host-");
      const ready = `${dir}/ready.json`;
      copyAllMigrationsTo(migs);
      rmSync(`${migs}/0085-blood-native-tables.sql`);
      const result = spawnSync(
        bloodServerBin,
        [
          "host",
          "--data-dir",
          dir,
          "--migrations-dir",
          migs,
          "--port",
          "0",
          "--ready-file",
          ready,
        ],
        { env: bloodEnv(), encoding: "utf8", timeout: 5000 },
      );
      expect(existsSync(ready)).toBe(false);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("incomplete");
      expect(existsSync(`${dir}/yuki.sqlite`)).toBe(false);
    });

    test("Writing a snapshot cannot replace the live database", () => {
      const dir = makeTempDir("yuki-n7-snapshot-");
      const path = `${dir}/yuki.sqlite`;
      const db = openDatabase(path);
      try {
        applyMigrations(db, loadMigrations(migrationsDir));
      } finally {
        db.close();
      }
      const before = createHash("sha256")
        .update(readFileSync(path))
        .digest("hex");
      const result = spawnSync(
        bloodServerBin,
        [
          "db-check",
          "--db",
          path,
          "--migrations-dir",
          migrationsDir,
          "--write-snapshot",
          `${dir}/./yuki.sqlite`,
        ],
        { env: bloodEnv(), encoding: "utf8" },
      );
      expect(result.status).toBe(1);
      const after = createHash("sha256")
        .update(readFileSync(path))
        .digest("hex");
      expect(after).toBe(before);
    });

    test("4. HTTP server rejects duplicate Content-Length (400), Transfer-Encoding (501), malformed request line (400), and evicts idle slowloris sockets", async () => {
      const dataDir = makeTempDir("yuki-n7-http-");
      const readyFile = `${dataDir}/ready.json`;
      const host = await bootBloodHost({
        dataDir,
        migsDir: migrationsDir,
        readyFile,
        extraArgs: ["--http-timeout-ms", "250"],
      });

      const sendRaw = (raw: string): string => {
        const res = spawnSync(
          process.execPath,
          [
            "-e",
            `const net = require("node:net");
const s = net.createConnection({ host: "127.0.0.1", port: ${String(host.port)} }, () => { s.write(${JSON.stringify(raw)}); });
let out = "";
s.on("data", (d) => { out += d.toString("utf8"); });
s.on("close", () => { process.stdout.write(out); });
s.setTimeout(3000, () => { s.destroy(); });`,
          ],
          { encoding: "utf8" },
        );
        return res.stdout;
      };

      // A. Duplicate conflicting Content-Length -> 400 Bad Request, zero DB mutation!
      const body = JSON.stringify({
        projectId: "p-smug",
        projectName: "Smuggled",
        conversationId: "c-smug",
        conversationName: "Smuggled",
        at: 100,
      });
      const dupResp = sendRaw(
        `POST /api/n7/project HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${String(body.length)}\r\nContent-Length: 999999\r\n\r\n${body}`,
      );
      expect(dupResp.startsWith("HTTP/1.1 400 ")).toBe(true);

      // B. Transfer-Encoding: chunked -> 501 Not Implemented!
      const teResp = sendRaw(
        `POST /api/n7/project HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
      );
      expect(teResp.startsWith("HTTP/1.1 501 ")).toBe(true);

      // C. Malformed request line -> 400 Bad Request (not 405)!
      const badLineResp = sendRaw("NOT_HTTP\r\n\r\n");
      expect(badLineResp.startsWith("HTTP/1.1 400 ")).toBe(true);

      // D. Partial-header slowloris socket is evicted within timeout (250ms) and Host stays healthy!
      const started = Date.now();
      const slowResp = sendRaw("GET /health HTTP/1.1\r\n");
      const elapsed = Date.now() - started;
      expect(slowResp).toBe("");
      expect(elapsed).toBeLessThan(2000);

      // Verify zero smuggled projects and healthy server.
      const status = await fetchJsonRecord(
        `http://127.0.0.1:${String(host.port)}/api/n7/status`,
        { headers: probeHeaders },
      );
      expect(status.status).toBe(200);
      expect(status.body.counts).toMatchObject({ projects: 0 });

      host.child.kill("SIGTERM");
      expect(await host.exited).toEqual({ code: 0, signal: null });
    });

    test("5. Read-only open handles clean-closed Node WAL in 0555 dir (zero sidecars), active uncheckpointed WAL visibility, and RFC-3986 special path characters", () => {
      // (a) Clean-closed Node WAL DB in a 0555 read-only directory (simulating macOS SQLite 3.51.0
      //     refusal to O_CREAT -shm/-wal under SQLITE_OPEN_READONLY): MUST succeed with ZERO sidecars!
      const roBase = makeTempDir("yuki-n7-ro-wal-");
      const roDir = `${roBase}/readonly-dir`;
      mkdirSync(roDir, { recursive: true });
      const roDbPath = `${roDir}/yuki.sqlite`;
      {
        const db = openDatabase(roDbPath);
        try {
          applyMigrations(db, loadMigrations(migrationsDir));
          db.exec(
            "INSERT INTO agent (id, name, runtime, created_at, updated_at) VALUES ('a-ro', 'CleanWal', 'claude', 1, 1);",
          );
        } finally {
          db.close();
        }
      }
      const roBytesBefore = readFileSync(roDbPath);
      expect(roBytesBefore[18]).toBe(2);
      expect(roBytesBefore[19]).toBe(2);
      expect(existsSync(`${roDbPath}-wal`)).toBe(false);
      expect(existsSync(`${roDbPath}-shm`)).toBe(false);
      const roShaBefore = createHash("sha256")
        .update(roBytesBefore)
        .digest("hex");

      chmodSync(roDbPath, 0o444);
      chmodSync(roDir, 0o555);
      try {
        const checkRes = spawnSync(
          bloodServerBin,
          ["db-check", "--db", roDbPath, "--migrations-dir", migrationsDir],
          { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
        );
        expect(checkRes.status, checkRes.stderr || checkRes.stdout).toBe(0);
        expect(parseJsonRecord(checkRes.stdout.trim())).toMatchObject({
          ok: true,
          integrityOk: true,
          foreignKeysOk: true,
          migrationsValid: true,
        });
        expect(existsSync(`${roDbPath}-wal`)).toBe(false);
        expect(existsSync(`${roDbPath}-shm`)).toBe(false);
        expect(
          createHash("sha256").update(readFileSync(roDbPath)).digest("hex"),
        ).toBe(roShaBefore);
      } finally {
        chmodSync(roDir, 0o755);
        chmodSync(roDbPath, 0o644);
      }

      // (b) Active WAL DB with UNCHECKPOINTED rows MUST NOT misuse immutable=1:
      //     an uncheckpointed unknown migration in `-wal` MUST be visible to read-only `db-check`!
      const liveDir = makeTempDir("yuki-n7-live-wal-");
      const liveDbPath = `${liveDir}/yuki.sqlite`;
      const writer = openDatabase(liveDbPath);
      try {
        applyMigrations(writer, loadMigrations(migrationsDir));
        writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        writer.exec("PRAGMA wal_autocheckpoint = 0;");
        writer.exec(
          "INSERT INTO schema_migration (id, checksum, applied_at) VALUES ('0099-wal-uncheckpointed', 'deadbeef', 999);",
        );
        expect(existsSync(`${liveDbPath}-wal`)).toBe(true);
        expect(statSync(`${liveDbPath}-wal`).size).toBeGreaterThan(0);

        const liveCheck = spawnSync(
          bloodServerBin,
          ["db-check", "--db", liveDbPath, "--migrations-dir", migrationsDir],
          { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
        );
        expect(liveCheck.status).toBe(1);
        const liveJson = parseJsonRecord(liveCheck.stdout.trim());
        expect(liveJson).toMatchObject({
          ok: false,
          migrationsValid: false,
        });
        expect(String(liveJson.reason)).toContain(
          "unknown migration '0099-wal-uncheckpointed'",
        );

        // Model a stopped writer that left committed frames in WAL. The checker
        // is the last connection and must not checkpoint even on failed validation.
        const orphan = `${liveDir}/orphan.sqlite`;
        copyFileSync(liveDbPath, orphan);
        copyFileSync(`${liveDbPath}-wal`, `${orphan}-wal`);
        const before = readFileSync(orphan);
        const walBefore = readFileSync(`${orphan}-wal`);
        const check = spawnSync(bloodServerBin, ["db-check", "--db", orphan], {
          cwd: liveDir,
          env: bloodEnv(),
          encoding: "utf8",
        });
        expect(check.status).toBe(1);
        expect(parseJsonRecord(check.stdout.trim()).reason).toContain(
          "unknown migration '0099-wal-uncheckpointed'",
        );
        expect(readFileSync(orphan).equals(before)).toBe(true);
        expect(readFileSync(`${orphan}-wal`).equals(walBefore)).toBe(true);
      } finally {
        writer.close();
      }

      // (c) Path containing %, ?, #, and spaces MUST work safely via RFC-3986 URI escaping
      //     with ZERO -wal/-shm sidecar creation!
      const specialBase = makeTempDir("yuki-n7-uri-");
      const specialDir = `${specialBase}/dir %20 ?q #frag space`;
      mkdirSync(specialDir, { recursive: true });
      const specialDbPath = `${specialDir}/yuki #1?%25.sqlite`;
      {
        const db = openDatabase(specialDbPath);
        try {
          applyMigrations(db, loadMigrations(migrationsDir));
        } finally {
          db.close();
        }
      }
      expect(existsSync(`${specialDbPath}-wal`)).toBe(false);
      expect(existsSync(`${specialDbPath}-shm`)).toBe(false);

      const specialCheck = spawnSync(
        bloodServerBin,
        ["db-check", "--db", specialDbPath, "--migrations-dir", migrationsDir],
        { cwd: repoRoot, env: bloodEnv(), encoding: "utf8" },
      );
      expect(
        specialCheck.status,
        specialCheck.stderr || specialCheck.stdout,
      ).toBe(0);
      expect(parseJsonRecord(specialCheck.stdout.trim())).toMatchObject({
        ok: true,
        integrityOk: true,
        foreignKeysOk: true,
        migrationsValid: true,
      });
      expect(existsSync(`${specialDbPath}-wal`)).toBe(false);
      expect(existsSync(`${specialDbPath}-shm`)).toBe(false);
    });
  },
);
