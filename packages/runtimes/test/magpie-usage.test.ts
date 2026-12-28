import { createServer } from "node:http";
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
  it("projects native and additional providers and keeps the original time, pool and true zero", () => {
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
    expect(cards.accounts).toMatchObject([
      { label: "Grok", windows: [{ usedRatio: 0.08 }] },
    ]);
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
  it("leaves Mistral to the native Vibe reader and keeps Magpie-only plans", () => {
    const month = { name: "Month", used: 42 };
    const api = { name: "API · Month", used: 100 };
    const cards = projectMagpie(
      {
        direct: card("mistral", [month, api]),
        plugin: card("mistral-vibe", [month]),
        legacy: card("vibe", [month]),
        glm: card("zhipu", [{ name: "7 days", used: 19 }]),
      },
      now,
    );
    expect(cards.vibe).toBeUndefined();
    expect(cards.accounts).toMatchObject([
      { label: "智谱 GLM", windows: [{ usedRatio: 0.19 }] },
    ]);
  });

  it("only forwards bundled brand IDs and falls back to the provider for unrecognized icons", () => {
    const withIcon = (provider: string, icon: string) => {
      const row = card(provider, [{ name: "5 hours", used: 5 }]);
      return { ...row, quota: { ...row.quota, icon } };
    };
    const result = projectMagpie(
      {
        a: withIcon("custom", "deepseek-color"),
        b: withIcon("kimi-code-cn", "file:private.svg"),
        c: withIcon("unknown", "https://example.invalid/private.svg"),
      },
      now,
    );
    expect(result.accounts?.map((a) => a.brandId)).toEqual([
      "DeepSeek",
      "Kimi",
      undefined,
    ]);
    expect(JSON.stringify(result)).not.toContain("private");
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

it("discovers the local gateway without contacting vendors and refreshes just one redacted account", async () => {
  const config = mkdtempSync(join(tmpdir(), "magpie-"));
  dirs.push(config);
  const env = { XDG_CONFIG_HOME: config, PATH: "" };
  const dir = join(config, "magpie");
  mkdirSync(dir);
  const calls: string[] = [];
  const users = ["private+1@example.invalid", "private+2@example.invalid"];
  const readAt = new Date(Date.now() - 1000).toISOString();
  let fail = false;
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (fail) {
      res.writeHead(302, { Location: "/redirect" }).end();
      return;
    }
    const data = users.map((user, index) => ({
      provider: "zhipu",
      user,
      alias: "private",
      icon: "zhipu-color",
      key: `secret-${user}`,
      readAt,
      routing: [{ span: 18_000_000_000_000 }, {}, { aside: true }],
      windows: [
        { name: "Session", used: index === 0 ? 0 : 12 },
        {
          name: "7 days",
          used: req.method === "POST" && index === 0 ? 67 : 41,
          resetsAt: new Date(Date.now() + 60_000).toISOString(),
        },
        { name: "Overage", used: 99 },
        { name: "Balance", balance: 100, used: 100 },
        { name: "expired", used: 88, resetsAt: readAt },
        { name: "empty" },
      ],
    }));
    const mistral = {
      provider: "mistral",
      readAt,
      windows: [
        { name: "Month", used: 42 },
        { name: "API · Month", used: 100 },
      ],
    };
    res.end(JSON.stringify({ object: "list", data: [...data, mistral] }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("missing address");
    }
    writeFileSync(
      join(dir, "gateway.json"),
      JSON.stringify({ addr: `0.0.0.0:${address.port}` }),
    );
    writeFileSync(
      join(dir, "quotas.json"),
      JSON.stringify({
        older: { ...card("codex", [{ name: "7 days", used: 9 }]), at: readAt },
      }),
    );
    expect(await magpieCards(false, env)).toEqual({});
    expect(calls).toEqual([]);
    const first = await magpieCards(true, env);
    if (!first || "unread" in first || !first.accounts) {
      throw new Error("no cards");
    }
    expect(first.codex).toBeUndefined();
    expect(JSON.stringify(first)).not.toMatch(/private|secret|example/iu);
    expect(calls).toEqual(["GET /v1/magpie/quotas/cards"]);
    expect(first.accounts).toHaveLength(2);
    expect(new Set(first.accounts.map((a) => a.label)).size).toBe(2);
    const target = first.accounts.find((a) => a.windows[0]?.usedRatio === 0);
    expect(target).toMatchObject({
      brandId: "Zhipu",
      sampledAt: Date.parse(readAt),
      windows: [
        { durationMs: 18_000_000, usedRatio: 0 },
        { durationMs: 604_800_000, usedRatio: 0.41 },
      ],
    });
    const updated = await magpieCards(true, env, target?.cardId);
    expect(calls.at(-1)).toBe(
      "POST /v1/magpie/quotas/refresh?provider=zhipu&user=private%2B1%40example.invalid",
    );
    if (!updated || "unread" in updated) {
      throw new Error("no update");
    }
    expect(
      updated.accounts?.find((a) => a.cardId === target?.cardId)?.windows[1]
        ?.usedRatio,
    ).toBe(0.67);
    // Magpie matches account names without regard to case. Do not POST
    // a selector that could refresh either account.
    users.push(users[0]?.toUpperCase() ?? "");
    await magpieCards(true, env, target?.cardId);
    await magpieCards(true, env, "not-a-card");
    expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
    fail = true;
    expect(await magpieCards(true, env)).toMatchObject({
      codex: { windows: [{ usedRatio: 0.09 }] },
    });
    expect(calls.at(-1)).toBe("GET /v1/magpie/quotas/cards");
  } finally {
    server.close();
  }
});

it("uses the latest saved copy per account and never pools distinct native logins", () => {
  const older = card("zhipu", [{ name: "5 hours", used: 90 }]);
  const recent = card("zhipu", [{ name: "5 hours", used: 16 }]);
  const a = card("claude", [{ name: "7 days", used: 50 }]);
  const b = card("claude", [{ name: "7 days", used: 85 }]);
  b.quota.user = "second@example.invalid";
  const cards = projectMagpie(
    {
      older: {
        ...older,
        quota: { ...older.quota, readAt: new Date(now - 1000).toISOString() },
      },
      recent,
      a,
      b,
    },
    now,
  );
  expect(cards.claude).toBeUndefined();
  expect(
    cards.accounts?.map((c) => c.windows[0]?.usedRatio).toSorted(),
  ).toEqual([0.16, 0.5, 0.85]);
  expect(JSON.stringify(cards)).not.toMatch(/example|private|second/iu);
});
