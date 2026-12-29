const MAX_U32 = 4_294_967_295;
const INVALID_RESULT = MAX_U32;

function assertU32(value, label) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_U32
  ) {
    throw new RangeError(
      `Invalid ${label}: expected u32 integer, got ${String(value)}`,
    );
  }
  return value;
}

function assertSpan(start, end, label) {
  const s = assertU32(start, `${label}.start`);
  const e = assertU32(end, `${label}.end`);
  if (s > e) {
    throw new RangeError(`Invalid ${label} span: start (${s}) > end (${e})`);
  }
  return [s, e];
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
    for (let i = 0; i < count; i += 1) {
      const hit = hits[i];
      assertU32(hit.normId, "hit.normId");
      assertSpan(hit.start, hit.end, "hit");
      assertU32(hit.df, "hit.df");
    }
    if (count <= 1) {
      return count;
    }
    const words = count * 4;
    return withBuffer(words * 4, (api, ptr) => {
      const buf = new Uint32Array(api.memory.buffer, ptr, words);
      for (let i = 0; i < count; i += 1) {
        const hit = hits[i];
        const base = i * 4;
        buf[base] = hit.normId;
        buf[base + 1] = hit.start;
        buf[base + 2] = hit.end;
        buf[base + 3] = hit.df;
      }
      const independent = api.yuki_mem_count_independent(ptr, words) >>> 0;
      if (independent === INVALID_RESULT || independent > count) {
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
    const validMaxDf = assertU32(maxDf, "maxDf");
    const validUltraDf = assertU32(ultraDf, "ultraDf");
    const validMaxClues = assertU32(maxClues, "maxClues");

    const numTerms = terms.length;
    const numHits = hits.length;
    const numCands = candidates.length;

    for (let i = 0; i < numTerms; i += 1) {
      const term = terms[i];
      assertU32(term.normId, "term.normId");
      assertSpan(term.start, term.end, "term");
    }
    for (let i = 0; i < numHits; i += 1) {
      const hit = hits[i];
      const termId = assertU32(hit.termId, "hit.termId");
      if (termId >= numTerms) {
        throw new RangeError(
          `Invalid hit.termId: ${termId} >= numTerms (${numTerms})`,
        );
      }
      assertU32(hit.df, "hit.df");
    }
    for (let i = 0; i < numCands; i += 1) {
      const cand = candidates[i];
      const hitOffset = assertU32(cand.hitOffset, "candidate.hitOffset");
      const hitCount = assertU32(cand.hitCount, "candidate.hitCount");
      if (hitOffset + hitCount > numHits) {
        throw new RangeError(
          `Invalid candidate hit slice: ${hitOffset} + ${hitCount} > numHits (${numHits})`,
        );
      }
      const kindTag = assertU32(cand.kindTag, "candidate.kindTag");
      if (kindTag > 2) {
        throw new RangeError(
          `Invalid candidate.kindTag: expected 0, 1, or 2, got ${kindTag}`,
        );
      }
      if (typeof cand.ts !== "number") {
        throw new RangeError(`Invalid candidate.ts: ${String(cand.ts)}`);
      }
      if (typeof cand.id !== "number") {
        throw new RangeError(`Invalid candidate.id: ${String(cand.id)}`);
      }
    }

    const capClues = Math.min(numCands, validMaxClues);
    if (numCands === 0 || capClues === 0) {
      return [];
    }

    const tsIdBytes = numCands * 16; // 2 * f64 per candidate (16-byte aligned at ptr + 0)
    const outScoresBytes = capClues * 8; // 1 * f64 per winner (8-byte aligned after tsIdBytes)
    const termsBytes = numTerms * 16; // 4 * u32 per term
    const hitsBytes = numHits * 8; // 2 * u32 per hit
    const candsBytes = numCands * 12; // 3 * u32 per candidate
    const outBytes = capClues * 8; // 2 * u32 per winner [cand_idx, independent_count]
    const totalBytes = Math.max(
      16,
      tsIdBytes +
        outScoresBytes +
        termsBytes +
        hitsBytes +
        candsBytes +
        outBytes,
    );

    return withBuffer(totalBytes, (api, ptr) => {
      const tsIdPtr = ptr;
      const outScoresPtr = tsIdPtr + tsIdBytes;
      const termsPtr = outScoresPtr + outScoresBytes;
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
        termsView[base] = term.normId;
        termsView[base + 1] = term.start;
        termsView[base + 2] = term.end;
        termsView[base + 3] = term.isEntity ? 1 : 0;
      }
      for (let i = 0; i < numHits; i += 1) {
        const hit = hits[i];
        const base = i * 2;
        hitsView[base] = hit.termId;
        hitsView[base + 1] = hit.df;
      }
      for (let i = 0; i < numCands; i += 1) {
        const cand = candidates[i];
        const base = i * 3;
        candsView[base] = cand.hitOffset;
        candsView[base + 1] = cand.hitCount;
        candsView[base + 2] = cand.kindTag;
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
          validMaxDf,
          validUltraDf,
          capClues,
          outPtr,
          capClues * 2,
          outScoresPtr,
          capClues,
        ) >>> 0;
      if (winners === INVALID_RESULT || winners > capClues) {
        throw new RangeError(
          `Unexpected yuki_mem_rank_candidates winner count: ${winners} > ${capClues}`,
        );
      }
      if (winners === 0) {
        return [];
      }
      // Refresh views after Wasm execution in case linear memory grew.
      const out = new Uint32Array(api.memory.buffer, outPtr, winners * 2);
      const outScores = new Float64Array(
        api.memory.buffer,
        outScoresPtr,
        winners,
      );
      const ranked = [];
      for (let i = 0; i < winners; i += 1) {
        const index = out[i * 2];
        if (index >= numCands) {
          throw new RangeError(
            `Unexpected yuki_mem_rank_candidates index: ${index} >= ${numCands}`,
          );
        }
        ranked.push({
          index,
          score: outScores[i],
          independentCount: out[i * 2 + 1],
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
