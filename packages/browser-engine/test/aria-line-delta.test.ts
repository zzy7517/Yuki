import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { diffLineIds } from "@yuki/native";
import {
  LINE_DELTA_LCS_CELL_LIMIT,
  computeLineDelta,
} from "../src/aria-snapshot";

/**
 * Direct string-compare LCS reference oracle matching the pre-interning algorithm in
 * `aria-snapshot.ts` line-for-line, used to verify behavioral equivalence across golden
 * and structured cases.
 */
function referenceStringLineDelta(
  previousLines: readonly string[],
  currentLines: readonly string[],
): { readonly lines: string[]; readonly changed: boolean } {
  if (
    previousLines.length === currentLines.length &&
    previousLines.every((line, idx) => line === currentLines[idx])
  ) {
    return { lines: ["(no changes)"], changed: false };
  }
  let prefix = 0;
  const minLen = Math.min(previousLines.length, currentLines.length);
  while (prefix < minLen && previousLines[prefix] === currentLines[prefix]) {
    prefix += 1;
  }
  let prevEnd = previousLines.length;
  let currEnd = currentLines.length;
  while (
    prevEnd > prefix &&
    currEnd > prefix &&
    previousLines[prevEnd - 1] === currentLines[currEnd - 1]
  ) {
    prevEnd -= 1;
    currEnd -= 1;
  }
  const prevSlice = previousLines.slice(prefix, prevEnd);
  const currSlice = currentLines.slice(prefix, currEnd);
  const m = prevSlice.length;
  const n = currSlice.length;
  if (m * n > LINE_DELTA_LCS_CELL_LIMIT) {
    return {
      lines: [
        ...prevSlice.map((line) => `- ${line}`),
        ...currSlice.map((line) => `+ ${line}`),
      ],
      changed: true,
    };
  }
  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (prevSlice[i] === currSlice[j]) {
        dp[i * stride + j] = (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1;
      } else {
        const down = dp[(i + 1) * stride + j] ?? 0;
        const right = dp[i * stride + (j + 1)] ?? 0;
        dp[i * stride + j] = down >= right ? down : right;
      }
    }
  }
  const diffLines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (prevSlice[i] === currSlice[j]) {
      i += 1;
      j += 1;
    } else if (
      (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)
    ) {
      diffLines.push(`- ${prevSlice[i] ?? ""}`);
      i += 1;
    } else {
      diffLines.push(`+ ${currSlice[j] ?? ""}`);
      j += 1;
    }
  }
  while (i < m) {
    diffLines.push(`- ${prevSlice[i] ?? ""}`);
    i += 1;
  }
  while (j < n) {
    diffLines.push(`+ ${currSlice[j] ?? ""}`);
    j += 1;
  }
  return { lines: diffLines, changed: true };
}

function buildBoundedLine(
  idx: number,
  first: string,
  last: string,
  prefixText: string,
): string {
  if (idx === 0) {
    return first;
  }
  if (idx === 499) {
    return last;
  }
  return `${prefixText}-${String(idx)}`;
}

function naiveDiffIds(
  prev: Uint32Array,
  curr: Uint32Array,
  limit: number,
): number[] {
  const m = prev.length;
  const n = curr.length;
  if (m * n > limit) {
    const fallback: number[] = [];
    for (let i = 0; i < m; i += 1) {
      fallback.push(i * 2);
    }
    for (let j = 0; j < n; j += 1) {
      fallback.push(j * 2 + 1);
    }
    return fallback;
  }
  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (prev[i] === curr[j]) {
        dp[i * stride + j] = (dp[(i + 1) * stride + j + 1] ?? 0) + 1;
      } else {
        const down = dp[(i + 1) * stride + j] ?? 0;
        const right = dp[i * stride + j + 1] ?? 0;
        dp[i * stride + j] = down >= right ? down : right;
      }
    }
  }
  const ops: number[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (prev[i] === curr[j]) {
      i += 1;
      j += 1;
    } else if (
      (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)
    ) {
      ops.push(i * 2);
      i += 1;
    } else {
      ops.push(j * 2 + 1);
      j += 1;
    }
  }
  while (i < m) {
    ops.push(i * 2);
    i += 1;
  }
  while (j < n) {
    ops.push(j * 2 + 1);
    j += 1;
  }
  return ops;
}

describe("computeLineDelta golden replay, tie-breaking, and 250,000 threshold", () => {
  it("handles no-op inputs including empty arrays and identical duplicate sequences", () => {
    expect(computeLineDelta([], [])).toEqual({
      lines: ["(no changes)"],
      changed: false,
    });
    expect(computeLineDelta(["a", "a", "b"], ["a", "a", "b"])).toEqual({
      lines: ["(no changes)"],
      changed: false,
    });
  });

  it("handles pure insertions, pure deletions, and prefix/suffix trimming with duplicate lines", () => {
    expect(computeLineDelta([], ["a", "b"])).toEqual({
      lines: ["+ a", "+ b"],
      changed: true,
    });
    expect(computeLineDelta(["a", "b"], [])).toEqual({
      lines: ["- a", "- b"],
      changed: true,
    });
    expect(computeLineDelta(["a", "a"], ["a"])).toEqual({
      lines: ["- a"],
      changed: true,
    });
    expect(computeLineDelta(["a", "x", "a"], ["a", "a"])).toEqual({
      lines: ["- x"],
      changed: true,
    });
    expect(
      computeLineDelta(["x", "a", "a", "y"], ["x", "a", "b", "a", "y"]),
    ).toEqual({
      lines: ["+ b"],
      changed: true,
    });
    expect(computeLineDelta(["a", "b", "a"], ["b", "a", "b"])).toEqual({
      lines: ["- a", "+ b"],
      changed: true,
    });
  });

  it("preserves exact equal-length LCS tie-breaking (deletion precedes insertion)", () => {
    // 1-for-1 replacement tie: dp[1][0] == dp[0][1] == 0 -> delete first.
    expect(computeLineDelta(["a"], ["b"])).toEqual({
      lines: ["- a", "+ b"],
      changed: true,
    });

    // 2-element swap tie: two LCS of length 1 (["a"] vs ["b"]).
    // Because down >= right chooses deletion first, "a" is deleted then re-inserted.
    expect(computeLineDelta(["a", "b"], ["b", "a"])).toEqual({
      lines: ["- a", "+ a"],
      changed: true,
    });

    // 4-element block swap tie: two LCS of length 2 (["a","b"] vs ["c","d"]).
    expect(
      computeLineDelta(["a", "b", "c", "d"], ["c", "d", "a", "b"]),
    ).toEqual({
      lines: ["- a", "- b", "+ a", "+ b"],
      changed: true,
    });

    // Interleaved replacement + swap tie.
    expect(computeLineDelta(["a", "x", "b"], ["b", "y", "a"])).toEqual({
      lines: ["- a", "- x", "+ y", "+ a"],
      changed: true,
    });
  });

  it("represents single and multi-element moves accurately", () => {
    // Move first item to end (LCS ["b","c"]).
    expect(computeLineDelta(["a", "b", "c"], ["b", "c", "a"])).toEqual({
      lines: ["- a", "+ a"],
      changed: true,
    });

    // Move last item to front (LCS ["a","b"]).
    expect(computeLineDelta(["a", "b", "c"], ["c", "a", "b"])).toEqual({
      lines: ["+ c", "- c"],
      changed: true,
    });

    // Duplicate lines with reorder after common prefix.
    expect(
      computeLineDelta(["a", "b", "a", "c"], ["a", "c", "b", "a"]),
    ).toEqual({
      lines: ["+ c", "- c"],
      changed: true,
    });
  });

  it("runs LCS when post-trim m * n equals 250,000 and falls back strictly above 250,000", () => {
    expect(LINE_DELTA_LCS_CELL_LIMIT).toBe(250_000);

    // 1) Pre-trim > 250,000 (600 * 600 = 360,000) but post-trim = 2 * 2 = 4 -> runs LCS!
    const sharedPrefix = Array.from(
      { length: 300 },
      (_, idx) => `prefix-${String(idx)}`,
    );
    const sharedSuffix = Array.from(
      { length: 298 },
      (_, idx) => `suffix-${String(idx)}`,
    );
    const preTrimLarge = computeLineDelta(
      [...sharedPrefix, "alpha", "beta", ...sharedSuffix],
      [...sharedPrefix, "beta", "alpha", ...sharedSuffix],
    );
    expect(preTrimLarge).toEqual({
      lines: ["- alpha", "+ alpha"],
      changed: true,
    });

    // 2) Post-trim m * n === 250,000 (500 * 500): must run LCS, NOT fallback.
    // Differ at index 0 and 499 so prefix/suffix trimming leaves exactly 500 x 500,
    // while 498 interior lines match.
    const prev500 = Array.from({ length: 500 }, (_, idx) =>
      buildBoundedLine(idx, "prev-first", "prev-last", "row"),
    );
    const curr500 = Array.from({ length: 500 }, (_, idx) =>
      buildBoundedLine(idx, "curr-first", "curr-last", "row"),
    );
    const exactLimit = computeLineDelta(prev500, curr500);
    expect(exactLimit).toEqual({
      lines: ["- prev-first", "+ curr-first", "- prev-last", "+ curr-last"],
      changed: true,
    });

    // 3) Asymmetric post-trim m * n === 250,000 (1000 * 250): still runs LCS.
    const prev1000 = Array.from({ length: 1000 }, (_, idx) =>
      idx % 4 === 0 ? `keep-${String(idx / 4)}` : `drop-${String(idx)}`,
    );
    const curr250 = Array.from({ length: 250 }, (_, idx) => {
      if (idx === 0) {
        return "new-head";
      }
      if (idx === 249) {
        return "new-tail";
      }
      return `keep-${String(idx)}`;
    });
    const asymLimit = computeLineDelta(prev1000, curr250);
    // 248 interior `keep-*` lines match -> 752 deletes + 2 inserts = 754 lines (not 1250!).
    expect(asymLimit.changed).toBe(true);
    expect(asymLimit.lines).toHaveLength(754);

    // 4) Post-trim m * n === 250,500 (501 * 500 > 250,000): must fall back to all `-` then all `+`.
    const prev501 = [...prev500.slice(0, 499), "extra-mid", "prev-last"];
    const overLimit = computeLineDelta(prev501, curr500);
    expect(overLimit.changed).toBe(true);
    expect(overLimit.lines).toHaveLength(1001);
    expect(overLimit.lines.slice(0, 501)).toEqual(
      prev501.map((line) => `- ${line}`),
    );
    expect(overLimit.lines.slice(501)).toEqual(
      curr500.map((line) => `+ ${line}`),
    );
  });

  it("matches the direct string-compare LCS reference oracle across deterministic edge cases", () => {
    const alphabet = [
      "",
      '  - button "Save" [ref=@e1]',
      '  - text "中文 🚀"',
      '  - link "Docs" [ref=@e2]',
      '  - textbox "Search" [ref=@e3 value="a b"]',
    ];
    let seed = 1_369_938_707;
    const nextInt = (bound: number): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) % 4_294_967_296;
      return Math.abs(seed) % bound;
    };

    for (let trial = 0; trial < 80; trial += 1) {
      const m = nextInt(14);
      const n = nextInt(14);
      const prev = Array.from(
        { length: m },
        () => alphabet[nextInt(alphabet.length)] ?? "",
      );
      const curr = Array.from(
        { length: n },
        () => alphabet[nextInt(alphabet.length)] ?? "",
      );
      expect(computeLineDelta(prev, curr)).toEqual(
        referenceStringLineDelta(prev, curr),
      );
    }
  });

  it("emits compact op words over pre-interned u32 IDs and rejects cellLimit above u32 max", () => {
    const prevIds = new Uint32Array([1, 2, 1]);
    // "b" -> 2, "c" (absent from prev) -> 0, "a" -> 1
    const currIds = new Uint32Array([2, 0, 1]);
    const outOps = new Uint32Array(prevIds.length + currIds.length);
    const count = diffLineIds(
      prevIds,
      currIds,
      outOps,
      LINE_DELTA_LCS_CELL_LIMIT,
    );
    // Delete prev[0] ("a"), keep "b", insert curr[1] ("c"), keep "a".
    expect([...outOps.subarray(0, count)]).toEqual([0, 3]);
    expect(() => diffLineIds(prevIds, currIds, outOps, 2 ** 32)).toThrow(
      RangeError,
    );
  });

  it("matches naive O(m*n) u32 DP bit-for-bit across 200 seeded random ID sequences with duplicates and prefixes", () => {
    let seed = 1_369_938_711;
    const next = (bound: number): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed % bound;
    };

    for (let trial = 0; trial < 200; trial += 1) {
      const prefixLen = next(6);
      const mTail = next(16);
      const nTail = next(16);
      const prev = new Uint32Array(prefixLen + mTail);
      const curr = new Uint32Array(prefixLen + nTail);
      for (let k = 0; k < prefixLen; k += 1) {
        const id = next(4) + 1;
        prev[k] = id;
        curr[k] = id;
      }
      for (let k = 0; k < mTail; k += 1) {
        prev[prefixLen + k] = next(5) + 1;
      }
      for (let k = 0; k < nTail; k += 1) {
        // Include unmatched 0 IDs as well as shared IDs 1..5
        curr[prefixLen + k] = next(6);
      }
      const out = new Uint32Array(prev.length + curr.length);
      const count = diffLineIds(prev, curr, out, LINE_DELTA_LCS_CELL_LIMIT);
      expect([...out.subarray(0, count)]).toEqual(
        naiveDiffIds(prev, curr, LINE_DELTA_LCS_CELL_LIMIT),
      );
    }
  });

  it("establishes a headless timing and Wasm-ABI byte-size baseline for 500x500 LCS", () => {
    const prevIds = new Uint32Array(500);
    const currIds = new Uint32Array(500);
    for (let idx = 0; idx < 500; idx += 1) {
      prevIds[idx] = idx + 1;
      currIds[idx] = idx === 0 || idx === 499 || idx % 5 === 0 ? 0 : idx + 1;
    }

    const outOps = new Uint32Array(prevIds.length + currIds.length);
    const tLcsStart = performance.now();
    const opCount = diffLineIds(
      prevIds,
      currIds,
      outOps,
      LINE_DELTA_LCS_CELL_LIMIT,
    );
    const lcsElapsedMs = performance.now() - tLcsStart;

    // Flat u32 ABI footprint at the 500x500 ceiling: 4 KiB input + <= 4 KiB output.
    expect(prevIds.byteLength + currIds.byteLength).toBe(4000);
    expect(outOps.byteLength).toBe(4000);
    // 100 indices with idx % 5 === 0 plus idx === 499 -> 101 deletes + 101 inserts = 202 ops.
    expect(opCount).toBe(202);
    expect(lcsElapsedMs).toBeGreaterThanOrEqual(0);
  });
});
