import type {
  memoryCountIndependentHits,
  memoryEstimateTokens,
  memoryRankCandidates,
} from "./runtime.mjs";

export interface MemoryWasmApi {
  memory: { readonly buffer: ArrayBuffer };
  yuki_mem_estimate_tokens(ptr: number, len: number): number;
  yuki_mem_count_independent(hitsPtr: number, hitsLen: number): number;
  yuki_mem_rank_candidates(
    termsPtr: number,
    termsLen: number,
    hitsPtr: number,
    hitsLen: number,
    candsPtr: number,
    candsLen: number,
    tsIdPtr: number,
    tsIdLen: number,
    recallCue: number,
    maxDf: number,
    ultraDf: number,
    maxClues: number,
    outPtr: number,
    outLen: number,
  ): number;
}

export function createMemoryPrecheck(host: {
  withBuffer<T>(length: number, use: (api: MemoryWasmApi, ptr: number) => T): T;
  withText<T>(
    prefix: number,
    text: string,
    suffix: string,
    use: (api: MemoryWasmApi, ptr: number) => T,
  ): T;
}): {
  memoryEstimateTokens: typeof memoryEstimateTokens;
  memoryCountIndependentHits: typeof memoryCountIndependentHits;
  memoryRankCandidates: typeof memoryRankCandidates;
};
