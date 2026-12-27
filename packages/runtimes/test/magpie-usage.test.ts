import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect } from "vitest";
import { magpieCards, projectMagpie } from "../src/magpie-usage";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const now = Date.parse("2026-12-18T06:00:00Z");
function card(provider: string, windows: unknown[]) {
  return {
    at: new Date(now).toISOString(),
    quota: { provider, user: "private@example.invalid", windows },
  };
}
describe("saved Magpie allowances", () => {
  it("projects only four providers and keeps the original time, pool and true zero", () => {
    const cards = projectMagpie(
      {
        a: card("agy-cli", [
          { name: "5 hours", pool: "Gemini", used: 0 },
          { name: "7 days", pool: "Claude & GPT", used: 42 },
        ]),
        b: card("cursor", [
          { name: "Cursor Models", used: 1 },
          { name: "Other Models", used: 97 },
          { name: "On demand", used: 0, text: true },
        ]),
        c: card("codex", [
          { name: "7 days", used: 9, resetsAt: "2026-12-21T06:00:00Z" },
        ]),
        d: {
          ...card("claude", [{ name: "Session", used: 12 }]),
          spans: [{ span: 18_000_000_000_000 }],
        },
        e: card("grok", [{ name: "7 days", used: 8 }]),
      },
      now + 3000,
    );
    expect(Object.keys(cards)).toHaveLength(4);
    expect(cards.antigravity?.windows.map((w) => w.usedRatio)).toEqual([
      0, 0.42,
    ]);
    expect(cards.cursor?.windows.map((w) => w.usedRatio)).toEqual([0.01, 0.97]);
    expect(cards.codex?.windows[0]?.resetsAt).toBe("2026-12-21T06:00:00.000Z");
    expect(cards.claude).toMatchObject({
      sampledAt: now,
      windows: [{ durationMs: 18_000_000 }],
    });
    expect(JSON.stringify(cards)).not.toContain("private");
  });
  it("falls back on expired, unread, ambiguous and missing cards", async () => {
    const q = card("claude", [{ name: "7 days", used: 11 }]);
    expect(projectMagpie({ a: q, b: q }, now)).toEqual({});
    expect(projectMagpie({ a: q }, now + 300_000)).toEqual({});
    expect(
      projectMagpie(
        {
          a: card("codex", [
            { name: "5 hours", used: 0, notReadSince: "yesterday" },
            { name: "7 days", used: 12, resetsAt: "2026-01-01" },
            { name: "7 days" },
          ]),
        },
        now,
      ),
    ).toEqual({});
    expect(
      await magpieCards(true, { HOME: "/nonexistent", PATH: "" }),
    ).toBeNull();
  });
  it("answers that the cards could not be read when their file is there and cannot be, which is not that there are none", async () => {
    const config = mkdtempSync(join(tmpdir(), "magpie-"));
    dirs.push(config);
    const file = join(config, "magpie", "quotas.json");
    mkdirSync(join(config, "magpie"));
    const env = { XDG_CONFIG_HOME: config, PATH: "" };
    // Cut short while it was being saved.
    writeFileSync(file, '{"a": {"quota": {"provider": "claude"');
    expect(await magpieCards(true, env)).toEqual({ unread: true });
    // More than will be read.
    writeFileSync(file, " ".repeat(4 * 1024 * 1024 + 1));
    expect(await magpieCards(true, env)).toEqual({ unread: true });
    // Not asked for, the switch being off: nothing is read, and nothing is said to be unreadable.
    writeFileSync(file, "not json");
    expect(await magpieCards(false, env)).toEqual({});
    // Read as it should be: what is saved (saved just now, for a card only stands five minutes).
    writeFileSync(
      file,
      JSON.stringify({
        a: {
          ...card("claude", [{ name: "7 days", used: 12 }]),
          at: new Date().toISOString(),
        },
      }),
    );
    expect(await magpieCards(true, env)).toMatchObject({
      claude: { windows: [{ usedRatio: 0.12 }] },
    });
  });
});
