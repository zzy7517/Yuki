import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  computeCacheSavings,
  computeCost,
  loadBundledCatalog,
  parseModelsDevApi,
  PriceCatalog,
  withOneHourFor,
} from "../src/usage/pricing";

describe("model pricing catalog", () => {
  it("loads the bundled models.dev snapshot without network access", () => {
    const bundled = loadBundledCatalog();
    expect(bundled.count).toBeGreaterThan(100);
    const catalog = new PriceCatalog();
    // Runtime alias `claude` maps to `anthropic`.
    const opus = catalog.lookup("claude", "claude-opus-5");
    expect(opus).toBeDefined();
    expect(expectPresent(opus).input).toBeGreaterThan(0);
    expect(expectPresent(opus).output).toBeGreaterThan(0);
    expect(expectPresent(opus).cacheRead).toBeGreaterThan(0);
    expect(expectPresent(opus).cacheWrite).toBeGreaterThan(0);
    // Anthropic 1-hour cache write defaults to 2× input.
    expect(expectPresent(opus).cacheWrite1h).toBeCloseTo(
      2 * expectPresent(opus).input,
      9,
    );
  });

  it("retains models added to the bundled catalog after a cached refresh", () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-catalog-"));
    try {
      const cachePath = join(dir, "prices.json");
      writeFileSync(
        cachePath,
        JSON.stringify({
          data: {
            custom: { models: { private: { cost: { input: 2, output: 9 } } } },
          },
        }),
      );
      const catalog = new PriceCatalog({ cachePath });
      expect(catalog.lookup("custom", "private")?.input).toBe(2);
      expect(catalog.lookup("codex", "gpt-6.3-astra")?.tiers?.[0]?.above).toBe(
        272_000,
      );
      expect(catalog.lookup("claude", "zhipu/glm-5.4:high[1m]")).toEqual(
        catalog.lookup("zhipuai", "glm-5.4"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches normalized model IDs across date suffixes, variant/window tags, dot-dash, and routing/Bedrock prefixes", () => {
    const catalog = new PriceCatalog();

    // Real bundled models with routing prefix, `:high` variant, and `[1m]` context mark
    const glm = catalog.lookup("claude", "zhipu/glm-5.4:high[1m]");
    expect(glm).toBeDefined();
    expect(expectPresent(glm).input).toBeGreaterThan(0);

    // Date-suffixed Anthropic snapshot
    const sonnetSnap = catalog.lookup("claude", "claude-sonnet-4-5-20250929");
    expect(sonnetSnap).toBeDefined();
    expect(expectPresent(sonnetSnap).input).toBeCloseTo(3, 6);
    expect(expectPresent(sonnetSnap).output).toBeCloseTo(15, 6);

    // Dot-dash equivalence + MMDD snapshot date
    const deepseek = catalog.lookup("deepseek", "deepseek-v4-1-flash-1017");
    expect(deepseek).toBeDefined();
    expect(expectPresent(deepseek).input).toBeGreaterThan(0);

    // Dot-dash equivalence: 4.6 <-> 4-6
    const opusDot = catalog.lookup("anthropic", "claude-opus-4.6");
    const opusDash = catalog.lookup("anthropic", "claude-opus-4-6");
    expect(opusDot).toBeDefined();
    expect(opusDash).toBeDefined();
    expect(expectPresent(opusDot).input).toBeCloseTo(
      expectPresent(opusDash).input,
      9,
    );

    // Parenthetical variant and `-latest` suffix
    expect(
      catalog.lookup("claude", "claude-opus-4-6(high)")?.input,
    ).toBeCloseTo(expectPresent(opusDash).input, 9);
    expect(
      catalog.lookup("claude", "claude-opus-4-6-latest")?.input,
    ).toBeCloseTo(expectPresent(opusDash).input, 9);

    // Bedrock geo + maker + version framing
    const bedrock = catalog.lookup(
      "bedrock",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    );
    expect(bedrock).toBeDefined();
    expect(expectPresent(bedrock).input).toBeGreaterThan(0);

    // Cross-provider routing prefix
    const routed = catalog.lookup(
      "custom",
      "openrouter/anthropic/claude-opus-4.6:thinking[1m]",
    );
    expect(routed).toBeDefined();
    expect(expectPresent(routed).input).toBeCloseTo(
      expectPresent(opusDash).input,
      9,
    );

    // Vertex `@YYYYMMDD` snapshot
    const synthetic = new PriceCatalog({
      catalog: parseModelsDevApi({
        anthropic: {
          models: {
            "claude-sonnet-4-5": {
              id: "claude-sonnet-4-5",
              cost: {
                input: 3,
                output: 15,
                cache_read: 0.3,
                cache_write: 3.75,
              },
            },
          },
        },
      }),
    });
    expect(
      synthetic.lookup("vertex", "claude-sonnet-4-5@20250929")?.input,
    ).toBe(3);
  });

  it("computes cost to 1e-9 precision with separate input, output, cache read, 5m and 1h cache write rates", () => {
    const price = withOneHourFor("claude-sonnet-test", {
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
      cacheWrite1h: 0,
    });
    expect(price.cacheWrite1h).toBeCloseTo(6, 9);

    const cost = computeCost(price, {
      input: 100_000,
      output: 20_000,
      cacheRead: 500_000,
      cacheWrite: 50_000,
      cacheWrite1h: 20_000,
    });
    const expected =
      (100_000 * 3 + 20_000 * 15 + 500_000 * 0.3 + 30_000 * 3.75 + 20_000 * 6) /
      1e6;
    expect(Math.abs(cost - expected)).toBeLessThan(1e-9);

    // Cache savings: read saved 500k * (3 - 0.3), minus write premiums 30k*0.75 + 20k*3
    const savings = computeCacheSavings(price, {
      input: 100_000,
      output: 20_000,
      cacheRead: 500_000,
      cacheWrite: 50_000,
      cacheWrite1h: 20_000,
    });
    const expectedSavings =
      (500_000 * (3 - 0.3) - 30_000 * 0.75 - 20_000 * 3) / 1e6;
    expect(Math.abs(savings - expectedSavings)).toBeLessThan(1e-9);
  });

  it("does not double-count reasoning tokens (already part of output)", () => {
    const catalog = new PriceCatalog({
      catalog: parseModelsDevApi({
        openai: {
          models: {
            "o3-test": {
              id: "o3-test",
              cost: { input: 2, output: 8, cache_read: 0.5 },
            },
          },
        },
      }),
    });
    const withoutReasoning = catalog.price("openai", "o3-test", {
      input: 10_000,
      output: 5000,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const withReasoning = catalog.price("openai", "o3-test", {
      input: 10_000,
      output: 5000,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 3000,
    });
    expect(withReasoning.priceKnown).toBe(true);
    expect(Math.abs(withReasoning.cost - withoutReasoning.cost)).toBeLessThan(
      1e-9,
    );
    expect(
      Math.abs(withReasoning.cost - (10_000 * 2 + 5000 * 8) / 1e6),
    ).toBeLessThan(1e-9);
  });

  it("marks unknown models as unpriced (cost = 0, priceKnown = false) without unbounded prefix guessing", () => {
    const catalog = new PriceCatalog({
      catalog: parseModelsDevApi({
        anthropic: {
          models: {
            "claude-opus-5": {
              id: "claude-opus-5",
              cost: {
                input: 5,
                output: 25,
                cache_read: 0.5,
                cache_write: 6.25,
              },
            },
          },
        },
      }),
    });
    for (const bad of [
      "claude-opus-5-custom-ft",
      "claude-opus-5-pro-private",
      "unknown-model",
      "default",
      "auto",
      "",
    ]) {
      const unknown = catalog.price("anthropic", bad, {
        input: 100_000,
        output: 50_000,
        cacheRead: 0,
        cacheWrite: 0,
      });
      expect(unknown.priceKnown, bad).toBe(false);
      expect(unknown.cost, bad).toBe(0);
    }
  });

  it("applies user custom price overrides ahead of catalog defaults", () => {
    const catalog = new PriceCatalog({
      catalog: parseModelsDevApi({
        anthropic: {
          models: {
            "claude-opus-5": {
              id: "claude-opus-5",
              cost: { input: 5, output: 25 },
            },
          },
        },
      }),
      customPrices: [
        {
          provider: "",
          model: "my-private-model",
          input: 1.5,
          output: 6,
          cacheRead: 0.15,
          cacheWrite: 0,
          cacheWrite1h: 0,
          updatedAt: 1000,
        },
        {
          provider: "anthropic",
          model: "claude-opus-5",
          input: 2,
          output: 10,
          cacheRead: 0.2,
          cacheWrite: 2.5,
          cacheWrite1h: 4,
          updatedAt: 1000,
        },
      ],
    });

    const priv = catalog.price("custom", "my-private-model:high[1m]", {
      input: 1_000_000,
      output: 100_000,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(priv.priceKnown).toBe(true);
    expect(priv.cost).toBeCloseTo(1.5 + 0.6, 9);

    const overridden = catalog.price("claude", "claude-opus-5", {
      input: 1_000_000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(overridden.cost).toBeCloseTo(2, 9);

    // Clearing custom overrides restores catalog & unpriced state.
    catalog.setCustomPrices([]);
    expect(
      catalog.price("custom", "my-private-model", {
        input: 1_000_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      }).priceKnown,
    ).toBe(false);
    expect(
      catalog.price("claude", "claude-opus-5", {
        input: 1_000_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      }).cost,
    ).toBeCloseTo(5, 9);
  });

  it("applies context-length tiers based on total prompt tokens", () => {
    const catalog = new PriceCatalog({
      catalog: parseModelsDevApi({
        openai: {
          models: {
            "tiered-model": {
              id: "tiered-model",
              cost: {
                input: 2,
                output: 10,
                cache_read: 0.2,
                context_over_200k: { input: 4, output: 15, cache_read: 0.4 },
              },
            },
          },
        },
      }),
    });
    const under = catalog.price("openai", "tiered-model", {
      input: 100_000,
      output: 10_000,
      cacheRead: 50_000,
      cacheWrite: 0,
    });
    expect(
      Math.abs(under.cost - (100_000 * 2 + 10_000 * 10 + 50_000 * 0.2) / 1e6),
    ).toBeLessThan(1e-9);

    const over = catalog.price("openai", "tiered-model", {
      input: 150_000,
      output: 10_000,
      cacheRead: 100_000,
      cacheWrite: 0,
    });
    expect(
      Math.abs(over.cost - (150_000 * 4 + 10_000 * 15 + 100_000 * 0.4) / 1e6),
    ).toBeLessThan(1e-9);
  });

  it("prefers provider-reported cost when positive", () => {
    const catalog = new PriceCatalog({
      catalog: parseModelsDevApi({}),
    });
    const res = catalog.price(
      "custom",
      "unknown-model",
      { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
      0.042,
    );
    expect(res.priceKnown).toBe(true);
    expect(Math.abs(res.cost - 0.042)).toBeLessThan(1e-9);
  });

  it("refreshes from models.dev and preserves existing catalog on failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-pricing-"));
    try {
      const cachePath = join(dir, "pricing-cache.json");
      const catalog = new PriceCatalog({
        cachePath,
        catalog: parseModelsDevApi({
          anthropic: {
            models: {
              "model-a": { id: "model-a", cost: { input: 1, output: 2 } },
            },
          },
        }),
      });
      const failed = await catalog.refresh(async () => {
        throw new Error("offline");
      });
      expect(failed.ok).toBe(false);
      expect(catalog.lookup("anthropic", "model-a")).toBeDefined();

      const ok = await catalog.refresh(
        async () =>
          new Response(
            JSON.stringify({
              anthropic: {
                models: {
                  "model-b": { id: "model-b", cost: { input: 3, output: 9 } },
                },
              },
            }),
            { status: 200 },
          ),
        () => 1_700_000_000_000,
      );
      expect(ok.ok).toBe(true);
      expect(ok.updatedAt).toBe(1_700_000_000_000);
      expect(catalog.lookup("anthropic", "model-b")?.output).toBe(9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
