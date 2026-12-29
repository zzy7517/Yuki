import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { assert, describe, expect, it } from "vitest";
import {
  memoryBuildSnippet,
  memoryCountIndependentHits,
  memoryEstimateTokens,
  memoryExtractTerms,
  memoryFilterMandatoryIdentifiers,
  memoryFindIdentifier,
  memoryFormatClues,
  memoryHasRecallCue,
  memoryRankCandidates,
} from "../src/runtime.mjs";

interface RawMemoryCoreExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  readonly blood_alloc: (size: number, align: number) => number;
  readonly blood_free: (ptr: number, size: number) => void;
  readonly yuki_mem_extract_terms: (...args: number[]) => number;
  readonly yuki_mem_filter_mandatory_ids: (...args: number[]) => number;
  readonly yuki_mem_find_identifier: (...args: number[]) => number;
  readonly yuki_mem_build_snippet: (...args: number[]) => number;
  readonly yuki_mem_format_clues: (...args: number[]) => number;
}

declare const WebAssembly: {
  readonly Module: new (bytes: Uint8Array) => object;
  readonly Instance: new (
    mod: object,
  ) => {
    readonly exports: Partial<RawMemoryCoreExports>;
  };
};

function instantiateRawCore(): Partial<RawMemoryCoreExports> {
  const src = readFileSync(
    resolve(import.meta.dirname, "../src/core.gen.mjs"),
    "utf8",
  );
  const match = /export const core =\s*"([^"]+)";/u.exec(src);
  assert.isNotNull(match);
  const payload = match[1];
  assert.isDefined(payload);
  const wasm = inflateRawSync(Buffer.from(payload, "base64"));
  const exports = new WebAssembly.Instance(new WebAssembly.Module(wasm))
    .exports;
  const ctors: unknown = Reflect.get(exports, "__wasm_call_ctors");
  if (typeof ctors === "function") {
    Reflect.apply(ctors, undefined, []);
  }
  return exports;
}

describe("native memory precheck rules", () => {
  it("estimates tokens across empty, CJK, ASCII, surrogate pairs, lone surrogates, and >1 MiB inputs", () => {
    expect(memoryEstimateTokens("")).toBe(0);
    expect(memoryEstimateTokens("🚀🚀🚀🚀")).toBe(2);
    expect(memoryEstimateTokens("中文测试")).toBe(5);
    expect(memoryEstimateTokens("中文🚀test")).toBe(4);
    expect(memoryEstimateTokens("\uD83Dabc")).toBe(2);
    const huge = "a".repeat(600_000);
    expect(memoryEstimateTokens(huge)).toBe(Math.ceil(600_000 / 3.5));
  });

  it("deduplicates overlapping hits and ranks candidate batches with exact tie-breaking", () => {
    expect(
      memoryCountIndependentHits([
        { normId: 1, start: 0, end: 4, df: 3 },
        { normId: 2, start: 1, end: 5, df: 3 },
        { normId: 3, start: 0, end: 3, df: 3 },
        { normId: 4, start: 2, end: 5, df: 3 },
      ]),
    ).toBe(1);
    expect(
      memoryCountIndependentHits([
        { normId: 1, start: 0, end: 3, df: 3 },
        { normId: 2, start: 3, end: 6, df: 3 },
      ]),
    ).toBe(2);

    const ranked = memoryRankCandidates({
      terms: [
        { normId: 0, start: 0, end: 9, isEntity: true },
        { normId: 1, start: 10, end: 18, isEntity: true },
      ],
      hits: [
        { termId: 0, df: 1 },
        { termId: 0, df: 1 },
        { termId: 0, df: 2 },
        { termId: 1, df: 3 },
        { termId: 1, df: 3 },
      ],
      candidates: [
        { hitOffset: 0, hitCount: 1, kindTag: 2, ts: 1000, id: 1 },
        { hitOffset: 1, hitCount: 1, kindTag: 2, ts: 2000, id: 2 },
        { hitOffset: 2, hitCount: 2, kindTag: 1, ts: 500, id: 3 },
        { hitOffset: 4, hitCount: 1, kindTag: 0, ts: 9000, id: 5 },
      ],
      recallCue: false,
      maxDf: 5,
      ultraDf: 2,
      maxClues: 3,
    });
    expect(ranked).toEqual([
      { index: 2, score: 61, independentCount: 2 },
      { index: 1, score: 44, independentCount: 1 },
      { index: 0, score: 44, independentCount: 1 },
    ]);
  });

  it("enforces strict total order on NaN and Infinity ts/id without comparator cycles", () => {
    const trio = memoryRankCandidates({
      terms: [{ normId: 0, start: 0, end: 5, isEntity: true }],
      hits: [
        { termId: 0, df: 1 },
        { termId: 0, df: 1 },
        { termId: 0, df: 1 },
      ],
      candidates: [
        { hitOffset: 0, hitCount: 1, kindTag: 2, ts: 1000, id: 10 },
        { hitOffset: 1, hitCount: 1, kindTag: 2, ts: Number.NaN, id: 5 },
        { hitOffset: 2, hitCount: 1, kindTag: 2, ts: 2000, id: 1 },
      ],
      recallCue: false,
      maxDf: 5,
      ultraDf: 2,
      maxClues: 5,
    });
    expect(trio.map((w) => w.index)).toEqual([2, 0, 1]);

    const tsChoices = [
      1000,
      Number.NaN,
      2000,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    const idChoices = [10, Number.NaN, 20, Number.POSITIVE_INFINITY];
    const hits = Array.from({ length: 64 }, () => ({ termId: 0, df: 1 }));
    const candidates = Array.from({ length: 64 }, (_, i) => ({
      hitOffset: i,
      hitCount: 1,
      kindTag: 2 as const,
      ts: tsChoices[i % tsChoices.length] ?? 0,
      id: idChoices[i % idChoices.length] ?? 0,
    }));
    const ranked = memoryRankCandidates({
      terms: [{ normId: 0, start: 0, end: 5, isEntity: true }],
      hits,
      candidates,
      recallCue: false,
      maxDf: 5,
      ultraDf: 2,
      maxClues: 64,
    });
    expect(ranked).toHaveLength(64);
    // Every finite ts must precede every non-finite ts, and finite ts must be non-increasing.
    let seenNonFiniteTs = false;
    let prevTs = Number.POSITIVE_INFINITY;
    for (const winner of ranked) {
      const cand = candidates[winner.index];
      expect(cand).toBeDefined();
      const ts = cand?.ts ?? 0;
      if (Number.isFinite(ts)) {
        expect(seenNonFiniteTs).toBe(false);
        expect(ts).toBeLessThanOrEqual(prevTs);
        prevTs = ts;
      } else {
        seenNonFiniteTs = true;
      }
    }
  });

  it("preserves exact f64 scores above i32::MAX without wraparound", () => {
    const ranked = memoryRankCandidates({
      terms: [{ normId: 0, start: 0, end: 5, isEntity: true }],
      hits: [{ termId: 0, df: 1 }],
      candidates: [{ hitOffset: 0, hitCount: 1, kindTag: 2, ts: 1000, id: 1 }],
      recallCue: false,
      maxDf: 600_000_000,
      ultraDf: 2,
      maxClues: 5,
    });
    expect(ranked).toEqual([
      { index: 0, score: 2_400_000_024, independentCount: 1 },
    ]);
  });

  it("rejects NaN, negative, out-of-range indices, unknown kindTag, and inverted spans with RangeError", () => {
    expect(() =>
      memoryCountIndependentHits([
        { normId: Number.NaN, start: 0, end: 5, df: 1 },
        { normId: 0, start: 10, end: 15, df: 1 },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      memoryCountIndependentHits([{ normId: -1, start: 0, end: 5, df: 1 }]),
    ).toThrow(RangeError);
    expect(() =>
      memoryCountIndependentHits([{ normId: 0, start: 10, end: 2, df: 1 }]),
    ).toThrow(RangeError);

    expect(() =>
      memoryRankCandidates({
        terms: [{ normId: 0, start: 0, end: 5, isEntity: true }],
        hits: [{ termId: Number.NaN, df: 1 }],
        candidates: [
          { hitOffset: 0, hitCount: 1, kindTag: 2, ts: 1000, id: 1 },
        ],
        recallCue: false,
        maxDf: 5,
        ultraDf: 2,
        maxClues: 5,
      }),
    ).toThrow(RangeError);

    expect(() =>
      memoryRankCandidates({
        terms: [{ normId: Number.NaN, start: 0, end: 5, isEntity: true }],
        hits: [{ termId: 0, df: 1 }],
        candidates: [
          { hitOffset: 0, hitCount: 1, kindTag: 2, ts: 1000, id: 1 },
        ],
        recallCue: false,
        maxDf: 5,
        ultraDf: 2,
        maxClues: 5,
      }),
    ).toThrow(RangeError);

    expect(() =>
      memoryRankCandidates({
        terms: [{ normId: 0, start: 10, end: 2, isEntity: true }],
        hits: [{ termId: 0, df: 1 }],
        candidates: [
          { hitOffset: 0, hitCount: 1, kindTag: 2, ts: 1000, id: 1 },
        ],
        recallCue: false,
        maxDf: 5,
        ultraDf: 2,
        maxClues: 5,
      }),
    ).toThrow(RangeError);

    expect(() =>
      memoryRankCandidates({
        terms: [{ normId: 0, start: 0, end: 5, isEntity: true }],
        hits: [{ termId: 1, df: 1 }],
        candidates: [
          { hitOffset: 0, hitCount: 1, kindTag: 2, ts: 1000, id: 1 },
        ],
        recallCue: false,
        maxDf: 5,
        ultraDf: 2,
        maxClues: 5,
      }),
    ).toThrow(RangeError);

    expect(() =>
      memoryRankCandidates({
        terms: [{ normId: 0, start: 0, end: 5, isEntity: true }],
        hits: [{ termId: 0, df: 1 }],
        candidates: [
          { hitOffset: 1, hitCount: 1, kindTag: 2, ts: 1000, id: 1 },
        ],
        recallCue: false,
        maxDf: 5,
        ultraDf: 2,
        maxClues: 5,
      }),
    ).toThrow(RangeError);

    expect(() => {
      Reflect.apply(memoryRankCandidates, undefined, [
        {
          terms: [{ normId: 0, start: 0, end: 5, isEntity: true }],
          hits: [{ termId: 0, df: 1 }],
          candidates: [
            { hitOffset: 0, hitCount: 1, kindTag: 99, ts: 1000, id: 1 },
          ],
          recallCue: false,
          maxDf: 5,
          ultraDf: 2,
          maxClues: 5,
        },
      ]);
    }).toThrow(RangeError);
  });

  it("refreshes views safely across real Wasm memory growth on large candidate batches", () => {
    const count = 40_000;
    const largeHits = Array.from({ length: count }, (_, i) => ({
      normId: i,
      start: i * 2,
      end: i * 2 + 1,
      df: 1,
    }));
    expect(memoryCountIndependentHits(largeHits)).toBe(count);

    const candCount = 10_000;
    const ranked = memoryRankCandidates({
      terms: [{ normId: 0, start: 0, end: 5, isEntity: true }],
      hits: Array.from({ length: candCount }, () => ({ termId: 0, df: 1 })),
      candidates: Array.from({ length: candCount }, (_, i) => ({
        hitOffset: i,
        hitCount: 1,
        kindTag: 2,
        ts: i,
        id: i,
      })),
      recallCue: false,
      maxDf: 5,
      ultraDf: 2,
      maxClues: 3,
    });
    expect(ranked).toEqual([
      { index: candCount - 1, score: 44, independentCount: 1 },
      { index: candCount - 2, score: 44, independentCount: 1 },
      { index: candCount - 3, score: 44, independentCount: 1 },
    ]);
  });

  it("detects ZH/EN recall cues including /iu U+017F/U+212A folding and >64 KiB inputs", () => {
    expect(memoryHasRecallCue("")).toBe(false);
    expect(memoryHasRecallCue("上次聊的苍穹网关")).toBe(true);
    expect(memoryHasRecallCue("排查过这个问题吗")).toBe(true);
    expect(memoryHasRecallCue("What\t\ndid\u3000we decide?")).toBe(true);
    expect(memoryHasRecallCue("hi\u017Ftory")).toBe(true);
    expect(memoryHasRecallCue("bac\u212A when")).toBe(true);
    expect(memoryHasRecallCue("\u017Fbefore")).toBe(false);
    expect(memoryHasRecallCue("historically")).toBe(false);
    const large = `${"a ".repeat(20_000)}remember`;
    expect(memoryHasRecallCue(large)).toBe(true);
  });

  it("extracts terms across quotes, astral emoji/ZWJ, exotic Unicode, CJK sub-terms, and caps", () => {
    expect(memoryExtractTerms("")).toEqual([]);
    const zwj = "👨‍👩‍👧‍👦";
    const terms = memoryExtractTerms(`${zwj} ZephyrEngine 苍穹网关玄武队列`);
    expect(
      terms.map((t) => [t.term, t.start, t.end, t.isEntity, t.mode]),
    ).toEqual([
      ["ZephyrEngine", 12, 24, true, "u61"],
      ["苍穹网关玄武队列", 25, 33, false, "tri"],
    ]);
    expect(terms[1]?.subTerms?.map((s) => [s.term, s.start, s.end])).toEqual([
      ["苍穹网关", 25, 29],
      ["网关玄武", 27, 31],
      ["玄武队列", 29, 33],
      ["苍穹网", 25, 28],
      ["武队列", 30, 33],
    ]);

    // Exotic Unicode quotes: case-folded dedup (Café/café, İstanbul/i̇stanbul), code-point bounds, non-letter rejection
    const exotic = memoryExtractTerms(
      "`Café` `café` `İstanbul` `i\u0307stanbul` `🚀x` `🚀` `---` ・・",
    );
    expect(exotic.map((t) => [t.term, t.normalized, t.isEntity])).toEqual([
      ["Café", "café", true],
      ["İstanbul", "i\u0307stanbul", true],
      ["🚀x", "🚀x", true],
    ]);

    // Fullwidth digits (U+FF10..U+FF19) and CJK symbol letters/numbers (U+3005..U+3007 々〆〇, U+3021..U+303C)
    // must match /\p{L}|\p{N}/u on both fast and exotic paths.
    expect(memoryExtractTerms('"２０２６"').map((t) => t.term)).toEqual([
      "２０２６",
    ]);
    expect(memoryExtractTerms("「〇〇」").map((t) => t.term)).toEqual(["〇〇"]);
    expect(memoryExtractTerms('"々々"').map((t) => t.term)).toEqual(["々々"]);
    expect(memoryExtractTerms('"é" 「〇〇」').map((t) => t.term)).toEqual([
      "〇〇",
    ]);
    expect(memoryExtractTerms('"éé" 「〇〇」').map((t) => t.term)).toEqual([
      "éé",
      "〇〇",
    ]);

    // Global Leader treats single-digit #N as entity
    expect(memoryExtractTerms("review #1", false).map((t) => t.term)).toEqual([
      "review",
    ]);
    expect(memoryExtractTerms("review #1", true).map((t) => t.term)).toEqual([
      "review",
      "#1",
    ]);
  });

  it("filters mandatory identifiers in batch and finds boundary-safe matches without looping on empty needle", () => {
    expect(memoryFilterMandatoryIdentifiers([])).toEqual([]);
    expect(
      memoryFilterMandatoryIdentifiers([
        "#450",
        "task-450",
        "p1.cn",
        "apps/host/src/precheck.ts",
        "12:30",
        "p1.123",
      ]),
    ).toEqual([0, 1, 2, 3]);

    expect(memoryFindIdentifier("abc", [""])).toBeNull();
    expect(memoryFindIdentifier("   ", [""])).toEqual({ index: 0, pos: 0 });
    expect(
      memoryFindIdentifier(
        "operation bot fixed P1.CN yesterday",
        ["#450", "p1.cn"],
        true,
      ),
    ).toEqual({ index: 1, pos: 20 });
    expect(
      memoryFindIdentifier(
        "operation bot old-p1.cn and p1.cn2",
        ["p1.cn"],
        true,
      ),
    ).toBeNull();
    // Non-ASCII case-folding slow path (Café + İstanbul -> "café i\u0307stanbul p1.cn", pos 15)
    expect(
      memoryFindIdentifier("Café İstanbul p1.cn", ["p1.cn"], true),
    ).toEqual({ index: 0, pos: 15 });
  });

  it("builds snippets and formats clue batches within strict budgets and rejects invalid inputs", () => {
    const built = memoryBuildSnippet({
      content: "  Alpha\u3000\u00A0\n\tBeta  ",
      originalLength: 17,
      hasFullText: false,
      matchedTerms: ["beta"],
      maxChars: 180,
    });
    expect(built).toEqual({ snippet: "Alpha Beta", truncated: false });

    // >64 KiB content falls back to ephemeral withBuffer cleanly
    const hugeContent = `${"x".repeat(40_000)} TargetMarker_99 ${"y".repeat(40_000)}`;
    const hugeBuilt = memoryBuildSnippet({
      content: hugeContent,
      originalLength: hugeContent.length,
      hasFullText: false,
      matchedTerms: ["TargetMarker_99"],
      maxChars: 120,
    });
    expect(hugeBuilt.truncated).toBe(true);
    expect(hugeBuilt.snippet).toContain("TargetMarker_99");

    const formatted = memoryFormatClues({
      header: "Header:",
      clues: [
        {
          prefix: "- conv:1 (2026-12-20 12:00Z, seq 1): ",
          tail: "（原文 300 字）",
          snippet: `${"detail ".repeat(20)}ObsidianShard_1${" tail".repeat(12)}`,
          truncated: false,
          matchedTerms: ["ObsidianShard_1"],
        },
      ],
      maxTokens: 45,
    });
    expect(formatted.entries).toHaveLength(1);
    expect(formatted.entries[0]?.changed).toBe(true);
    expect(formatted.estimatedTokens).toBeLessThanOrEqual(45);

    expect(() =>
      memoryBuildSnippet({
        content: "abc",
        originalLength: Number.NaN,
        hasFullText: false,
        matchedTerms: [],
        maxChars: 80,
      }),
    ).toThrow(RangeError);
    expect(() =>
      memoryBuildSnippet({
        content: "abc",
        originalLength: 3,
        hasFullText: false,
        matchedTerms: [],
        maxChars: -1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      memoryFormatClues({
        header: "Header:",
        clues: [],
        maxTokens: Number.NaN,
      }),
    ).toThrow(RangeError);
  });

  it("fails closed with 0xFFFF_FFFF on raw malformed Wasm ABI calls", () => {
    const api = instantiateRawCore();
    assert.isDefined(api.memory);
    assert.isDefined(api.blood_alloc);
    assert.isDefined(api.blood_free);
    assert.isDefined(api.yuki_mem_extract_terms);
    assert.isDefined(api.yuki_mem_filter_mandatory_ids);
    assert.isDefined(api.yuki_mem_find_identifier);
    assert.isDefined(api.yuki_mem_build_snippet);
    assert.isDefined(api.yuki_mem_format_clues);
    const INVALID = 4_294_967_295;
    const ptr = api.blood_alloc(4096, 16) >>> 0;
    // Use disjoint non-aliasing slices so Blood's aliasing guard does not trap before validation.
    const pIn = ptr;
    const pMeta = ptr + 256;
    const pOutA = ptr + 512;
    const pOutB = ptr + 1536;
    const pOutC = ptr + 3072;
    try {
      // Unknown flags / undersized output buffers in yuki_mem_extract_terms
      expect(
        api.yuki_mem_extract_terms(
          pIn,
          4,
          pIn + 32,
          0,
          pMeta,
          0,
          9,
          pOutA,
          112,
          pOutB,
          256,
        ) >>> 0,
      ).toBe(INVALID);
      expect(
        api.yuki_mem_extract_terms(
          pIn,
          4,
          pIn + 32,
          0,
          pMeta,
          0,
          0,
          pOutA,
          10,
          pOutB,
          256,
        ) >>> 0,
      ).toBe(INVALID);
      // Empty offsets or non-monotonic offsets in yuki_mem_filter_mandatory_ids / find_identifier
      expect(
        api.yuki_mem_filter_mandatory_ids(pIn, 4, pMeta, 0, pOutA, 4) >>> 0,
      ).toBe(INVALID);
      const u32 = new Uint32Array(api.memory.buffer, pMeta, 8);
      u32[0] = 5;
      u32[1] = 2;
      expect(
        api.yuki_mem_find_identifier(
          pIn,
          4,
          pIn + 32,
          6,
          pMeta,
          2,
          0,
          pOutA,
          2,
        ) >>> 0,
      ).toBe(INVALID);
      expect(
        api.yuki_mem_find_identifier(
          pIn,
          4,
          pIn + 32,
          6,
          pMeta,
          1,
          2,
          pOutA,
          2,
        ) >>> 0,
      ).toBe(INVALID);
      // Invalid has_full_text / NaN original_len / undersized out_text in yuki_mem_build_snippet
      expect(
        api.yuki_mem_build_snippet(
          pIn,
          4,
          pIn + 32,
          0,
          pIn + 64,
          0,
          0,
          0,
          pMeta,
          0,
          2,
          4,
          24,
          pOutA,
          8,
          pOutB,
          2,
        ) >>> 0,
      ).toBe(INVALID);
      expect(
        api.yuki_mem_build_snippet(
          pIn,
          4,
          pIn + 32,
          0,
          pIn + 64,
          0,
          0,
          0,
          pMeta,
          0,
          0,
          Number.NaN,
          24,
          pOutA,
          8,
          pOutB,
          2,
        ) >>> 0,
      ).toBe(INVALID);
      expect(
        api.yuki_mem_build_snippet(
          pIn,
          4,
          pIn + 32,
          0,
          pIn + 64,
          0,
          0,
          0,
          pMeta,
          0,
          0,
          4,
          24,
          pOutA,
          2,
          pOutB,
          2,
        ) >>> 0,
      ).toBe(INVALID);
      // Malformed clue_meta stride / OOB header_len in yuki_mem_format_clues
      expect(
        api.yuki_mem_format_clues(
          pIn,
          4,
          10,
          pMeta,
          0,
          pMeta + 64,
          0,
          100,
          pOutA,
          0,
          pOutB,
          0,
          pOutC,
          2,
        ) >>> 0,
      ).toBe(INVALID);
      expect(
        api.yuki_mem_format_clues(
          pIn,
          4,
          4,
          pMeta,
          5,
          pMeta + 64,
          0,
          100,
          pOutA,
          3,
          pOutB,
          0,
          pOutC,
          2,
        ) >>> 0,
      ).toBe(INVALID);
    } finally {
      api.blood_free(ptr, 4096);
    }
  });
});
