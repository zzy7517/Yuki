// Domain Wasm adapters for MCP dual-mode framing (`native/core/mcp.blood`) and
// Browser ARIA integer-ID LCS line diff (`native/core/aria.blood`).

const MCP_BATCH_EVENTS = 128;
const MCP_OUT_WORDS = MCP_BATCH_EVENTS * 4;
const MCP_STATE_U32_LEN = 8;
const MCP_STATE_F64_LEN = 6;
const MCP_HEADER_BYTES = MCP_STATE_U32_LEN * 4 + MCP_STATE_F64_LEN * 8;
const MCP_PREFIX_BYTES = MCP_HEADER_BYTES + MCP_OUT_WORDS * 4;
const U32_STRIDE = 4_294_967_296;
const U32_MAX = 4_294_967_295;
const U32_SENTINEL = U32_MAX;
const DIFF_SCRATCH_WORDS = 16_384;

function dispatchMcpEvents(events, n, stateU32, stateF64, onEvent) {
  for (let i = 0; i < n; i += 4) {
    const kind = events[i];
    if (kind === 1) {
      onEvent({
        kind: "payload-slice",
        start: events[i + 1],
        end: events[i + 2],
      });
    } else if (kind === 2) {
      const byteLength = events[i + 1] + events[i + 2] * U32_STRIDE;
      const cursorAfter = events[i + 3];
      try {
        onEvent({ kind: "frame-complete", byteLength });
      } catch (error) {
        stateU32.fill(0);
        stateF64.fill(0);
        stateU32[0] = cursorAfter;
        throw error;
      }
    } else if (kind === 3) {
      onEvent({ kind: "malformed-header" });
    } else {
      throw new Error(`Unexpected MCP frame event code: ${String(kind)}`);
    }
  }
}

export function createMcpAria({
  shared,
  withBuffer,
  withChunk,
  liveView,
  scratch,
}) {
  const diffScratch = scratch(Uint32Array, DIFF_SCRATCH_WORDS);

  function scanMcpFrame(chunk, stateU32, stateF64, onEvent) {
    if (
      stateU32.length < MCP_STATE_U32_LEN ||
      stateF64.length < MCP_STATE_F64_LEN
    ) {
      throw new RangeError("Invalid MCP frame state size");
    }
    if (stateU32[1] === 3) {
      const remaining = stateF64[5];
      if (!Number.isSafeInteger(remaining) || remaining < 0) {
        throw new RangeError(
          `Invalid MCP frame remaining body length: ${String(remaining)}`,
        );
      }
    }
    if (chunk.length === 0) {
      return;
    }

    // Fast path: already inside a Content-Length body and the entire chunk
    // belongs to it, so interior body chunks skip copying into Wasm memory.
    if (stateU32[1] === 3 && stateF64[5] >= chunk.length) {
      const remaining = stateF64[5] - chunk.length;
      stateF64[5] = remaining;
      stateU32[0] = chunk.length;
      onEvent({ kind: "payload-slice", start: 0, end: chunk.length });
      if (remaining === 0) {
        const byteLength = stateF64[4];
        stateF64[4] = 0;
        stateU32[1] = 0;
        try {
          onEvent({ kind: "frame-complete", byteLength });
        } catch (error) {
          stateU32.fill(0);
          stateF64.fill(0);
          stateU32[0] = chunk.length;
          throw error;
        }
      }
      return;
    }

    withChunk(MCP_PREFIX_BYTES, chunk, (api, ptr, start) => {
      const sfOffset = ptr + MCP_STATE_U32_LEN * 4;
      const outOffset = ptr + MCP_HEADER_BYTES;
      const suView = liveView(
        () => new Uint32Array(api.memory.buffer, ptr, MCP_STATE_U32_LEN),
      );
      const sfView = liveView(
        () => new Float64Array(api.memory.buffer, sfOffset, MCP_STATE_F64_LEN),
      );
      const outView = liveView(
        () => new Uint32Array(api.memory.buffer, outOffset, MCP_OUT_WORDS),
      );

      suView().set(stateU32.subarray(0, MCP_STATE_U32_LEN));
      sfView().set(stateF64.subarray(0, MCP_STATE_F64_LEN));

      for (let first = 1; ; first = 0) {
        const n =
          api.yuki_mcp_frame(
            start,
            chunk.length,
            ptr,
            MCP_STATE_U32_LEN,
            sfOffset,
            MCP_STATE_F64_LEN,
            first,
            outOffset,
            MCP_OUT_WORDS,
          ) >>> 0;
        if (n > MCP_OUT_WORDS || n % 4 !== 0) {
          throw new RangeError(`Invalid MCP frame batch size: ${String(n)}`);
        }

        const su = suView();
        const sf = sfView();
        stateU32.set(su);
        stateF64.set(sf);
        const hasMore = stateU32[0] < chunk.length;
        if (n === 0 && hasMore) {
          throw new Error("MCP frame scanner stalled before end of chunk");
        }

        // Snapshot events before invoking callbacks so nested Wasm memory growth
        // cannot detach the view being iterated.
        if (n > 0) {
          const events = new Uint32Array(n);
          events.set(outView().subarray(0, n));
          dispatchMcpEvents(events, n, stateU32, stateF64, onEvent);
        }

        if (!hasMore) {
          return;
        }
      }
    });
  }

  function diffLineIds(prevIds, currIds, outOps, cellLimit = 250_000) {
    const m = prevIds.length;
    const n = currIds.length;
    const maxOps = m + n;
    if (outOps.length < maxOps) {
      throw new RangeError("Line diff output buffer is too small");
    }
    if (!Number.isInteger(cellLimit) || cellLimit < 0 || cellLimit > U32_MAX) {
      throw new RangeError(
        `Invalid line diff cell limit: ${String(cellLimit)}`,
      );
    }
    if (maxOps === 0) {
      return 0;
    }

    const dpElements =
      m > 0 && n > 0 && m * n <= cellLimit ? (m + 1) * (n + 1) : 0;
    const headerWords = m + n + maxOps;
    const totalWords = headerWords + Math.ceil(dpElements / 2);

    const runIn = (api, baseView, basePtr) => {
      const prevPtr = basePtr;
      const currOffset = m;
      const currPtr = basePtr + currOffset * 4;
      const outOffset = currOffset + n;
      const outPtr = basePtr + outOffset * 4;
      const dpPtr = basePtr + headerWords * 4;

      baseView.set(prevIds, 0);
      baseView.set(currIds, currOffset);

      const count =
        api.yuki_line_diff(
          prevPtr,
          m,
          currPtr,
          n,
          outPtr,
          maxOps,
          dpPtr,
          dpElements,
          cellLimit,
        ) >>> 0;
      if (count === U32_SENTINEL || count > maxOps) {
        throw new RangeError(`Unexpected line diff result: ${String(count)}`);
      }
      if (count > 0) {
        const resultView = new Uint32Array(api.memory.buffer, outPtr, count);
        outOps.set(resultView);
      }
      return count;
    };

    if (totalWords <= DIFF_SCRATCH_WORDS) {
      const view = diffScratch();
      return runIn(shared, view, view.byteOffset);
    }

    return withBuffer(totalWords * 4, (api, ptr) => {
      const view = new Uint32Array(api.memory.buffer, ptr, totalWords);
      return runIn(api, view, ptr);
    });
  }

  return { scanMcpFrame, diffLineIds };
}
