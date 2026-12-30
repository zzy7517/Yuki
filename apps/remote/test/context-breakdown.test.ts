/*
 * Standalone `session.contextBreakdown` RPC on the remote daemon:
 * - Advertised in `hello.capabilities` so hosts can feature-detect it.
 * - `session.members` never invokes `session.contextBreakdown()`, preventing `resources()` /
 *   `nativeSessionFile()` queries from triggering Claude's count_tokens storm.
 * - `session.contextBreakdown` returns `{ breakdown }` (or `{ breakdown: null }` when the runtime
 *   does not implement it) and propagates errors via `ErrorCode.runtime_error`.
 */
import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ErrorCode } from "@yuki/remote-protocol";
import { Client, startDaemon, type Daemon } from "./yard";

const running: Daemon[] = [];
const scratchDirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await expectPresent(running.pop()).stop();
  }
  while (scratchDirs.length > 0) {
    rmSync(expectPresent(scratchDirs.pop()), { recursive: true, force: true });
  }
});

function writeBreakdownRuntimeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "yuki-remote-breakdown-rt-"));
  scratchDirs.push(dir);
  const file = join(dir, "breakdown-runtime.cjs");
  writeFileSync(
    file,
    `"use strict";
module.exports = async function ({ oar, kernel: kernelNamespace }) {
  const { defineRuntime } = oar;
  const { createSessionKernel, sealSession } = kernelNamespace;

  const makeRuntime = (id, mode) =>
    defineRuntime({
      id,
      brand: { name: id, icon: null },
      installations: async () => [
        {
          via: "executable",
          command: process.execPath,
          path: process.execPath,
          version: "1.0.0",
        },
      ],
      session: async (_installation, options, context) => {
        const kernel = createSessionKernel();
        kernel.opened(context ?? { requested: "auto", placement: "isolated" });
        let calls = 0;
        const base = {
          id: id + "-sess-" + Math.random().toString(36).slice(2, 8),
          capabilities: { queue: { durable: false }, attribution: "none", images: false },
          prompt: async () => ({ kind: "accepted" }),
          queue: async () => ({ kind: "accepted" }),
          abort: async () => ({ kind: "accepted" }),
          rawEvents: (obs, cursor) => kernel.rawEvents(obs, cursor),
          records: () => kernel.records(),
          graph: () => kernel.graph(),
          resources: async () => ({ rss: 42_000, processes: 1 }),
          nativeSessionFile: async () => "/tmp/" + id + "-calls-" + calls + ".jsonl",
          dispose: async () => {
            kernel.processExited(0);
          },
        };
        if (mode === "ok") {
          base.contextBreakdown = async () => {
            calls += 1;
            return {
              tokens: 12000 + calls,
              contextWindow: 200000,
              categories: [
                { name: "System prompt", kind: "used", tokens: 12000 + calls },
              ],
            };
          };
        } else if (mode === "throw") {
          base.contextBreakdown = async () => {
            calls += 1;
            throw new Error("count_tokens timed out after 10000ms");
          };
        }
        return sealSession(base);
      },
    });

  return [
    makeRuntime("bd-ok", "ok"),
    makeRuntime("bd-throw", "throw"),
    makeRuntime("bd-none", "none"),
  ];
};
`,
    "utf8",
  );
  return file;
}

describe("remote daemon session.contextBreakdown RPC", () => {
  it("isolates contextBreakdown from session.members and surfaces errors cleanly", async () => {
    const fixture = writeBreakdownRuntimeFixture();
    const one = await startDaemon({
      scripted: false,
      extraArgs: ["--with-runtimes", fixture],
    });
    running.push(one);
    const client = await Client.open(one.paths.socket);
    try {
      const hello = await client.ask<{ capabilities: readonly string[] }>(
        "hello",
      );
      expect(hello.capabilities).toContain("session.contextBreakdown");

      const installation = {
        via: "executable",
        command: process.execPath,
        path: process.execPath,
        version: "1.0.0",
      };

      // 1. Runtime with contextBreakdown: session.members MUST NOT invoke contextBreakdown().
      const okStart = await client.ask<{
        sessionId: string;
        members: {
          contextBreakdown: boolean;
          resources: boolean;
          nativeSessionFile: boolean;
        };
      }>("session.start", {
        hostId: "host-ok",
        runtimeId: "bd-ok",
        installation,
        options: { cwd: one.dir },
      });
      expect(okStart.members.contextBreakdown).toBe(true);

      const membersBefore = await client.ask<{
        resources?: { rss: number; processes: number };
        nativeSessionFile?: string;
        contextBreakdown?: unknown;
      }>("session.members", { sessionId: okStart.sessionId });
      expect(membersBefore.resources).toEqual({ rss: 42_000, processes: 1 });
      // calls counter encoded into nativeSessionFile proves contextBreakdown() was called 0 times!
      expect(membersBefore.nativeSessionFile).toBe("/tmp/bd-ok-calls-0.jsonl");
      expect(membersBefore.contextBreakdown).toBeUndefined();

      // Explicit session.contextBreakdown invokes it once and returns the report.
      const bdReply = await client.ask<{
        breakdown: {
          tokens: number;
          contextWindow: number;
          categories: unknown[];
        } | null;
      }>("session.contextBreakdown", { sessionId: okStart.sessionId });
      expect(bdReply.breakdown).toEqual({
        tokens: 12_001,
        contextWindow: 200_000,
        categories: [{ name: "System prompt", kind: "used", tokens: 12_001 }],
      });

      // Confirm count incremented to 1 and subsequent session.members still does NOT increment it.
      const membersAfter = await client.ask<{ nativeSessionFile?: string }>(
        "session.members",
        { sessionId: okStart.sessionId },
      );
      expect(membersAfter.nativeSessionFile).toBe("/tmp/bd-ok-calls-1.jsonl");

      // 2. Runtime whose contextBreakdown throws: session.members stays healthy, RPC refuses with message.
      const errStart = await client.ask<{ sessionId: string }>(
        "session.start",
        {
          hostId: "host-err",
          runtimeId: "bd-throw",
          installation,
          options: { cwd: one.dir },
        },
      );
      const errMembers = await client.ask<{ nativeSessionFile?: string }>(
        "session.members",
        { sessionId: errStart.sessionId },
      );
      expect(errMembers.nativeSessionFile).toBe("/tmp/bd-throw-calls-0.jsonl");

      const refusal = await client.refuse("session.contextBreakdown", {
        sessionId: errStart.sessionId,
      });
      expect(refusal.code).toBe(ErrorCode.runtime_error);
      expect(refusal.message).toContain("count_tokens timed out after 10000ms");

      // 3. Runtime without contextBreakdown: returns { breakdown: null }.
      const noneStart = await client.ask<{
        sessionId: string;
        members: { contextBreakdown: boolean };
      }>("session.start", {
        hostId: "host-none",
        runtimeId: "bd-none",
        installation,
        options: { cwd: one.dir },
      });
      expect(noneStart.members.contextBreakdown).toBe(false);
      const noneReply = await client.ask<{ breakdown: unknown }>(
        "session.contextBreakdown",
        { sessionId: noneStart.sessionId },
      );
      expect(noneReply).toEqual({ breakdown: null });
    } finally {
      client.end();
    }
  });
});
