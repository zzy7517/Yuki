/**
 * Wasm adapter for Blood usage counter diff/reset and batch aggregation rules.
 *
 * Numeric return codes, bitmasks, scratch views, and flat array layouts stay strictly inside
 * this boundary; callers receive named fields and structured results.
 */

const GROUP_WORDS = 23;
const ROW_WORDS = 10;
const CHUNK_ROWS = 4096;
const CHUNK_TARGET_PAIRS = 8192;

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

function statusTagOf(status) {
  if (status === "error") {
    return 1;
  }
  if (status === "aborted") {
    return 2;
  }
  return 0;
}

function sourceTagOf(source) {
  if (source === "legacy") {
    return 1;
  }
  if (source === "delta") {
    return 2;
  }
  if (source === "live") {
    return 3;
  }
  return 0;
}

function isPresent(value) {
  return value !== undefined && value !== null;
}

function encodeRowFlags(row, priced) {
  return (
    statusTagOf(row.status) |
    (sourceTagOf(row.source) << 2) |
    (isPresent(row.reasoning) ? 16 : 0) |
    (priced.priceKnown ? 32 : 0) |
    (row.cacheReported ? 64 : 0) |
    (isPresent(row.parent) && row.parent.length > 0 ? 128 : 0)
  );
}

function encodeRowsSlice(rows, evaluated, start, count, rowsView, flagsView) {
  for (let i = 0; i < count; i += 1) {
    const row = rows[start + i];
    const priced = evaluated[start + i];
    const base = i * ROW_WORDS;
    rowsView[base] = row.input;
    rowsView[base + 1] = row.output;
    rowsView[base + 2] = row.cacheRead;
    rowsView[base + 3] = row.cacheWrite;
    rowsView[base + 4] = row.cacheWrite1h ?? 0;
    rowsView[base + 5] = row.reasoning ?? 0;
    rowsView[base + 6] = row.total;
    rowsView[base + 7] = priced.cost;
    rowsView[base + 8] = priced.providerCost;
    rowsView[base + 9] = priced.cacheSavings;
    flagsView[i] = encodeRowFlags(row, priced);
  }
}

function assertBatchOk(code) {
  if (code !== 0) {
    throw new RangeError(`Unexpected yuki_usage_batch code: ${String(code)}`);
  }
}

function inspectTargets(targets, rowCount, groupCount) {
  let monotonic = true;
  let prevRow = 0;
  for (let i = 0; i < targets.length; i += 2) {
    const rowIndex = targets[i];
    const groupIndex = targets[i + 1];
    if (
      !Number.isInteger(rowIndex) ||
      rowIndex < 0 ||
      rowIndex >= rowCount ||
      !Number.isInteger(groupIndex) ||
      groupIndex < 0 ||
      groupIndex >= groupCount
    ) {
      throw new RangeError(
        `Invalid usage batch target (${String(rowIndex)}, ${String(groupIndex)})`,
      );
    }
    if (rowIndex < prevRow) {
      monotonic = false;
    }
    prevRow = rowIndex;
  }
  return monotonic;
}

function bucketTargetsByChunk(targets, rowCount, rowCap) {
  const buckets = Array.from(
    { length: Math.ceil(rowCount / rowCap) },
    () => [],
  );
  for (let i = 0; i < targets.length; i += 2) {
    const rowIndex = targets[i];
    buckets[Math.floor(rowIndex / rowCap)].push(rowIndex, targets[i + 1]);
  }
  return buckets;
}

export function createUsageAdapters({ shared, withBuffer, scratch }) {
  const diffOut = scratch(Float64Array, 7);

  function counterReset(before, after) {
    const code = shared.yuki_counter_reset(
      Number(isPresent(before)),
      before?.input ?? 0,
      before?.output ?? 0,
      Number(isPresent(after)),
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
      Number(isPresent(before)),
      before?.input ?? 0,
      before?.output ?? 0,
      before?.cacheRead ?? 0,
      before?.cacheWrite ?? 0,
      before?.reasoning ?? 0,
      Number(isPresent(after)),
      after?.input ?? 0,
      after?.output ?? 0,
      after?.cacheRead ?? 0,
      after?.cacheWrite ?? 0,
      after?.reasoning ?? 0,
      Number(isPresent(after?.reasoning)),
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
    const refreshed = diffOut();
    if (code === 1) {
      return {
        status: "delta",
        reset: false,
        aligned: false,
        usage: readUsageDelta(refreshed),
      };
    }
    if (code === 2) {
      return {
        status: "reset",
        reset: true,
        aligned: false,
        usage: readUsageDelta(refreshed),
      };
    }
    if (code === 3) {
      return {
        status: "aligned",
        reset: false,
        aligned: true,
        usage: readUsageDelta(refreshed),
      };
    }
    throw new RangeError(`Unexpected yuki_usage_between code: ${String(code)}`);
  }

  function aggregateUsageBatch(totals, rows, evaluated, targets) {
    if (totals.length % GROUP_WORDS !== 0) {
      throw new RangeError("totals length must be a multiple of 23");
    }
    if (rows.length !== evaluated.length) {
      throw new RangeError("rows and evaluated lengths must match");
    }
    if (targets !== undefined && targets.length % 2 !== 0) {
      throw new RangeError("targets must contain [rowIndex, groupIndex] pairs");
    }

    const groupCount = totals.length / GROUP_WORDS;
    if (targets === undefined && rows.length > 0 && groupCount === 0) {
      throw new RangeError(
        "totals must contain at least one group for non-empty rows",
      );
    }
    const monotonic =
      targets === undefined
        ? true
        : inspectTargets(targets, rows.length, groupCount);

    if (
      rows.length === 0 ||
      totals.length === 0 ||
      (targets !== undefined && targets.length === 0)
    ) {
      return;
    }

    const rowCap = Math.min(rows.length, CHUNK_ROWS);
    const targetWordsCap =
      (targets === undefined
        ? rowCap
        : Math.min(targets.length / 2, CHUNK_TARGET_PAIRS)) * 2;
    const totalsBytes = totals.byteLength;
    const rowsBytes = rowCap * ROW_WORDS * 8;
    const flagsBytes = rowCap * 4;

    withBuffer(
      totalsBytes + rowsBytes + flagsBytes + targetWordsCap * 4,
      (api, ptr) => {
        const rowsPtr = ptr + totalsBytes;
        const flagsPtr = rowsPtr + rowsBytes;
        const targetsPtr = flagsPtr + flagsBytes;
        const totalsView = new Float64Array(
          api.memory.buffer,
          ptr,
          totals.length,
        );
        const rowsView = new Float64Array(
          api.memory.buffer,
          rowsPtr,
          rowCap * ROW_WORDS,
        );
        const flagsView = new Uint32Array(api.memory.buffer, flagsPtr, rowCap);
        const targetsView = new Uint32Array(
          api.memory.buffer,
          targetsPtr,
          targetWordsCap,
        );
        const runChunk = (rowCount, targetWords) => {
          assertBatchOk(
            api.yuki_usage_batch(
              ptr,
              totals.length,
              rowsPtr,
              rowCount * ROW_WORDS,
              flagsPtr,
              rowCount,
              targetsPtr,
              targetWords,
            ),
          );
        };
        const streamTargets = (source, from, to, start, count) => {
          for (let pos = from; pos < to; pos += targetWordsCap) {
            const words = Math.min(targetWordsCap, to - pos);
            for (let i = 0; i < words; i += 2) {
              targetsView[i] = source[pos + i] - start;
              targetsView[i + 1] = source[pos + i + 1];
            }
            runChunk(count, words);
          }
        };

        totalsView.set(totals);

        if (targets === undefined) {
          for (let i = 0; i < rowCap; i += 1) {
            targetsView[i * 2] = i;
            targetsView[i * 2 + 1] = 0;
          }
          for (let start = 0; start < rows.length; start += rowCap) {
            const count = Math.min(rowCap, rows.length - start);
            encodeRowsSlice(rows, evaluated, start, count, rowsView, flagsView);
            runChunk(count, count * 2);
          }
        } else if (rows.length <= rowCap || monotonic) {
          let tPos = 0;
          for (let start = 0; start < rows.length; start += rowCap) {
            const end = Math.min(rows.length, start + rowCap);
            const from = tPos;
            if (rows.length <= rowCap) {
              tPos = targets.length;
            } else {
              while (tPos < targets.length && targets[tPos] < end) {
                tPos += 2;
              }
            }
            if (tPos === from) {
              continue;
            }
            const count = end - start;
            encodeRowsSlice(rows, evaluated, start, count, rowsView, flagsView);
            streamTargets(targets, from, tPos, start, count);
          }
        } else {
          const buckets = bucketTargetsByChunk(targets, rows.length, rowCap);
          for (let chunk = 0; chunk < buckets.length; chunk += 1) {
            const bucket = buckets[chunk];
            if (bucket.length === 0) {
              continue;
            }
            const start = chunk * rowCap;
            const count = Math.min(rowCap, rows.length - start);
            encodeRowsSlice(rows, evaluated, start, count, rowsView, flagsView);
            streamTargets(bucket, 0, bucket.length, start, count);
          }
        }

        totals.set(totalsView);
      },
    );
  }

  return { counterReset, counterDiff, aggregateUsageBatch };
}
