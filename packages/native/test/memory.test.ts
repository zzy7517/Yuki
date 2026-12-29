import { describe, expect, it } from "vitest";
import {
  memoryCountIndependentHits,
  memoryEstimateTokens,
  memoryRankCandidates,
} from "../src/runtime.mjs";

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
});
