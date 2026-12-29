import { describe, expect, it } from "vitest";
import { createMemoryPrecheck, type MemoryWasmApi } from "../src/memory.mjs";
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

  it("refreshes views across Wasm memory growth and rejects out-of-range return counts", () => {
    const growingApi: MemoryWasmApi = {
      memory: { buffer: new ArrayBuffer(4096) },
      yuki_mem_estimate_tokens: () => 0,
      yuki_mem_count_independent: () => 1,
      yuki_mem_rank_candidates: (
        _tp,
        _tl,
        _hp,
        _hl,
        _cp,
        _cl,
        _tsp,
        _tsl,
        _rc,
        _md,
        _ud,
        _mc,
        outPtr,
      ) => {
        const grown = new ArrayBuffer(8192);
        const out = new Uint32Array(grown, outPtr, 3);
        out[0] = 0;
        out[1] = 44;
        out[2] = 1;
        growingApi.memory = { buffer: grown };
        return 1;
      },
    };
    const grownWrapped = createMemoryPrecheck({
      withBuffer: (_len, use) => use(growingApi, 0),
      withText: (_p, _t, _s, use) => use(growingApi, 0),
    });
    expect(
      grownWrapped.memoryRankCandidates({
        terms: [{ normId: 0, start: 0, end: 2, isEntity: true }],
        hits: [{ termId: 0, df: 1 }],
        candidates: [{ hitOffset: 0, hitCount: 1, kindTag: 2, ts: 1, id: 1 }],
        recallCue: false,
        maxDf: 5,
        ultraDf: 2,
        maxClues: 1,
      }),
    ).toEqual([{ index: 0, score: 44, independentCount: 1 }]);

    const badApi: MemoryWasmApi = {
      memory: { buffer: new ArrayBuffer(4096) },
      yuki_mem_count_independent: () => 99,
      yuki_mem_rank_candidates: () => 99,
      yuki_mem_estimate_tokens: () => 0,
    };
    const badWrapped = createMemoryPrecheck({
      withBuffer: (_len, use) => use(badApi, 0),
      withText: (_p, _t, _s, use) => use(badApi, 0),
    });
    expect(() =>
      badWrapped.memoryCountIndependentHits([
        { normId: 0, start: 0, end: 2, df: 1 },
        { normId: 1, start: 3, end: 5, df: 1 },
      ]),
    ).toThrow(/Unexpected yuki_mem_count_independent result: 99/u);
    expect(() =>
      badWrapped.memoryRankCandidates({
        terms: [{ normId: 0, start: 0, end: 2, isEntity: true }],
        hits: [{ termId: 0, df: 1 }],
        candidates: [{ hitOffset: 0, hitCount: 1, kindTag: 2, ts: 1, id: 1 }],
        recallCue: false,
        maxDf: 5,
        ultraDf: 2,
        maxClues: 1,
      }),
    ).toThrow(/Unexpected yuki_mem_rank_candidates winner count: 99/u);
  });
});
