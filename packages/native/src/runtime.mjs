import { createArtifactLayout } from "./artifact-layout.mjs";
import { core } from "./core.gen.mjs";
import { createMachineLibrary } from "./machine-library.mjs";
import { createMcpAria } from "./mcp-aria.mjs";
import { createMemoryPrecheck } from "./memory.mjs";
import { createSsh } from "./ssh.mjs";
import { createTaskRules } from "./tasks.mjs";
import { createUsageAdapters } from "./usage-counters.mjs";
import { factory } from "./wasm.mjs";
import { createWorkspace } from "./workspace.mjs";

const instantiate = factory(core);

function allocate(api, length) {
  const ptr = api.blood_alloc(length, 16) >>> 0;
  if (!ptr) {
    throw new RangeError("Blood allocation failed");
  }
  return ptr;
}

// Blood 0.0.27+ permanently retires a freestanding wasm32 instance after any
// trap; lazily discard and recreate the singleton instance and its scratch
// buffers on any escaping WebAssembly.RuntimeError so a trap never bricks exports.
export function createSharedRuntime(createInstance) {
  let current = createInstance();
  let epoch = 0;

  function get() {
    current ??= createInstance();
    return current;
  }

  function retire() {
    current = null;
    epoch += 1;
  }

  const sharedApi = {};
  for (const key of Object.keys(current)) {
    if (typeof current[key] === "function") {
      sharedApi[key] = (...args) => {
        const api = get();
        try {
          return api[key](...args);
        } catch (error) {
          if (error instanceof WebAssembly.RuntimeError) {
            retire();
          }
          throw error;
        }
      };
    } else {
      Object.defineProperty(sharedApi, key, {
        enumerable: true,
        get() {
          return get()[key];
        },
      });
    }
  }

  function scratch(Type, length) {
    let boundEpoch = -1;
    let ptr = 0;
    let view = null;
    return () => {
      const api = get();
      if (boundEpoch !== epoch || view === null) {
        ptr = allocate(sharedApi, length * Type.BYTES_PER_ELEMENT);
        boundEpoch = epoch;
        view = new Type(sharedApi.memory.buffer, ptr, length);
      } else if (view.buffer !== api.memory.buffer || !view.byteLength) {
        view = new Type(api.memory.buffer, ptr, length);
      }
      return view;
    };
  }

  return { shared: sharedApi, scratch, retire };
}

const { shared, scratch } = createSharedRuntime(instantiate);

// Blood 0.0.27+ permanently retires a freestanding wasm32 instance after any
// trap; re-entering blood_free would re-trap and mask the original error.
// Keep pooled withBuffer calls on a replaceable instance so a trap never
// bricks subsequent calls or collides with fixed scratch allocations on shared.
export function createBufferPool(createInstance) {
  let pooled = null;

  function retire(entry) {
    entry.retired = true;
    if (pooled === entry) {
      pooled = null;
    }
  }

  // Each call owns its allocation, even when a callback re-enters the runtime.
  // Large inputs get a disposable instance so they don't pin peak memory.
  function withBuffer(length, use) {
    if (length > 2 ** 31 - 1) {
      throw new RangeError("Blood buffer too large");
    }
    let entry = null;
    if (length > 1024 * 1024) {
      entry = { api: createInstance(), retired: false };
    } else {
      pooled ??= { api: createInstance(), retired: false };
      entry = pooled;
    }
    let ptr = 0;
    try {
      ptr = allocate(entry.api, length);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        retire(entry);
      }
      throw error;
    }
    try {
      return use(entry.api, ptr);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        retire(entry);
      }
      throw error;
    } finally {
      if (!entry.retired) {
        entry.api.blood_free(ptr, length);
      }
    }
  }

  return { withBuffer };
}

const { withBuffer } = createBufferPool(instantiate);

// Scanners keep their state and output before the UTF-16 input. Write
// the optional second string in place to avoid concatenating search inputs.
function withText(prefix, text, suffix, use) {
  const size = 2 * (text.length + suffix.length);
  return withBuffer(Math.max(1, prefix + size), (api, ptr) => {
    const data = Buffer.from(api.memory.buffer, ptr + prefix, size);
    data.write(text, "utf16le");
    if (suffix) {
      data.write(suffix, text.length * 2, "utf16le");
    }
    return use(api, ptr, data);
  });
}

function withChunk(prefix, chunk, use) {
  return withBuffer(prefix + chunk.length, (api, ptr) => {
    new Uint8Array(api.memory.buffer, ptr + prefix, chunk.length).set(chunk);
    return use(api, ptr, ptr + prefix);
  });
}

// Wasm growth preserves addresses but detaches existing JS views. Refresh
// after callbacks and between uses of the fixed, synchronous scratch space.
function liveView(create) {
  let view = create();
  return () => {
    if (!view.byteLength) {
      view = create();
    }
    return view;
  };
}

const batchSize = 128;

function replyOffset(action) {
  if (action === "skip") {
    return 2;
  }
  return action === "accept" ? 3 : 4;
}

export function searchLines(lines, query, symbols, visit) {
  const text = lines.join("\n");
  const words = 3 + batchSize * 5;
  withText(words * 4, query, text, (api, ptr, data) => {
    const needle = data.byteOffset;
    const start = needle + 2 * query.length;
    const args = [start, text.length, needle, query.length, Number(symbols)];
    const current = liveView(
      () => new Uint32Array(api.memory.buffer, ptr, words),
    );
    current().fill(0, 0, 3);
    let next = 1;
    while (next && api.yuki_search(...args, next, ptr, words)) {
      let batch = current();
      next = 3;
      while (next >= 3) {
        const action = visit(batch[next], batch[next + 1]);
        batch = current();
        // Blood supplies the destination for each callback result.
        next = batch[next + replyOffset(action)];
      }
    }
  });
}

const usageValues = scratch(Float64Array, 3);

export function usageTier(tiers, input, read, write) {
  tiers ??= [];
  return withBuffer(Math.max(1, tiers.length) * 8, (api, ptr) => {
    const thresholds = new Float64Array(api.memory.buffer, ptr, tiers.length);
    for (const [i, t] of tiers.entries()) {
      thresholds[i] = t.above;
    }
    return api.yuki_tier(ptr, tiers.length, input, read, write) - 1;
  });
}

export function quoteUsage(tokens, rates, reported) {
  const out = usageValues();
  shared.yuki_price(
    out.byteOffset,
    3,
    tokens.input,
    tokens.output,
    tokens.cacheRead,
    tokens.cacheWrite,
    tokens.cacheWrite1h ?? 0,
    rates?.input ?? 0,
    rates?.output ?? 0,
    rates?.cacheRead ?? 0,
    rates?.cacheWrite ?? 0,
    rates?.cacheWrite1h ?? 0,
    typeof reported === "number" ? reported : -1,
    Number(rates !== undefined),
  );
  const after = usageValues();
  return { cost: after[0], cacheSavings: after[1], priceKnown: after[2] === 1 };
}

export const { counterReset, counterDiff, aggregateUsageBatch } =
  createUsageAdapters({
    shared,
    withBuffer,
    scratch,
  });

export function sessionCounters(data, daemon, count) {
  const outLength = count * 4;
  return withBuffer(data.byteLength + outLength * 8, (api, ptr) => {
    const output = ptr + data.byteLength;
    new BigUint64Array(api.memory.buffer, ptr, data.length).set(data);
    api.yuki_sessions(ptr, data.length, daemon, output, outLength);
    return new BigUint64Array(api.memory.buffer, output, outLength).slice();
  });
}

export function cpuCores(busy, total, logical) {
  const cores = shared.yuki_cpu(busy, total, logical);
  return cores < 0 ? null : cores;
}

const transitionState = scratch(Uint32Array, 5);
function transition(state, fn, ...args) {
  const view = transitionState();
  if (state.byteLength > view.byteLength) {
    throw new RangeError("Invalid state size");
  }
  view.set(state);
  const code = fn(view.byteOffset, state.length, ...args);
  const after = transitionState();
  for (let i = 0; i < state.length; i++) {
    state[i] = after[i];
  }
  return code;
}
export function pressure(used, psi) {
  return shared.yuki_pressure(used, psi);
}
export function walkStep(state, kind, depth) {
  return transition(state, shared.yuki_walk, kind, depth);
}
export function ptyStep(state, event, a = 0, b = 0) {
  return transition(state, shared.yuki_pty, event, a, b);
}
export function cell(value, low, high) {
  return typeof value === "number" ? shared.yuki_cell(value, low, high) : 0;
}

export function mcpToolPrefix(bridgeId, shimEpoch, method, id) {
  let kind = 0;
  if (typeof id === "number") {
    kind = 1;
  } else if (typeof id === "string") {
    kind = 2;
  }
  const epoch = String(shimEpoch);
  const fields = bridgeId + epoch + (kind ? String(id) : "");
  const size = (fields.length + 5) * 2;
  return withText(size, method, fields, (api, ptr, data) => {
    const length = api.yuki_mcp_tool_prefix(
      data.byteOffset,
      method.length,
      kind,
      data.byteOffset + method.length * 2,
      fields.length,
      bridgeId.length,
      epoch.length,
      ptr,
      size / 2,
    );
    return length
      ? Buffer.from(api.memory.buffer, ptr, length * 2).toString("utf16le")
      : null;
  });
}

export function mcpToolReplay(cached, reply) {
  const source = shared.yuki_mcp_tool_replay(
    cached !== undefined,
    reply instanceof Promise,
    Array.isArray(reply) ? reply.length : 0,
  );
  if (source === 1) {
    return [cached];
  }
  return source === 2 ? reply : undefined;
}

export function mcpToolCacheLine(ok, lines) {
  return shared.yuki_mcp_tool_cacheable(ok, lines.length)
    ? lines[0]
    : undefined;
}

export const { scanMcpFrame, diffLineIds } = createMcpAria({
  shared,
  withBuffer,
  withChunk,
  liveView,
  scratch,
});

export function readLines(chunk, state, limit, consume) {
  const words = batchSize * 6;
  withChunk(16 + words * 4, chunk, (api, ptr, start) => {
    new Uint32Array(api.memory.buffer, ptr, 4).set(state);
    const args = [start, chunk.length, ptr, 4, limit];
    const output = ptr + 16;
    const current = liveView(
      () => new Uint32Array(api.memory.buffer, output, words),
    );
    for (let first = 1; ; first = 0) {
      const n = api.yuki_lines(...args, first, output, words);
      for (let i = 0; i < n; i += 6) {
        const batch = current();
        for (let j = 0; j < 4; j++) {
          state[j] = batch[i + j];
        }
        const at = batch[i + 4];
        const bytes = chunk.subarray(at, at + state[3]);
        consume(bytes, batch[i + 5] - 1, state[2]);
      }
      if (n < words) {
        return;
      }
    }
  });
}

export function pathOrder(names, fold = false) {
  const keys = fold
    ? [...names, ...names.map((name) => name.toLowerCase())]
    : names;
  const count = names.length;
  const prefix = 4 * (keys.length + 1 + count);
  return withText(prefix, keys.join(""), "", (api, ptr, data) => {
    const result = ptr + 4 * (keys.length + 1);
    const offsets = new Uint32Array(api.memory.buffer, ptr, keys.length + 1);
    let at = 0;
    for (const [i, key] of keys.entries()) {
      offsets[i] = at;
      at += key.length;
    }
    offsets[keys.length] = at;
    api.yuki_order(data.byteOffset, at, ptr, offsets.length, result, count);
    return new Uint32Array(api.memory.buffer, result, count).slice();
  });
}

export function eventPayloads(raw) {
  const words = 1 + batchSize * 2;
  return withText(words * 4, raw.toWellFormed(), "", (api, ptr, data) => {
    const inputOffset = data.byteOffset;
    const inputBytes = data.byteLength;
    const currentSpans = liveView(
      () => new Uint32Array(api.memory.buffer, ptr, words),
    );
    currentSpans()[0] = 0;
    const payloads = [];
    for (;;) {
      const n = api.yuki_events(inputOffset, raw.length, ptr, words);
      const spans = currentSpans();
      const input =
        inputBytes && !data.byteLength
          ? Buffer.from(api.memory.buffer, inputOffset, inputBytes)
          : data;
      for (let i = 1; i <= n; i += 2) {
        payloads.push(
          input.toString("utf16le", spans[i] * 2, spans[i + 1] * 2),
        );
      }
      if (n < words - 1) {
        return payloads;
      }
    }
  });
}

// Git and diff share a 16-word cursor followed by 128 fixed-width rows.
// Only the decoded path spans are written back into the input.
function scanText(text, path, width, use) {
  const size = width * batchSize;
  return withText(64 + size * 8, text, path, (api, ptr, input) => {
    const inputOffset = input.byteOffset;
    const inputBytes = input.byteLength;
    const currentState = liveView(
      () => new Uint32Array(api.memory.buffer, ptr, 16),
    );
    const currentRows = liveView(
      () => new Float64Array(api.memory.buffer, ptr + 64, size),
    );
    const currentInput = () =>
      inputBytes && !input.byteLength
        ? Buffer.from(api.memory.buffer, inputOffset, inputBytes)
        : input;
    currentState().fill(0);
    const each = (read, extra, visit) => {
      const args = [
        inputOffset,
        text.length,
        ptr,
        16,
        ptr + 64,
        size,
        ...extra,
      ];
      for (;;) {
        const n = read(...args);
        const rows = currentRows();
        for (let i = 0; i < n; i += width) {
          visit(rows, i);
        }
        if (n < size) {
          return;
        }
      }
    };
    return use(api, currentState, each, currentInput, inputOffset);
  });
}

const kinds = [
  "modified",
  "added",
  "deleted",
  "renamed",
  "untracked",
  "conflicted",
];
function gitCounts(rows, i) {
  return {
    plus: rows[i] === -2 ? Number.NaN : rows[i],
    minus: rows[i + 1] === -2 ? Number.NaN : rows[i + 1],
  };
}

// The four public return shapes share one batch layout. Map keys and
// object properties reference the original string, including embedded LF.
function gitRecords(text, mode) {
  return scanText(text, "", 9, (api, currentState, each) => {
    const entries = [];
    const byPath = new Map();
    each(api.yuki_git, [mode], (rows, i) => {
      const path = text.slice(rows[i + 2], rows[i + 3]);
      if (mode === 1) {
        byPath.set(path, gitCounts(rows, i));
        return;
      }
      const from = rows[i + 4] ? text.slice(rows[i + 4], rows[i + 5]) : null;
      const change = kinds[rows[i + 6]];
      if (mode === 2) {
        byPath.set(path, { change, from });
        return;
      }
      const entry = { path, from, change, staged: Boolean(rows[i + 7]) };
      if (mode === 3) {
        Object.assign(entry, gitCounts(rows, i));
      } else if (rows[i + 8]) {
        entry.unstaged = true;
      }
      entries.push(entry);
    });
    const r = currentState();
    if (mode === 0) {
      return { branch: r[10] ? text.slice(r[10], r[11]) : null, entries };
    }
    return mode === 3 ? entries : byPath;
  });
}

export function gitStatus(text) {
  return gitRecords(text, 0);
}

export function gitNumstat(text) {
  return gitRecords(text, 1);
}

export function gitRaw(text, stats) {
  return gitRecords(text, stats ? 3 : 2);
}

export function gitTotals(changes) {
  const size = 2 + changes.length * 2;
  return withBuffer(size * 8, (api, ptr) => {
    const pairs = new Float64Array(api.memory.buffer, ptr, size);
    pairs[0] = 0;
    pairs[1] = 0;
    let at = 2;
    for (const file of changes) {
      pairs[at++] = file.plus;
      pairs[at++] = file.minus;
    }
    api.yuki_totals(ptr, size);
    const out = pairs.byteLength
      ? pairs
      : new Float64Array(api.memory.buffer, ptr, 2);
    return { plus: out[0], minus: out[1] };
  });
}

export function gitFileLines(chunk, state, size, cap, limit) {
  return withChunk(20, chunk, (api, ptr, start) => {
    const view = new Uint32Array(api.memory.buffer, ptr, 3);
    view.set(state);
    const end = ptr + view.byteLength;
    const action = api.yuki_file_lines(
      start,
      chunk.length,
      ptr,
      view.length,
      size,
      cap,
      limit,
      end,
      2,
    );
    state.set(
      view.byteLength ? view : new Uint32Array(api.memory.buffer, ptr, 3),
    );
    if (!action) {
      return;
    }
    const counts = new Int32Array(api.memory.buffer, end, 2);
    return {
      plus: counts[0],
      minus: counts[1],
      ...(action === 2 ? { truncated: true } : {}),
    };
  });
}

export function gitWorking(entries, tracked, probes, limit, measured) {
  const capacity = 256;
  const size = capacity * (measured ? 10 : 2);
  return withBuffer(16 + size * 8, (api, ptr) => {
    const currentState = liveView(
      () => new Uint32Array(api.memory.buffer, ptr, 4),
    );
    const currentRows = liveView(
      () => new Float64Array(api.memory.buffer, ptr + 16, size),
    );
    currentState().fill(0);
    const args = [entries.length, probes, limit, measured ? 1 : 0, capacity];
    const result = [];
    let words = 0;
    for (;;) {
      const n = api.yuki_working(ptr, 4, ptr + 16, words, ...args);
      const state = currentState();
      const rows = currentRows();
      for (let i = 0; result.length < state[1]; i += measured ? 3 : 1) {
        const entry = entries[rows[i]];
        result.push(
          measured
            ? { ...entry, plus: rows[i + 1], minus: rows[i + 2] }
            : entry.path,
        );
      }
      if (!n) {
        break;
      }
      words = 0;
      for (let i = state[0]; i < state[0] + n; i++) {
        const { path, from, change } = entries[i];
        rows[words++] = kinds.indexOf(change);
        if (!measured) {
          rows[words++] = Number(tracked.has(path));
          continue;
        }
        const counts = tracked.get(path);
        const sample = measured.get(path);
        rows[words++] = Number(counts !== undefined);
        rows[words++] = counts?.plus ?? 0;
        rows[words++] = counts?.minus ?? 0;
        rows[words++] = Number(from !== null);
        rows[words++] = from === null ? 0 : (tracked.get(from)?.minus ?? 0);
        rows[words++] = Number(sample !== undefined);
        rows[words++] = Number(sample?.truncated ?? false);
        rows[words++] = sample?.plus ?? 0;
        rows[words++] = sample?.minus ?? 0;
      }
    }
    const state = currentState();
    const complete = Boolean(state[2]);
    const truncated = Boolean(state[3]);
    return measured ? { changes: result, complete, truncated } : result;
  });
}

export function diffSections(text) {
  return withText(20, text, "", (api, ptr, input) => {
    const inputOffset = input.byteOffset;
    const inputBytes = input.byteLength;
    const currentState = liveView(
      () => new Uint32Array(api.memory.buffer, ptr, 5),
    );
    currentState().fill(0);
    const sections = new Map();
    while (api.yuki_section(inputOffset, text.length, ptr, 5)) {
      const r = currentState();
      const liveInput =
        inputBytes && !input.byteLength
          ? Buffer.from(api.memory.buffer, inputOffset, inputBytes)
          : input;
      sections.set(
        liveInput.toString("utf16le", r[3] * 2, r[4] * 2),
        text.slice(r[1], r[2]),
      );
    }
    return sections;
  });
}

const lineKinds = ["", "", "context", "add", "del"];
// Measure the wire shape once. Blood supplies the escaped text size
// without ever allocating a JSON string for the full patch.
const lineOverhead = lineKinds
  .slice(2)
  .map((kind) => encodedBytes({ kind, text: "" }));
export function unifiedDiff(path, text, patch, chars, lines) {
  const items = [];
  const result = scanText(
    text,
    path,
    8,
    (api, currentState, each, currentInput, inputOffset) => {
      const init = currentState();
      init[1] = Number(patch);
      init.set([chars, lines, ...lineOverhead], 11);
      const hunks = [];
      const pathSpan = [inputOffset + text.length * 2, path.length];
      each(api.yuki_diff, pathSpan, (v, i) => {
        const kind = v[i];
        const part = text.slice(v[i + 1], v[i + 2]);
        if (kind === 1) {
          const hunk = {
            oldStart: v[i + 4],
            oldLines: v[i + 5],
            newStart: v[i + 6],
            newLines: v[i + 7],
            heading: part,
            lines: [],
          };
          hunks.push(hunk);
          items.push(kind, encodedBytes(hunk));
        } else {
          hunks.at(-1).lines.push({ kind: lineKinds[kind], text: part });
          items.push(kind, v[i + 3]);
        }
      });
      const r = currentState();
      if (!r[1]) {
        return;
      }
      const counts = new Int32Array(api.memory.buffer, r.byteOffset + 7 * 4, 2);
      return {
        path,
        from: r[9]
          ? currentInput().toString("utf16le", r[9] * 2, r[10] * 2)
          : null,
        change: kinds[r[4]],
        binary: Boolean(r[3]),
        truncated: Boolean(r[6]),
        hunks,
        plus: counts[0],
        minus: counts[1],
      };
    },
  );
  return result && fitDiff(result, items);
}

function encodedBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

export function diffRemaining(left, item, key) {
  return shared.yuki_charge(
    left,
    key === undefined ? 0 : encodedBytes(key),
    encodedBytes(item),
  );
}

// Untracked files already have line objects, without a raw patch.
export function limitDiff(diff) {
  const items = [];
  for (const hunk of diff.hunks) {
    items.push(1, encodedBytes({ ...hunk, lines: [] }));
    for (const line of hunk.lines) {
      items.push(lineKinds.indexOf(line.kind), encodedBytes(line));
    }
  }
  return fitDiff(diff, items);
}

function fitDiff(diff, items) {
  return withBuffer(8 + items.length * 4, (api, ptr) => {
    const pairs = new Uint32Array(api.memory.buffer, ptr + 8, items.length);
    pairs.set(items);
    const base = { ...diff, hunks: [] };
    if (api.yuki_fits(ptr + 8, items.length, encodedBytes(base))) {
      return diff;
    }
    const clipped = { ...base, truncated: true, plus: 0, minus: 0 };
    const bytes = encodedBytes(clipped);
    const n = api.yuki_clip(ptr + 8, items.length, bytes, ptr, 2);
    const clippedPairs = pairs.byteLength
      ? pairs
      : new Uint32Array(api.memory.buffer, ptr + 8, items.length);
    for (let i = 0; i < n; i += 2) {
      const hunk = diff.hunks[clippedPairs[i]];
      clipped.hunks.push({
        ...hunk,
        lines: hunk.lines.slice(0, clippedPairs[i + 1]),
      });
    }
    [clipped.plus, clipped.minus] = new Uint32Array(api.memory.buffer, ptr, 2);
    return clipped;
  });
}

export const {
  memoryEstimateTokens,
  memoryHasRecallCue,
  memoryFilterMandatoryIdentifiers,
  memoryFindIdentifier,
  memoryExtractTerms,
  memoryBuildSnippet,
  memoryFormatClues,
  memoryCountIndependentHits,
  memoryRankCandidates,
} = createMemoryPrecheck({ shared, allocate, withBuffer, liveView });

function mediaFormat(mime) {
  return withText(0, mime, "", (api, ptr) => api.yuki_format(ptr, mime.length));
}

export function validMediaHeader(bytes, contentType) {
  const format = mediaFormat(contentType);
  return withBuffer(12, (api, ptr) => {
    const n = bytes.copy(Buffer.from(api.memory.buffer, ptr, 12));
    return api.yuki_media(ptr, n, format) === 1;
  });
}

export const {
  splitSshArguments,
  parseSshConfigDirective,
  parseSshIncludeDirective,
  parseSshConfigBlocks,
  parseSshGOutputRaw,
  sshIsRetryableFailureKind,
  sshNextLadderDelayMs,
  sshAttemptFailure,
  sshConnectionDrop,
  sshClockRemainingMs,
  sshReadyPoll,
  sshStatusFlags,
} = createSsh({
  shared,
  allocate,
  withText,
  liveView,
  scratch,
});

export function rasterFrame(bytes, mime, crc32) {
  const format = mediaFormat(mime);
  const words = 14;
  return withBuffer(words * 4 + 4096, (api, ptr) => {
    const header = ptr + words * 4;
    const current = liveView(
      () => new Uint32Array(api.memory.buffer, ptr, words),
    );
    let meta = current().fill(0);
    meta[13] = 45;
    let data = null;
    let crc = 0;
    const size = bytes.length;
    for (;;) {
      const window = Buffer.from(api.memory.buffer, header, meta[13]);
      const n = bytes.copy(window, 0, meta[5]);
      const action = api.yuki_image(header, n, ptr, words, format, size, crc);
      if (!action) {
        return;
      }
      meta = current();
      if (action === 1) {
        const [width, height, used, min, max] = meta;
        return data
          ? {
              width,
              height,
              scanlines: { data: data.subarray(0, used), min, max },
            }
          : { width, height };
      }
      if (action >= 3) {
        const end = meta[9];
        meta[6] = bytes.readUInt32BE(end);
        crc = crc32(bytes.subarray(meta[8], end));
        meta = current();
        if (action === 4) {
          data ??= Buffer.allocUnsafe(meta[12]);
          bytes.copy(data, meta[11], meta[10], end);
        }
      }
    }
  });
}

export const {
  parseRemoteRefs,
  selectAutomaticComparisonTarget,
  splitRemoteShortName,
  resolveDefaultRemoteCandidate,
  selectFallbackNonTaskRemote,
  classifyComparisonDecision,
  classifyComparisonHead,
  classifyMergeBaseOutput,
  selectFetchRemote,
  isValidBranchRef,
  isValidRemoteFetchTarget,
  isTaskBranchName,
  classifyBaseSyncKind,
  parseUpstreamTrackingRef,
  classifyLocalBranchAncestry,
  filterIgnoredFiles,
  isRegenerableIgnoredEntry,
  rankAtRiskPaths,
  gitCleanupCounts,
} = createWorkspace({ shared, withText });

export const { trimIncompleteUtf8Length, artifactPartPath, artifactLayout } =
  createArtifactLayout({ shared, withBuffer, scratch, liveView });

export const {
  taskQueuedDecision,
  taskPendingDecision,
  taskRecoveryDecision,
  taskAwayDecision,
  taskSettlementDecision,
  workspaceCleanupVerdict,
  workspaceManualVerdict,
  taskGraphEdgeState,
  taskGraphDerive,
  taskGraphGate,
  taskGraphGatePacked,
  taskGraphPropagate,
  taskGraphCheckMutation,
} = createTaskRules({ shared, withBuffer, scratch });

export const {
  mcpStripJsonc,
  mcpCanonicalStdio,
  mcpCompareDefs,
  mcpSameLaunch,
  mcpSameDefinition,
  mcpClusterFound,
  mcpMatchCatalog,
  mcpTomlIncompleteFilter,
  mcpTomlStripServer,
  mcpOwnsFile,
  mcpResolveTargets,
  mcpPlanSync,
  mcpPlanRemove,
  mcpDiskWriteDecision,
  mcpIsManagedKey,
  skillReadFrontMatter,
  skillAsFolderName,
  skillIdentityOf,
  skillSameFolder,
  skillClassifyStanding,
  skillPlacementViewState,
  skillPlaceStep,
  skillRetractAction,
  skillDedupNative,
  skillPlanNativeSync,
  skillPlanPlacements,
  skillKeptSurvivors,
  skillExcludePattern,
  skillExcludeBlock,
  skillPreviewPathCheck,
  skillPreviewEntryCheck,
  skillUpdateDecision,
} = createMachineLibrary({ shared, withBuffer, withText });
