/**
 * Wasm adapter for Blood usage counter diff/reset and batch aggregation rules.
 *
 * Numeric return codes, bitmasks, scratch views, and flat array layouts stay strictly inside
 * this boundary; callers receive named fields and structured results.
 */

function readUsageDelta(out) {
  return {
    input: out[0],
    output: out[1],
    cacheRead: out[2],
    cacheWrite: out[3],
    ...(out[6] === 1 ? { reasoning: out[4] } : {}),
    totalTokens: out[5],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function createUsageAdapters({ shared, scratch }) {
  const diffOut = scratch(Float64Array, 7);

  function counterReset(before, after) {
    const code = shared.yuki_counter_reset(
      Number(before !== undefined),
      before?.input ?? 0,
      before?.output ?? 0,
      Number(after !== undefined),
      after?.input ?? 0,
      after?.output ?? 0,
    );
    if (code !== 0 && code !== 1) {
      throw new RangeError(
        `Unexpected yuki_counter_reset code: ${String(code)}`,
      );
    }
    return code === 1;
  }

  function counterDiff(before, after, unknownBefore = false) {
    const out = diffOut();
    const code = shared.yuki_usage_between(
      out.byteOffset,
      out.length,
      Number(before !== undefined),
      before?.input ?? 0,
      before?.output ?? 0,
      before?.cacheRead ?? 0,
      before?.cacheWrite ?? 0,
      before?.reasoning ?? 0,
      Number(after !== undefined),
      after?.input ?? 0,
      after?.output ?? 0,
      after?.cacheRead ?? 0,
      after?.cacheWrite ?? 0,
      after?.reasoning ?? 0,
      Number(after?.reasoning !== undefined),
      Number(unknownBefore),
    );
    if (code === 0) {
      return {
        status: "unreported",
        reset: false,
        aligned: false,
        usage: undefined,
      };
    }
    if (code === 1) {
      return {
        status: "delta",
        reset: false,
        aligned: false,
        usage: readUsageDelta(out),
      };
    }
    if (code === 2) {
      return {
        status: "reset",
        reset: true,
        aligned: false,
        usage: readUsageDelta(out),
      };
    }
    if (code === 3) {
      return {
        status: "aligned",
        reset: false,
        aligned: true,
        usage: readUsageDelta(out),
      };
    }
    throw new RangeError(`Unexpected yuki_usage_between code: ${String(code)}`);
  }

  return { counterReset, counterDiff };
}
