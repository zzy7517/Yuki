import { describe, expect, it } from "vitest";
import { RUNTIME_CACHE_TTL_MS, TimedCache } from "../src/timed-cache";

describe("TimedCache", () => {
  it("serves cached entries until ttlMs expires and deduplicates concurrent in-flight loads", async () => {
    let clock = 10_000;
    const cache = new TimedCache<string, string>({
      ttlMs: RUNTIME_CACHE_TTL_MS,
      now: () => clock,
    });

    let calls = 0;
    let releaseFirst!: (value: string) => void;
    const firstGate = new Promise<string>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = cache.get("claude", () => {
      calls += 1;
      return firstGate;
    });
    const p2 = cache.get("claude", () => {
      calls += 1;
      return Promise.resolve("unexpected");
    });

    expect(calls).toBe(1);
    releaseFirst("v1");
    expect(await Promise.all([p1, p2])).toEqual(["v1", "v1"]);

    clock += RUNTIME_CACHE_TTL_MS - 1;
    expect(
      await cache.get("claude", () => {
        calls += 1;
        return Promise.resolve("v2");
      }),
    ).toBe("v1");
    expect(calls).toBe(1);

    clock += 1;
    expect(
      await cache.get("claude", () => {
        calls += 1;
        return Promise.resolve("v2");
      }),
    ).toBe("v2");
    expect(calls).toBe(2);
  });

  it("bumps the per-key token on fresh/invalidate so an older in-flight load cannot overwrite newer data", async () => {
    const cache = new TimedCache<string, string>();
    let releaseStale!: (value: string) => void;
    const staleGate = new Promise<string>((resolve) => {
      releaseStale = resolve;
    });
    let releaseFresh!: (value: string) => void;
    const freshGate = new Promise<string>((resolve) => {
      releaseFresh = resolve;
    });

    const stale = cache.get("codex", () => staleGate);
    const fresh = cache.get("codex", () => freshGate, true);
    // Non-fresh callers arriving while the fresh load is running share the fresh load, not the stale one.
    const follower = cache.get("codex", () => Promise.resolve("wrong"));

    releaseFresh("fresh-value");
    expect(await fresh).toBe("fresh-value");
    expect(await follower).toBe("fresh-value");

    // Stale load finishes late: must not overwrite cached "fresh-value".
    releaseStale("stale-value");
    expect(await stale).toBe("stale-value");
    expect(await cache.get("codex", () => Promise.resolve("later"))).toBe(
      "fresh-value",
    );
  });

  it("preserves peekLast across TTL expiry and invalidate, but prevents post-clear writes from in-flight loads", async () => {
    let clock = 1_000;
    const cache = new TimedCache<string, { label: string }>({
      ttlMs: 500,
      now: () => clock,
    });

    await cache.get("claude", () => Promise.resolve({ label: "Claude Code" }));
    clock += 1_000;
    // Expired for TTL hit, yet peekLast still knows the last observed metadata.
    expect(cache.peekLast("claude")).toEqual({ label: "Claude Code" });

    cache.invalidate("claude");
    expect(cache.peekLast("claude")).toEqual({ label: "Claude Code" });

    // Start an in-flight probe at token 0 on a fresh key, then clear() before it resolves.
    let releaseBeforeClear!: (value: { label: string }) => void;
    const beforeClear = cache.get(
      "cursor",
      () =>
        new Promise<{ label: string }>((resolve) => {
          releaseBeforeClear = resolve;
        }),
    );

    cache.clear();
    expect(cache.peekLast("claude")).toBeUndefined();

    releaseBeforeClear({ label: "Stale Cursor" });
    await beforeClear;
    expect(cache.peekLast("cursor")).toBeUndefined();
    let reloaded = 0;
    expect(
      await cache.get("cursor", () => {
        reloaded += 1;
        return Promise.resolve({ label: "Live Cursor" });
      }),
    ).toEqual({ label: "Live Cursor" });
    expect(reloaded).toBe(1);
  });

  it("does not cache rejections and cleans up in-flight tracking on failure", async () => {
    const cache = new TimedCache<string, string>();
    await expect(
      cache.get("vibe", () => Promise.reject(new Error("offline"))),
    ).rejects.toThrow("offline");

    expect(await cache.get("vibe", () => Promise.resolve("recovered"))).toBe(
      "recovered",
    );
  });
});
