/*
 * Phase 1 daemon resilience tests:
 * - Disk-backed segmented WAL journal (`Ring` + daemon replay past hot-memory eviction)
 * - Bounded MCP bridge hold window (`mcpHoldMs`): seamless replay on reconnect & clean timeout
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RawEvent } from "../../host/test/fixtures/oar-free-testing";
import { afterEach, describe, expect, it } from "vitest";
import { Ring, sweepJournals } from "../src/daemon/records";
import { encodeJson } from "@yuki/remote-protocol";
import {
  Client,
  eventsOf,
  installed,
  remove,
  startDaemon,
  until,
  type Daemon,
  type Note,
} from "./yard";

const daemons: Daemon[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const one of daemons.splice(0)) {
    await one.stop("SIGKILL");
    remove(one);
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function daemon(
  options: Parameters<typeof startDaemon>[0] = {},
): Promise<Daemon> {
  const one = await startDaemon(options);
  daemons.push(one);
  return one;
}

const sessionStart = (
  one: Daemon,
  hostId: string,
  env: Record<string, string> = {},
) => ({
  hostId,
  runtimeId: "scripted",
  installation: installed,
  options: { cwd: one.dir, env },
});

function answerMcp(
  client: Client,
  bridgeId: string,
  hold: ReadonlySet<string> = new Set(),
): { calls: unknown[]; stop(): void } {
  const answered = new Set<Note>();
  const calls: unknown[] = [];
  const timer = setInterval(() => {
    for (const note of client.notes) {
      if (
        note.method !== "mcp.write" ||
        note.params.bridgeId !== bridgeId ||
        answered.has(note)
      ) {
        continue;
      }
      answered.add(note);
      const line = JSON.parse(String(note.params.data)) as {
        id?: number | string;
        method?: string;
        params?: unknown;
      };
      const reply = (result: unknown): void => {
        client.socket.write(
          encodeJson(
            {
              jsonrpc: "2.0",
              method: "mcp.write",
              params: {
                bridgeId,
                data: JSON.stringify({ jsonrpc: "2.0", id: line.id, result }),
              },
            },
            1,
            client.records.length,
          ),
        );
      };
      if (line.method === undefined || hold.has(line.method)) {
        continue;
      }
      switch (line.method) {
        case "initialize":
          reply({
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "yuki-test", version: "0" },
          });
          break;
        case "tools/list":
          reply({
            tools: [
              {
                name: "finish_task",
                description: "Ends the task.",
                inputSchema: {
                  type: "object",
                  properties: { summary: { type: "string" } },
                },
              },
            ],
          });
          break;
        case "tools/call":
          calls.push(line.params);
          reply({
            content: [{ type: "text", text: "Recorded on host." }],
          });
          break;
        default:
          reply({});
      }
    }
  }, 15);
  return {
    calls,
    stop: () => {
      clearInterval(timer);
    },
  };
}

describe("daemon resilience: WAL journal & MCP hold window", () => {
  it("replays records from segmented disk WAL after hot-memory eviction and cleans up on forget()", () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-wal-"));
    dirs.push(root);
    const sessionDir = join(root, "sess-1");
    const ring = new Ring(512, undefined, {
      dir: sessionDir,
      maxBytes: 64 * 1024,
      segmentBytes: 1024,
    });
    for (let seq = 0; seq < 50; seq++) {
      ring.push({
        sessionId: "sess-1",
        seq,
        agentPath: [],
        receivedAt: 1000 + seq,
        kind: "frame",
        body: {
          type: "demo",
          native: { text: `record-${seq}-${"a".repeat(60)}` },
          events: [],
        },
      } as RawEvent);
    }
    // Hot memory dropped old records, but disk WAL retained from seq 0.
    expect(ring.length).toBeLessThan(50);
    expect(ring.firstSeq).toBe(0);
    expect(ring.lastSeq).toBe(49);
    expect(ring.diskBytes).toBeGreaterThan(0);
    expect(ring.has(-1)).toBe(true);

    const replayed: number[] = [];
    for (let after = -1; ; ) {
      const next = ring.next(after);
      if (next === undefined) {
        break;
      }
      replayed.push(next.seq);
      after = next.seq;
    }
    expect(replayed).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect(ring.all().map((r) => r.seq)).toEqual(replayed);

    ring.forget();
    expect(existsSync(sessionDir)).toBe(false);

    // Orphaned journal directories are removed by sweepJournals().
    const orphan = join(root, "orphan-sess");
    const kept = join(root, "kept-sess");
    const r1 = new Ring(128, undefined, { dir: orphan, maxBytes: 4096 });
    const r2 = new Ring(128, undefined, { dir: kept, maxBytes: 4096 });
    const sample = {
      sessionId: "x",
      seq: 0,
      agentPath: [],
      receivedAt: 1,
      kind: "frame",
      body: { type: "demo", native: {}, events: [] },
    } as RawEvent;
    r1.push(sample);
    r2.push(sample);
    sweepJournals(root, new Set(["kept-sess"]));
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  it("replays a full session from disk WAL even when hot memory retainBytes is tiny", async () => {
    const one = await daemon({ retainBytes: 2048, journalBytes: 256 * 1024 });
    const client = await Client.open(one.paths.socket);
    try {
      const started = await client.ask<{ sessionId: string }>("session.start", {
        ...sessionStart(one, "wal-daemon", {
          YUKI_SCRIPT_TICK_MS: "5",
          YUKI_SCRIPT_COUNT: "45",
        }),
      });
      await client.ask("session.control", {
        sessionId: started.sessionId,
        op: "prompt",
        args: { input: "emit plenty" },
      });
      await until(
        () =>
          eventsOf(client, started.sessionId).some(
            (event) => event.kind === "turn_ended",
          ),
        "turn to finish",
        20_000,
      );
      const lastSeq = client.lastSeq(started.sessionId);
      expect(lastSeq).toBeGreaterThan(40);
      // A fresh client attaching from -1 replays every single record from disk WAL without gap!
      const reader = await Client.open(one.paths.socket);
      try {
        const attached = await reader.ask<{
          fromSeq: number;
          toSeq: number;
          replayed: number;
        }>("session.attach", { sessionId: started.sessionId, afterSeq: -1 });
        expect(attached).toMatchObject({
          fromSeq: -1,
          toSeq: lastSeq,
          replayed: lastSeq + 1,
        });
        expect(reader.lastSeq(started.sessionId)).toBe(lastSeq);
      } finally {
        reader.end();
      }
    } finally {
      client.end();
    }
  }, 30_000);

  it("holds an in-flight MCP tools/call across host disconnect and replays it seamlessly on mcp.claim", async () => {
    const one = await daemon({ mcpHoldMs: 8000 });
    const host = await Client.open(one.paths.socket);
    const slow = answerMcp(host, "bridge-hold", new Set(["tools/call"]));
    const started = await host.ask<{ sessionId: string }>(
      "session.start",
      {
        ...sessionStart(one, "task-mcp-hold", {
          YUKI_SCRIPT_TOOL: "call",
          YUKI_SCRIPT_TICK_MS: "100",
          YUKI_SCRIPT_COUNT: "10",
        }),
        mcp: [{ name: "yuki", bridgeId: "bridge-hold" }],
      },
      30_000,
    );
    const sessionId = started.sessionId;
    await host.ask("session.control", {
      sessionId,
      op: "prompt",
      args: { input: "hold my tool call" },
    });
    await until(
      () =>
        host.notes.some(
          (note) =>
            note.method === "mcp.write" &&
            String(note.params.data).includes('"tools/call"'),
        ),
      "tools/call to arrive at old host",
      20_000,
    );
    // Old host drops mid-call: daemon holds the request instead of failing immediately.
    host.drop();
    await host.closed;
    slow.stop();

    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    const back = await Client.open(one.paths.socket);
    const quick = answerMcp(back, "bridge-hold");
    try {
      await back.ask("session.attach", {
        sessionId,
        afterSeq: -1,
        claimBridges: true,
      });
      back.socket.write(
        encodeJson(
          {
            jsonrpc: "2.0",
            method: "mcp.claim",
            params: { sessionId },
          },
          1,
          back.records.length,
        ),
      );
      await until(
        () =>
          eventsOf(back, sessionId).some(
            (event) => event.kind === "turn_ended",
          ),
        "turn to finish after held MCP replay",
        20_000,
      );
      const ended = eventsOf(back, sessionId).filter(
        (event) => event.kind === "tool_call_ended",
      );
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ result: "ok" });
      expect(quick.calls).toHaveLength(1);
    } finally {
      quick.stop();
      back.end();
    }
  }, 30_000);

  it("fails a held MCP tools/call with bridge_disconnected once mcpHoldMs expires", async () => {
    const one = await daemon({ mcpHoldMs: 400 });
    const host = await Client.open(one.paths.socket);
    const slow = answerMcp(host, "bridge-expire", new Set(["tools/call"]));
    const started = await host.ask<{ sessionId: string }>(
      "session.start",
      {
        ...sessionStart(one, "task-mcp-expire", {
          YUKI_SCRIPT_TOOL: "call",
          YUKI_SCRIPT_TICK_MS: "100",
          YUKI_SCRIPT_COUNT: "10",
        }),
        mcp: [{ name: "yuki", bridgeId: "bridge-expire" }],
      },
      30_000,
    );
    const sessionId = started.sessionId;
    await host.ask("session.control", {
      sessionId,
      op: "prompt",
      args: { input: "expire my tool call" },
    });
    await until(
      () =>
        host.notes.some(
          (note) =>
            note.method === "mcp.write" &&
            String(note.params.data).includes('"tools/call"'),
        ),
      "tools/call to arrive",
      20_000,
    );
    host.drop();
    await host.closed;
    slow.stop();

    // Wait longer than mcpHoldMs so the hold timer expires.
    await new Promise((resolve) => {
      setTimeout(resolve, 900);
    });
    const back = await Client.open(one.paths.socket);
    try {
      await back.ask("session.attach", { sessionId, afterSeq: -1 });
      await until(
        () =>
          eventsOf(back, sessionId).some(
            (event) => event.kind === "tool_call_ended",
          ),
        "expired tool call error",
        10_000,
      );
      const ended = eventsOf(back, sessionId).filter(
        (event) => event.kind === "tool_call_ended",
      );
      expect(ended[0]).toMatchObject({ result: "failed" });
      expect(JSON.stringify(ended[0])).toContain(
        "the Yuki host disconnected before answering",
      );
    } finally {
      back.end();
    }
  }, 30_000);
});
