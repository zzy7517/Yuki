const MAX_U32 = 4_294_967_295;
const INVALID_RESULT = MAX_U32;
const MAX_TERMS = 16;
const MAX_SUBS = 128;
const TERM_STRIDE = 7;
const CLUE_META_STRIDE = 14;
const SCRATCH_BYTES = 65_536;
const TERM_MODES = ["u61", "tri", "like"];
const QUOTE_CHAR_RE = /[`"「《『]/u;
// Fast range checks:
// - NON_SIMPLE_LOWER_RE: false only for chars whose .toLowerCase() is pure ASCII A-Z -> a-z.
// - NON_SIMPLE_QUOTE_RE: also matches every non-ASCII/non-CJK /\p{L}|\p{N}/u char
//   (including U+3005..U+3007 々〆〇, U+3021..U+303F, and U+FF10..U+FF19 fullwidth digits).
const NON_SIMPLE_LOWER_RE =
  /[\u0080-\u1FFF\u2070-\u2FFF\u3100-\u4DFF\uA000-\uABFF\uD7B0-\uFEFF\uFF20-\uFFFF\u{10000}-\u{10FFFF}]/u;
const NON_SIMPLE_QUOTE_RE =
  /[\u0080-\u1FFF\u2070-\u2FFF\u3005-\u3007\u3021-\u303F\u3100-\u4DFF\uA000-\uABFF\uD7B0-\uFEFF\uFF10-\uFFFF\u{10000}-\u{10FFFF}]/u;
const UNICODE_LN_RE = /[\p{L}\p{N}]/u;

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

function assertNonNegativeFinite(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `Invalid ${label}: expected non-negative finite number, got ${String(value)}`,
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

function buildLowerShadow(text) {
  if (!text.includes("\u0130")) {
    return text.toLowerCase();
  }
  const parts = [];
  for (const cp of text) {
    parts.push(cp === "\u0130" ? "\u0130" : cp.toLowerCase());
  }
  return parts.join("");
}

function writeStr(buf, byteOff, str) {
  if (str.length > 0) {
    buf.write(str, byteOff, "utf16le");
  }
}

function fillLnBits(text, u32, baseU32, lnWords) {
  u32.fill(0, baseU32, baseU32 + lnWords);
  let i = 0;
  for (const cp of text) {
    const c = cp.codePointAt(0);
    if (c < 128) {
      if (
        (c >= 48 && c <= 57) ||
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122)
      ) {
        u32[baseU32 + (i >> 5)] |= 1 << (i & 31);
      }
    } else if (
      // CJK Unified (4E00..9FFF), Hangul Syllables (AC00..D7A3), Hiragana/Katakana letters (3041..30FF)
      (c >= 19_968 && c <= 40_959) ||
      (c >= 44_032 && c <= 55_203) ||
      (c >= 12_353 && c <= 12_438) ||
      (c >= 12_445 && c <= 12_447) ||
      (c >= 12_449 && c <= 12_538) ||
      (c >= 12_540 && c <= 12_543)
    ) {
      u32[baseU32 + (i >> 5)] |= 1 << (i & 31);
    } else if (
      // Skip common punctuation blocks (2000..206F, FF00..FF0F) without regex
      !((c >= 8192 && c <= 8303) || (c >= 65_280 && c <= 65_295)) &&
      UNICODE_LN_RE.test(cp)
    ) {
      u32[baseU32 + (i >> 5)] |= 1 << (i & 31);
    }
    i += cp.length;
  }
}

export function createMemoryPrecheck({
  shared,
  allocate,
  withBuffer,
  liveView,
}) {
  let scratch = null;

  function ensureScratch() {
    const memory = shared.memory;
    if (scratch === null || scratch.memory !== memory) {
      const ptr = allocate(shared, SCRATCH_BYTES);
      const liveMemory = shared.memory;
      scratch = {
        memory: liveMemory,
        ptr,
        buf: liveView(() =>
          Buffer.from(shared.memory.buffer, ptr, SCRATCH_BYTES),
        ),
        u32: liveView(
          () => new Uint32Array(shared.memory.buffer, ptr, SCRATCH_BYTES >> 2),
        ),
        f64: liveView(
          () => new Float64Array(shared.memory.buffer, ptr, SCRATCH_BYTES >> 3),
        ),
      };
    }
    return scratch;
  }

  // Synchronous non-reentrant scratch allocator: avoids per-call blood_alloc/free and
  // TypedArray/Buffer churn on hot paths while keeping >64 KiB inputs on ephemeral withBuffer.
  function withWork(totalBytes, use) {
    const needed = Math.max(16, totalBytes);
    if (needed <= SCRATCH_BYTES) {
      const s = ensureScratch();
      return use(shared, s.ptr, s.buf, s.u32, s.f64);
    }
    return withBuffer(needed, (api, ptr) =>
      use(
        api,
        ptr,
        () => Buffer.from(api.memory.buffer, ptr, needed),
        () => new Uint32Array(api.memory.buffer, ptr, needed >> 2),
        () => new Float64Array(api.memory.buffer, ptr, needed >> 3),
      ),
    );
  }

  function memoryEstimateTokens(text) {
    const len = text.length;
    if (len === 0) {
      return 0;
    }
    return withWork(len * 2, (api, ptr, getBuf) => {
      writeStr(getBuf(), 0, text);
      return api.yuki_mem_estimate_tokens(ptr, len) >>> 0;
    });
  }

  function memoryHasRecallCue(text) {
    const len = text.length;
    if (len === 0) {
      return false;
    }
    return withWork(len * 2, (api, ptr, getBuf) => {
      writeStr(getBuf(), 0, text);
      return api.yuki_mem_has_recall_cue(ptr, len) >>> 0 === 1;
    });
  }

  function memoryFilterMandatoryIdentifiers(lowerTerms) {
    const count = lowerTerms.length;
    if (count === 0) {
      return [];
    }
    let chars = 0;
    for (let i = 0; i < count; i += 1) {
      chars += lowerTerms[i].length;
    }
    const outBytes = count * 4;
    const offsetsBytes = (count + 1) * 4;
    const textBytes = chars * 2;
    return withWork(
      outBytes + offsetsBytes + textBytes,
      (api, ptr, getBuf, getU32) => {
        const u32 = getU32();
        const buf = getBuf();
        const offU32 = count;
        const textOff = outBytes + offsetsBytes;
        let pos = 0;
        for (let i = 0; i < count; i += 1) {
          u32[offU32 + i] = pos;
          const t = lowerTerms[i];
          writeStr(buf, textOff + pos * 2, t);
          pos += t.length;
        }
        u32[offU32 + count] = pos;

        const matched =
          api.yuki_mem_filter_mandatory_ids(
            ptr + textOff,
            chars,
            ptr + outBytes,
            count + 1,
            ptr,
            count,
          ) >>> 0;
        if (matched === INVALID_RESULT || matched > count) {
          throw new RangeError(
            `Unexpected yuki_mem_filter_mandatory_ids count: ${matched}`,
          );
        }
        if (matched === 0) {
          return [];
        }
        const out = getU32();
        const indices = [];
        for (let i = 0; i < count; i += 1) {
          if (out[i] === 1) {
            indices.push(i);
          }
        }
        return indices;
      },
    );
  }

  function memoryFindIdentifier(content, lowerTerms, caseInsensitive = false) {
    const count = lowerTerms.length;
    if (count === 0) {
      return null;
    }
    const foldAscii = caseInsensitive && !NON_SIMPLE_LOWER_RE.test(content);
    const scanText =
      caseInsensitive && !foldAscii ? content.toLowerCase() : content;

    let idChars = 0;
    for (let i = 0; i < count; i += 1) {
      idChars += lowerTerms[i].length;
    }
    const outBytes = 8; // 2 * u32
    const offsetsBytes = (count + 1) * 4;
    const contentBytes = scanText.length * 2;
    const idTextBytes = idChars * 2;
    const totalBytes = outBytes + offsetsBytes + contentBytes + idTextBytes;

    return withWork(totalBytes, (api, ptr, getBuf, getU32) => {
      const u32 = getU32();
      const buf = getBuf();
      const offsetsU32 = 2;
      const contentOff = outBytes + offsetsBytes;
      const idTextOff = contentOff + contentBytes;

      writeStr(buf, contentOff, scanText);
      let pos = 0;
      for (let i = 0; i < count; i += 1) {
        u32[offsetsU32 + i] = pos;
        const term = lowerTerms[i];
        writeStr(buf, idTextOff + pos * 2, term);
        pos += term.length;
      }
      u32[offsetsU32 + count] = pos;

      const status =
        api.yuki_mem_find_identifier(
          ptr + contentOff,
          scanText.length,
          ptr + idTextOff,
          idChars,
          ptr + outBytes,
          count + 1,
          foldAscii ? 1 : 0,
          ptr,
          2,
        ) >>> 0;
      if (status === INVALID_RESULT) {
        throw new RangeError("Unexpected yuki_mem_find_identifier failure");
      }
      if (status === 0) {
        return null;
      }
      const out = getU32();
      const index = out[0];
      const matchPos = out[1];
      if (index >= count) {
        throw new RangeError(
          `Unexpected yuki_mem_find_identifier index: ${index} >= ${count}`,
        );
      }
      return { index, pos: matchPos };
    });
  }

  function memoryExtractTerms(text, globalLeader = false) {
    const len = text.length;
    if (len === 0) {
      return [];
    }
    const useExotic =
      QUOTE_CHAR_RE.test(text) && NON_SIMPLE_QUOTE_RE.test(text);
    const lowerShadow = useExotic ? buildLowerShadow(text) : "";
    const lnWords = useExotic ? Math.ceil(len / 32) : 0;

    const outTermsBytes = MAX_TERMS * TERM_STRIDE * 4;
    const outSubsBytes = MAX_SUBS * 2 * 4;
    const lnBytes = lnWords * 4;
    const textBytes = len * 2;
    const lowerBytes = lowerShadow.length * 2;
    const totalBytes =
      outTermsBytes + outSubsBytes + lnBytes + textBytes + lowerBytes;

    return withWork(totalBytes, (api, ptr, getBuf, getU32) => {
      const outSubsOff = outTermsBytes;
      const lnOff = outSubsOff + outSubsBytes;
      const textOff = lnOff + lnBytes;
      const lowerOff = textOff + textBytes;

      const buf = getBuf();
      writeStr(buf, textOff, text);
      if (useExotic) {
        writeStr(buf, lowerOff, lowerShadow);
        fillLnBits(text, getU32(), lnOff >> 2, lnWords);
      }

      const count =
        api.yuki_mem_extract_terms(
          ptr + textOff,
          len,
          ptr + lowerOff,
          lowerShadow.length,
          ptr + lnOff,
          lnWords,
          globalLeader ? 1 : 0,
          ptr,
          MAX_TERMS * TERM_STRIDE,
          ptr + outSubsOff,
          MAX_SUBS * 2,
        ) >>> 0;
      if (count === INVALID_RESULT || count > MAX_TERMS) {
        throw new RangeError(
          `Unexpected yuki_mem_extract_terms count: ${count}`,
        );
      }
      if (count === 0) {
        return [];
      }

      const u32 = getU32();
      const subsU32 = outSubsOff >> 2;
      const terms = [];
      for (let i = 0; i < count; i += 1) {
        const base = i * TERM_STRIDE;
        const sliceStart = u32[base];
        const sliceEnd = u32[base + 1];
        const spanStart = u32[base + 2];
        const spanEnd = u32[base + 3];
        const termFlags = u32[base + 4];
        const subOff = u32[base + 5];
        const subCount = u32[base + 6];
        const mode = TERM_MODES[(termFlags >> 1) & 3];
        if (
          mode === undefined ||
          sliceStart > sliceEnd ||
          sliceEnd > len ||
          subOff + subCount > MAX_SUBS
        ) {
          throw new RangeError("Unexpected yuki_mem_extract_terms record");
        }
        const raw = text.slice(sliceStart, sliceEnd);
        const entry = {
          term: raw,
          normalized: raw.toLowerCase(),
          start: spanStart,
          end: spanEnd,
          isEntity: (termFlags & 1) !== 0,
          mode,
        };
        if (subCount > 0) {
          const subTerms = [];
          for (let s = 0; s < subCount; s += 1) {
            const sBase = subsU32 + (subOff + s) * 2;
            const sStart = u32[sBase];
            const sEnd = u32[sBase + 1];
            const sub = text.slice(sStart, sEnd);
            subTerms.push({
              term: sub,
              normalized: sub,
              start: sStart,
              end: sEnd,
              isEntity: false,
              mode: "tri",
            });
          }
          entry.subTerms = subTerms;
        }
        terms.push(entry);
      }
      return terms;
    });
  }

  function memoryBuildSnippet(input) {
    const {
      content,
      originalLength,
      hasFullText,
      matchedTerms,
      maxChars,
      focus,
    } = input;
    const validOrig = assertNonNegativeFinite(originalLength, "originalLength");
    const validMax = assertNonNegativeFinite(maxChars, "maxChars");
    const clampedMax = Math.min(MAX_U32, Math.max(24, Math.floor(validMax)));

    const needsLower = NON_SIMPLE_LOWER_RE.test(content);
    const lowerContent = needsLower ? content.toLowerCase() : "";
    const hasFocus = typeof focus === "string" && focus.length > 0;
    const focusText = hasFocus ? focus : "";
    const lowerTerms = matchedTerms.map((t) => t.toLowerCase());
    let termsChars = focusText.length;
    for (const lt of lowerTerms) {
      termsChars += lt.length;
    }

    const outMetaBytes = 8; // 2 * u32
    const termSpansBytes = lowerTerms.length * 8;
    const contentBytes = content.length * 2;
    const lowerBytes = lowerContent.length * 2;
    const termsTextBytes = termsChars * 2;
    const outTextCap = content.length + 2;
    const outTextBytes = outTextCap * 2;
    const totalBytes =
      outMetaBytes +
      termSpansBytes +
      contentBytes +
      lowerBytes +
      termsTextBytes +
      outTextBytes;

    return withWork(totalBytes, (api, ptr, getBuf, getU32) => {
      const termSpansOff = outMetaBytes;
      const contentOff = termSpansOff + termSpansBytes;
      const lowerOff = contentOff + contentBytes;
      const termsTextOff = lowerOff + lowerBytes;
      const outTextOff = termsTextOff + termsTextBytes;

      const buf = getBuf();
      const u32 = getU32();
      writeStr(buf, contentOff, content);
      if (needsLower) {
        writeStr(buf, lowerOff, lowerContent);
      }
      const spansU32 = termSpansOff >> 2;
      let tPos = 0;
      if (hasFocus) {
        writeStr(buf, termsTextOff, focusText);
        tPos += focusText.length;
      }
      for (let i = 0; i < lowerTerms.length; i += 1) {
        const lt = lowerTerms[i];
        u32[spansU32 + i * 2] = tPos;
        u32[spansU32 + i * 2 + 1] = lt.length;
        writeStr(buf, termsTextOff + tPos * 2, lt);
        tPos += lt.length;
      }

      const status =
        api.yuki_mem_build_snippet(
          ptr + contentOff,
          content.length,
          ptr + lowerOff,
          lowerContent.length,
          ptr + termsTextOff,
          termsChars,
          0,
          focusText.length,
          ptr + termSpansOff,
          lowerTerms.length * 2,
          hasFullText ? 1 : 0,
          validOrig,
          clampedMax,
          ptr + outTextOff,
          outTextCap,
          ptr,
          2,
        ) >>> 0;
      if (status !== 1) {
        throw new RangeError(
          `Unexpected yuki_mem_build_snippet status: ${status}`,
        );
      }
      const meta = getU32();
      const outLen = meta[0];
      if (outLen > outTextCap) {
        throw new RangeError(
          `Unexpected yuki_mem_build_snippet length: ${outLen} > ${outTextCap}`,
        );
      }
      const snippet =
        outLen === 0
          ? ""
          : getBuf().toString("utf16le", outTextOff, outTextOff + outLen * 2);
      return { snippet, truncated: meta[1] === 1 };
    });
  }

  function memoryFormatClues(input) {
    const { header, clues, maxTokens } = input;
    if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens)) {
      throw new RangeError(
        `Invalid maxTokens: expected finite number, got ${String(maxTokens)}`,
      );
    }
    const numClues = clues.length;
    if (numClues === 0 || maxTokens <= 0) {
      return { entries: [], estimatedTokens: 0 };
    }
    const clampedTokens = Math.min(MAX_U32, Math.floor(maxTokens));
    if (clampedTokens <= 0) {
      return { entries: [], estimatedTokens: 0 };
    }

    const prepared = [];
    let totalChars = header.length;
    let totalTerms = 0;
    let outTextCap = 0;

    for (let i = 0; i < numClues; i += 1) {
      const c = clues[i];
      const needsLower = NON_SIMPLE_LOWER_RE.test(c.snippet);
      const lowerSnippet = needsLower ? c.snippet.toLowerCase() : "";
      const focus = typeof c.focus === "string" ? c.focus : "";
      const lowerTerms = c.matchedTerms.map((t) => t.toLowerCase());
      totalChars +=
        c.prefix.length +
        c.tail.length +
        c.snippet.length +
        lowerSnippet.length +
        focus.length;
      for (const lt of lowerTerms) {
        totalChars += lt.length;
      }
      totalTerms += lowerTerms.length;
      outTextCap += c.snippet.length + 2;
      prepared.push({
        prefix: c.prefix,
        tail: c.tail,
        snippet: c.snippet,
        lowerSnippet,
        focus,
        lowerTerms,
        truncated: Boolean(c.truncated),
      });
    }

    const outSummaryBytes = 8; // 2 * u32
    const outCluesBytes = numClues * 3 * 4;
    const clueMetaBytes = numClues * CLUE_META_STRIDE * 4;
    const termSpansBytes = totalTerms * 2 * 4;
    const textBytes = totalChars * 2;
    const outTextBytes = outTextCap * 2;
    const totalBytes =
      outSummaryBytes +
      outCluesBytes +
      clueMetaBytes +
      termSpansBytes +
      textBytes +
      outTextBytes;

    return withWork(totalBytes, (api, ptr, getBuf, getU32) => {
      const outCluesOff = outSummaryBytes;
      const clueMetaOff = outCluesOff + outCluesBytes;
      const termSpansOff = clueMetaOff + clueMetaBytes;
      const textOff = termSpansOff + termSpansBytes;
      const outTextOff = textOff + textBytes;

      const u32 = getU32();
      const buf = getBuf();
      const clueMetaU32 = clueMetaOff >> 2;
      const termSpansU32 = termSpansOff >> 2;

      let charPos = 0;
      const appendStr = (str) => {
        const off = charPos;
        writeStr(buf, textOff + charPos * 2, str);
        charPos += str.length;
        return off;
      };

      appendStr(header);
      let termIdx = 0;
      for (let i = 0; i < numClues; i += 1) {
        const p = prepared[i];
        const b = clueMetaU32 + i * CLUE_META_STRIDE;
        u32[b] = appendStr(p.prefix);
        u32[b + 1] = p.prefix.length;
        u32[b + 2] = appendStr(p.tail);
        u32[b + 3] = p.tail.length;
        u32[b + 4] = appendStr(p.snippet);
        u32[b + 5] = p.snippet.length;
        u32[b + 6] = appendStr(p.lowerSnippet);
        u32[b + 7] = p.lowerSnippet.length;
        u32[b + 8] = appendStr(p.focus);
        u32[b + 9] = p.focus.length;
        u32[b + 10] = termIdx;
        u32[b + 11] = p.lowerTerms.length;
        u32[b + 12] = p.truncated ? 1 : 0;
        u32[b + 13] = 0;
        for (const lt of p.lowerTerms) {
          u32[termSpansU32 + termIdx * 2] = appendStr(lt);
          u32[termSpansU32 + termIdx * 2 + 1] = lt.length;
          termIdx += 1;
        }
      }

      const status =
        api.yuki_mem_format_clues(
          ptr + textOff,
          totalChars,
          header.length,
          ptr + clueMetaOff,
          numClues * CLUE_META_STRIDE,
          ptr + termSpansOff,
          totalTerms * 2,
          clampedTokens,
          ptr + outCluesOff,
          numClues * 3,
          ptr + outTextOff,
          outTextCap,
          ptr,
          2,
        ) >>> 0;
      if (status !== 1) {
        throw new RangeError(
          `Unexpected yuki_mem_format_clues status: ${status}`,
        );
      }

      const out = getU32();
      const keptCount = out[0];
      const estimatedTokens = out[1];
      if (keptCount > numClues) {
        throw new RangeError(
          `Unexpected yuki_mem_format_clues kept count: ${keptCount} > ${numClues}`,
        );
      }
      if (keptCount === 0) {
        return { entries: [], estimatedTokens: 0 };
      }

      const outCluesU32 = outCluesOff >> 2;
      const outBuf = getBuf();
      const entries = [];
      for (let i = 0; i < keptCount; i += 1) {
        const ob = outCluesU32 + i * 3;
        const changed = out[ob] === 1;
        if (!changed) {
          entries.push({ changed: false });
          continue;
        }
        const off = out[ob + 1];
        const len = out[ob + 2];
        if (off + len > outTextCap) {
          throw new RangeError(
            `Unexpected yuki_mem_format_clues snippet span: ${off} + ${len} > ${outTextCap}`,
          );
        }
        const byteStart = outTextOff + off * 2;
        const snippet =
          len === 0
            ? ""
            : outBuf.toString("utf16le", byteStart, byteStart + len * 2);
        entries.push({ changed: true, snippet });
      }
      return { entries, estimatedTokens };
    });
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
    return withWork(words * 4, (api, ptr, _buf, getU32) => {
      const buf = getU32();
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

    const tsIdBytes = numCands * 16; // 2 * f64 per candidate (8-byte aligned at ptr + 0)
    const outScoresBytes = capClues * 8; // 1 * f64 per winner
    const termsBytes = numTerms * 16; // 4 * u32 per term
    const hitsBytes = numHits * 8; // 2 * u32 per hit
    const candsBytes = numCands * 12; // 3 * u32 per candidate
    const outBytes = capClues * 8; // 2 * u32 per winner
    const totalBytes =
      tsIdBytes +
      outScoresBytes +
      termsBytes +
      hitsBytes +
      candsBytes +
      outBytes;

    return withWork(totalBytes, (api, ptr, _buf, getU32, getF64) => {
      const outScoresOff = tsIdBytes;
      const termsOff = outScoresOff + outScoresBytes;
      const hitsOff = termsOff + termsBytes;
      const candsOff = hitsOff + hitsBytes;
      const outOff = candsOff + candsBytes;

      const f64 = getF64();
      const u32 = getU32();
      const termsU32 = termsOff >> 2;
      const hitsU32 = hitsOff >> 2;
      const candsU32 = candsOff >> 2;

      for (let i = 0; i < numTerms; i += 1) {
        const term = terms[i];
        const base = termsU32 + i * 4;
        u32[base] = term.normId;
        u32[base + 1] = term.start;
        u32[base + 2] = term.end;
        u32[base + 3] = term.isEntity ? 1 : 0;
      }
      for (let i = 0; i < numHits; i += 1) {
        const hit = hits[i];
        const base = hitsU32 + i * 2;
        u32[base] = hit.termId;
        u32[base + 1] = hit.df;
      }
      for (let i = 0; i < numCands; i += 1) {
        const cand = candidates[i];
        const base = candsU32 + i * 3;
        u32[base] = cand.hitOffset;
        u32[base + 1] = cand.hitCount;
        u32[base + 2] = cand.kindTag;
        f64[i * 2] = cand.ts;
        f64[i * 2 + 1] = cand.id;
      }

      const winners =
        api.yuki_mem_rank_candidates(
          ptr + termsOff,
          numTerms * 4,
          ptr + hitsOff,
          numHits * 2,
          ptr + candsOff,
          numCands * 3,
          ptr,
          numCands * 2,
          recallCue ? 1 : 0,
          validMaxDf,
          validUltraDf,
          capClues,
          ptr + outOff,
          capClues * 2,
          ptr + outScoresOff,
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
      const out = getU32();
      const outScores = getF64();
      const outU32 = outOff >> 2;
      const outScoresF64 = outScoresOff >> 3;
      const ranked = [];
      for (let i = 0; i < winners; i += 1) {
        const index = out[outU32 + i * 2];
        if (index >= numCands) {
          throw new RangeError(
            `Unexpected yuki_mem_rank_candidates index: ${index} >= ${numCands}`,
          );
        }
        ranked.push({
          index,
          score: outScores[outScoresF64 + i],
          independentCount: out[outU32 + i * 2 + 1],
        });
      }
      return ranked;
    });
  }

  return {
    memoryEstimateTokens,
    memoryHasRecallCue,
    memoryFilterMandatoryIdentifiers,
    memoryFindIdentifier,
    memoryExtractTerms,
    memoryBuildSnippet,
    memoryFormatClues,
    memoryCountIndependentHits,
    memoryRankCandidates,
  };
}
