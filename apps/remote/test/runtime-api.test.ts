import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRuntimePluginContext,
  loadExtraRuntimes,
} from "../src/daemon/runtime-api";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function expectControlOutcome(
  value: unknown,
  kind: "accepted" | "rejected",
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("expected control outcome object");
  }
  const kindValue: unknown = Reflect.get(value, "kind");
  const seqValue: unknown = Reflect.get(value, "seq");
  const requestIdValue: unknown = Reflect.get(value, "requestId");
  const responseValue: unknown = Reflect.get(value, "response");
  expect(kindValue).toBe(kind);
  expect(typeof seqValue).toBe("number");
  expect(typeof requestIdValue).toBe("string");
  if (typeof responseValue !== "object" || responseValue === null) {
    throw new TypeError("expected outcome.response object");
  }
  expect(typeof Reflect.get(responseValue, "seq")).toBe("number");
  return Object.fromEntries(Object.entries(value));
}

describe("runtime-api zero-OAR plugin helpers", () => {
  it("preserves optional session methods and normalizes goal and compact ControlResult outcomes", async () => {
    const ctx = createRuntimePluginContext();
    const k = ctx.kernel.createSessionKernel();
    k.opened({ requested: "auto", placement: "isolated" });

    const adapter = {
      id: k.sessionId,
      capabilities: {
        queue: { durable: false },
        attribution: "none" as const,
        images: false,
      },
      prompt: async () =>
        k.control({ kind: "prompt", input: "" }, () => ({ kind: "accepted" })),
      queue: async () =>
        k.control({ kind: "queue", input: "" }, () => ({ kind: "accepted" })),
      abort: async () =>
        k.control({ kind: "abort" }, () => ({ kind: "accepted" })),
      rawEvents: (
        obs: Parameters<typeof k.rawEvents>[0],
        cur?: Parameters<typeof k.rawEvents>[1],
      ) => k.rawEvents(obs, cur),
      records: () => k.records(),
      graph: () => k.graph(),
      dispose: async () => {},
      resources: async () => ({ rss: 42_000, processes: 2 }),
      compact: async () =>
        k.control({ kind: "compact" }, () => ({ kind: "accepted" })),
      goal: {
        set: async (options: { objective: string }) =>
          k.control({ kind: "goal_set", options }, () => ({
            kind: "accepted",
          })),
        read: async () =>
          k.control({ kind: "goal_read" }, () => ({
            kind: "rejected",
            code: "unsupported",
            reason: "goal read disabled",
          })),
        clear: async () =>
          k.control({ kind: "goal_clear" }, () => ({ kind: "accepted" })),
      },
    };

    const sealed = ctx.kernel.sealSession(adapter);
    const readResources: unknown = Reflect.get(sealed, "resources");
    expect(typeof readResources).toBe("function");
    if (typeof readResources === "function") {
      expect(await Reflect.apply(readResources, sealed, [])).toEqual({
        rss: 42_000,
        processes: 2,
      });
    }

    const compactFn: unknown = Reflect.get(sealed, "compact");
    expect(typeof compactFn).toBe("function");
    if (typeof compactFn === "function") {
      expectControlOutcome(
        await Reflect.apply(compactFn, sealed, []),
        "accepted",
      );
    }

    const goal: unknown = Reflect.get(sealed, "goal");
    expect(typeof goal).toBe("object");
    expect(goal).not.toBeNull();
    if (typeof goal !== "object" || goal === null) {
      throw new TypeError("expected sealed.goal object");
    }

    const goalSet: unknown = Reflect.get(goal, "set");
    const goalRead: unknown = Reflect.get(goal, "read");
    const goalClear: unknown = Reflect.get(goal, "clear");
    if (
      typeof goalSet !== "function" ||
      typeof goalRead !== "function" ||
      typeof goalClear !== "function"
    ) {
      throw new TypeError("expected goal.{set,read,clear} functions");
    }

    expectControlOutcome(
      await Reflect.apply(goalSet, goal, [{ objective: "ship zero-OAR" }]),
      "accepted",
    );

    const readOutcome = expectControlOutcome(
      await Reflect.apply(goalRead, goal, []),
      "rejected",
    );
    expect(readOutcome.code).toBe("unsupported");
    expect(readOutcome.reason).toBe("goal read disabled");

    expectControlOutcome(await Reflect.apply(goalClear, goal, []), "accepted");
  });

  it("loads CommonJS --with-runtimes modules using both runtimes and legacy oar keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-runtime-api-"));
    dirs.push(dir);
    const fixture = join(dir, "fixture.cjs");
    writeFileSync(
      fixture,
      `"use strict";
module.exports = ({ runtimes, oar, kernel }) => {
  if (runtimes !== oar) throw new Error("expected runtimes === oar");
  return [
    runtimes.defineRuntime({
      id: "fixture-rt",
      async session() {
        const k = kernel.createSessionKernel();
        k.opened({ requested: "auto", placement: "isolated" });
        return kernel.sealSession({
          id: k.sessionId,
          capabilities: { queue: { durable: false }, attribution: "none", images: false },
          prompt: async () => k.control({ kind: "prompt", input: "" }, () => ({ kind: "accepted" })),
          queue: async () => k.control({ kind: "queue", input: "" }, () => ({ kind: "accepted" })),
          abort: async () => k.control({ kind: "abort" }, () => ({ kind: "accepted" })),
          rawEvents: (o, c) => k.rawEvents(o, c),
          records: () => k.records(),
          graph: () => k.graph(),
          dispose: async () => {},
          resources: async () => ({ rss: 99, processes: 1 }),
          goal: {
            set: async (o) => k.control({ kind: "goal_set", options: o }, () => ({ kind: "accepted" })),
            read: async () => k.control({ kind: "goal_read" }, () => ({ kind: "accepted" })),
            clear: async () => k.control({ kind: "goal_clear" }, () => ({ kind: "accepted" })),
          },
        });
      },
    }),
  ];
};
`,
      "utf8",
    );

    const loaded = await loadExtraRuntimes(fixture, import.meta.url);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.id).toBe("fixture-rt");
    const session = await loaded[0]?.session(
      { kind: "available", via: "bundled" },
      { cwd: dir },
    );
    expect(await session?.resources?.()).toEqual({ rss: 99, processes: 1 });
    const goalOutcome = await session?.goal?.set({ objective: "verify" });
    expect(goalOutcome?.kind).toBe("accepted");
    expect(typeof goalOutcome?.response.seq).toBe("number");
  });
});
