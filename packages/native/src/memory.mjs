const MAX_U32 = 4_294_967_295;

function toNonNegativeU32(value) {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(MAX_U32, Math.floor(value)) >>> 0;
}

export function createMemoryPrecheck({ withBuffer, withText }) {
  function memoryEstimateTokens(text) {
    if (text.length === 0) {
      return 0;
    }
    return withText(
      0,
      text,
      "",
      (api, ptr) => api.yuki_mem_estimate_tokens(ptr, text.length) >>> 0,
    );
  }

  function memoryCountIndependentHits(hits) {
    const count = hits.length;
    if (count <= 1) {
      return count;
    }
    const words = count * 4;
    return withBuffer(words * 4, (api, ptr) => {
      const buf = new Uint32Array(api.memory.buffer, ptr, words);
      for (let i = 0; i < count; i += 1) {
        const hit = hits[i];
        const base = i * 4;
        buf[base] = hit.normId >>> 0;
        buf[base + 1] = toNonNegativeU32(hit.start);
        buf[base + 2] = toNonNegativeU32(hit.end);
        buf[base + 3] = toNonNegativeU32(hit.df);
      }
      const independent = api.yuki_mem_count_independent(ptr, words) >>> 0;
      if (independent > count) {
        throw new RangeError(
          `Unexpected yuki_mem_count_independent result: ${independent} > ${count}`,
        );
      }
      return independent;
    });
  }

  function memoryRankCandidates(input) {
    const { terms, hits, candidates, recallCue, maxDf, ultraDf, maxClues } =
      input;
    const numCands = candidates.length;
    const capClues =
      Number.isFinite(maxClues) && maxClues > 0
        ? Math.min(numCands, Math.floor(maxClues))
        : 0;
    if (numCands === 0 || capClues === 0) {
      return [];
    }

    const numTerms = terms.length;
    const numHits = hits.length;
    const tsIdBytes = numCands * 16; // 2 * f64 per candidate (16-byte aligned at ptr + 0)
    const termsBytes = numTerms * 16; // 4 * u32 per term
    const hitsBytes = numHits * 8; // 2 * u32 per hit
    const candsBytes = numCands * 12; // 3 * u32 per candidate
    const outBytes = capClues * 12; // 3 * u32 per winner
    const totalBytes = Math.max(
      16,
      tsIdBytes + termsBytes + hitsBytes + candsBytes + outBytes,
    );

    return withBuffer(totalBytes, (api, ptr) => {
      const tsIdPtr = ptr;
      const termsPtr = tsIdPtr + tsIdBytes;
      const hitsPtr = termsPtr + termsBytes;
      const candsPtr = hitsPtr + hitsBytes;
      const outPtr = candsPtr + candsBytes;

      const tsIdView = new Float64Array(
        api.memory.buffer,
        tsIdPtr,
        numCands * 2,
      );
      const termsView = new Uint32Array(
        api.memory.buffer,
        termsPtr,
        numTerms * 4,
      );
      const hitsView = new Uint32Array(api.memory.buffer, hitsPtr, numHits * 2);
      const candsView = new Uint32Array(
        api.memory.buffer,
        candsPtr,
        numCands * 3,
      );

      for (let i = 0; i < numTerms; i += 1) {
        const term = terms[i];
        const base = i * 4;
        termsView[base] = term.normId >>> 0;
        termsView[base + 1] = toNonNegativeU32(term.start);
        termsView[base + 2] = toNonNegativeU32(term.end);
        termsView[base + 3] = term.isEntity ? 1 : 0;
      }
      for (let i = 0; i < numHits; i += 1) {
        const hit = hits[i];
        const base = i * 2;
        hitsView[base] = hit.termId >>> 0;
        hitsView[base + 1] = toNonNegativeU32(hit.df);
      }
      for (let i = 0; i < numCands; i += 1) {
        const cand = candidates[i];
        const base = i * 3;
        candsView[base] = cand.hitOffset >>> 0;
        candsView[base + 1] = cand.hitCount >>> 0;
        candsView[base + 2] = cand.kindTag >>> 0;
        tsIdView[i * 2] = cand.ts;
        tsIdView[i * 2 + 1] = cand.id;
      }

      const winners =
        api.yuki_mem_rank_candidates(
          termsPtr,
          numTerms * 4,
          hitsPtr,
          numHits * 2,
          candsPtr,
          numCands * 3,
          tsIdPtr,
          numCands * 2,
          recallCue ? 1 : 0,
          toNonNegativeU32(maxDf),
          toNonNegativeU32(ultraDf),
          capClues >>> 0,
          outPtr,
          capClues * 3,
        ) >>> 0;
      if (winners > capClues) {
        throw new RangeError(
          `Unexpected yuki_mem_rank_candidates winner count: ${winners} > ${capClues}`,
        );
      }
      if (winners === 0) {
        return [];
      }
      // Refresh views after Wasm execution in case linear memory grew.
      const out = new Uint32Array(api.memory.buffer, outPtr, winners * 3);
      const outSigned = new Int32Array(api.memory.buffer, outPtr, winners * 3);
      const ranked = [];
      for (let i = 0; i < winners; i += 1) {
        const index = out[i * 3];
        if (index >= numCands) {
          throw new RangeError(
            `Unexpected yuki_mem_rank_candidates index: ${index} >= ${numCands}`,
          );
        }
        ranked.push({
          index,
          score: outSigned[i * 3 + 1],
          independentCount: out[i * 3 + 2],
        });
      }
      return ranked;
    });
  }

  return {
    memoryEstimateTokens,
    memoryCountIndependentHits,
    memoryRankCandidates,
  };
}
