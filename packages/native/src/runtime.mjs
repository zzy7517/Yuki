import { core } from "./core.gen.mjs";
import { factory } from "./wasm.mjs";

const instantiate = factory(core);
const shared = instantiate();

// A large scan must not pin its peak linear memory for the process lifetime.
// No view may outlive this call: an allocation can grow memory and detach it.
function withBuffer(length, use) {
  if (length > 2 ** 31 - 1) {
    throw new RangeError("Blood buffer too large");
  }
  const api = length > 1024 * 1024 ? instantiate() : shared;
  const ptr = api.blood_alloc(length, 16) >>> 0;
  if (!ptr) {
    throw new RangeError("Blood allocation failed");
  }
  try {
    return use(api, ptr);
  } finally {
    api.blood_free(ptr, length);
  }
}

// Follow Blood's offsets for each callback result. Reload views if a
// nested allocation grew the same Wasm memory during the callback.
const reply = { skip: 2, accept: 3, stop: 4 };
export function searchLines(lines, query, symbols, visit) {
  const text = lines.join("\n");
  const words = 3 + 128 * 5;
  const size = words * 4 + 2 * (query.length + text.length);
  withBuffer(size, (api, ptr) => {
    const needle = ptr + words * 4;
    const start = needle + 2 * query.length;
    const data = Buffer.from(api.memory.buffer, needle, size - words * 4);
    data.write(query, 0, query.length * 2, "utf16le");
    data.write(text, query.length * 2, text.length * 2, "utf16le");
    new Uint32Array(api.memory.buffer, ptr, 3).fill(0);
    let next = 1;
    while (next) {
      const n = api.yuki_search(
        start,
        text.length,
        needle,
        query.length,
        Number(symbols),
        next,
        ptr,
        words,
      );
      if (!n) {
        return;
      }
      let batch = new Uint32Array(api.memory.buffer, ptr, n);
      next = 3;
      while (next >= 3) {
        const action = visit(batch[next], batch[next + 1]);
        if (!batch.byteLength) {
          batch = new Uint32Array(api.memory.buffer, ptr, n);
        }
        next = batch[next + reply[action]];
      }
    }
  });
}

// Synchronous, non-allocating exports share a numeric work area. Each
// bucket keeps its independent snapshot on the JS side between calls.
const usagePtr = shared.blood_alloc(23 * 8 + 32, 16) >>> 0;
if (!usagePtr) {
  throw new RangeError("Blood allocation failed");
}
// The ledger sends the same tags to several buckets per request. Reuse
// the two fixed UTF-16 slots until the tags change. Each slot is longer
// than any recognized tag, so a longer value cannot match by prefix.
const tags = usagePtr + 23 * 8;
let lastSource = null;
let lastStatus = null;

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
  shared.yuki_price(
    usagePtr,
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
    typeof reported === "number" ? reported : 0,
    Number(rates !== undefined),
  );
  const out = new Float64Array(shared.memory.buffer, usagePtr, 3);
  return { cost: out[0], cacheSavings: out[1], priceKnown: out[2] === 1 };
}

export function addUsage(totals, row, priced) {
  const view = new Float64Array(shared.memory.buffer, usagePtr, 23);
  view.set(totals);
  if (row.source !== lastSource || row.status !== lastStatus) {
    const data = Buffer.from(shared.memory.buffer, tags, 32);
    data.write(row.source, 0, 16, "utf16le");
    data.write(row.status, 16, 16, "utf16le");
    lastSource = row.source;
    lastStatus = row.status;
  }
  shared.yuki_usage(
    usagePtr,
    23,
    row.input,
    row.output,
    row.cacheRead,
    row.cacheWrite,
    row.cacheWrite1h ?? 0,
    row.reasoning ?? 0,
    row.total,
    priced.cost,
    priced.providerCost,
    priced.cacheSavings,
    tags,
    Math.min(row.source.length, 8),
    row.parent?.length ?? 0,
    tags + 16,
    Math.min(row.status.length, 8),
    Number(row.reasoning !== null),
    Number(priced.priceKnown),
    Number(row.cacheReported),
  );
  totals.set(view);
}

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

// Keep state in the caller between asynchronous operations. The fixed-width
// arrays cross the boundary by value. Neither a live pointer nor a finalizer
// is needed while a directory read or terminal event is pending.
// These exports neither allocate nor call back into the host.
const scratch = shared.blood_alloc(20, 16) >>> 0;
if (!scratch) {
  throw new RangeError("Blood allocation failed");
}
function transition(state, fn, ...args) {
  if (state.byteLength > 20) {
    throw new RangeError("Invalid state size");
  }
  const view = new Uint32Array(shared.memory.buffer, scratch, state.length);
  view.set(state);
  const code = fn(scratch, state.length, ...args);
  state.set(view);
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

export function readLines(chunk, state, limit, consume) {
  const words = 128 * 6;
  const offset = 16 + words * 4;
  withBuffer(chunk.length + offset, (api, ptr) => {
    new Uint32Array(api.memory.buffer, ptr, 4).set(state);
    new Uint8Array(api.memory.buffer, ptr + offset, chunk.length).set(chunk);
    for (let first = 1; ; first = 0) {
      const n = api.yuki_lines(
        ptr + offset,
        chunk.length,
        ptr,
        4,
        limit,
        first,
        ptr + 16,
        words,
      );
      const batch = new Uint32Array(api.memory.buffer, ptr + 16, n).slice();
      for (let i = 0; i < n; i += 6) {
        for (let j = 0; j < 4; j++) {
          state[j] = batch[i + j];
        }
        const start = batch[i + 4];
        consume(
          chunk.subarray(start, start + state[3]),
          batch[i + 5] - 1,
          state[2],
        );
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
  const units = keys.reduce((size, key) => size + key.length, 0);
  const byteLength = 4 * (keys.length + 1 + count) + units * 2;
  return withBuffer(byteLength, (api, ptr) => {
    const result = ptr + 4 * (keys.length + 1);
    const text = result + 4 * count;
    const offsets = new Uint32Array(api.memory.buffer, ptr, keys.length + 1);
    Buffer.from(api.memory.buffer, text, units * 2).write(
      keys.join(""),
      "utf16le",
    );
    let at = 0;
    for (const [i, key] of keys.entries()) {
      offsets[i] = at;
      at += key.length;
    }
    offsets[keys.length] = at;
    api.yuki_order(text, units, ptr, offsets.length, result, count);
    return new Uint32Array(api.memory.buffer, result, count).slice();
  });
}

export function eventPayloads(raw) {
  const words = 1 + 128 * 2;
  return withBuffer(raw.length * 2 + words * 4, (api, ptr) => {
    const spans = new Uint32Array(api.memory.buffer, ptr, words);
    const data = Buffer.from(
      api.memory.buffer,
      ptr + words * 4,
      raw.length * 2,
    );
    data.write(raw.toWellFormed(), "utf16le");
    spans[0] = 0;
    const payloads = [];
    for (;;) {
      const n = api.yuki_events(data.byteOffset, raw.length, ptr, words);
      for (let i = 1; i <= n; i += 2) {
        payloads.push(data.toString("utf16le", spans[i] * 2, spans[i + 1] * 2));
      }
      if (n < words - 1) {
        return payloads;
      }
    }
  });
}

// Git and diff return offsets into UTF-16 strings. The aligned prefix holds
// parser cursors, spans and space for Git counts or a batch of diff records.
// The scanners do not allocate or grow memory.
function scanText(text, use, path = "", size = 2) {
  const offset = 64 + size * 8;
  return withBuffer(offset + (text.length + path.length) * 2, (api, ptr) => {
    const state = new Uint32Array(api.memory.buffer, ptr, 16);
    const values = new Float64Array(api.memory.buffer, ptr + 64, size);
    const input = Buffer.from(
      api.memory.buffer,
      ptr + offset,
      (text.length + path.length) * 2,
    );
    input.write(text, "utf16le");
    if (path.length > 0) {
      input.write(path, text.length * 2, "utf16le");
    }
    state.fill(0);
    return use(api, state, values, input, [
      ptr + offset,
      text.length,
      ptr,
      16,
      ptr + 64,
      size,
    ]);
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
  return scanText(
    text,
    (api, r, rows, _input, args) => {
      const entries = [];
      const byPath = new Map();
      for (;;) {
        const n = api.yuki_git(...args, mode);
        for (let i = 0; i < n; i += 9) {
          const path = text.slice(rows[i + 2], rows[i + 3]);
          if (mode === 1) {
            byPath.set(path, gitCounts(rows, i));
            continue;
          }
          const from = rows[i + 4]
            ? text.slice(rows[i + 4], rows[i + 5])
            : null;
          const change = kinds[rows[i + 6]];
          const staged = Boolean(rows[i + 7]);
          if (mode === 2) {
            byPath.set(path, { change, from });
          } else if (mode === 3) {
            entries.push({ path, from, change, staged, ...gitCounts(rows, i) });
          } else {
            entries.push({
              path,
              from,
              change,
              staged,
              ...(rows[i + 8] ? { unstaged: true } : {}),
            });
          }
        }
        if (n < rows.length) {
          break;
        }
      }
      if (mode === 0) {
        return { branch: r[10] ? text.slice(r[10], r[11]) : null, entries };
      }
      return mode === 3 ? entries : byPath;
    },
    "",
    128 * 9,
  );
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
    return { plus: pairs[0], minus: pairs[1] };
  });
}

export function gitFileLines(chunk, state, size, cap, limit) {
  return withBuffer(chunk.length + 20, (api, ptr) => {
    const view = new Uint32Array(api.memory.buffer, ptr, 3);
    view.set(state);
    new Uint8Array(api.memory.buffer, ptr + 20, chunk.length).set(chunk);
    const action = api.yuki_file_lines(
      ptr + 20,
      chunk.length,
      ptr,
      3,
      size,
      cap,
      limit,
      ptr + 12,
      2,
    );
    state.set(view);
    if (!action) {
      return;
    }
    const counts = new Int32Array(api.memory.buffer, ptr + 12, 2);
    return {
      plus: counts[0],
      minus: counts[1],
      ...(action === 2 ? { truncated: true } : {}),
    };
  });
}

export function gitWorking(entries, tracked, probes, limit, measured) {
  const capacity = 256;
  const width = measured ? 10 : 2;
  return withBuffer(16 + capacity * width * 8, (api, ptr) => {
    const state = new Uint32Array(api.memory.buffer, ptr, 4);
    state.fill(0);
    const rows = new Float64Array(
      api.memory.buffer,
      ptr + 16,
      capacity * width,
    );
    const result = [];
    let words = 0;
    for (;;) {
      const n = api.yuki_working(
        ptr,
        4,
        ptr + 16,
        words,
        entries.length,
        probes,
        limit,
        Number(measured !== undefined),
        capacity,
      );
      for (let i = 0; result.length < state[1]; i += measured ? 3 : 1) {
        const entry = entries[rows[i]];
        result.push(
          measured
            ? { ...entry, plus: rows[i + 1], minus: rows[i + 2] }
            : entry.path,
        );
      }
      if (!n) {
        return measured
          ? {
              changes: result,
              complete: Boolean(state[2]),
              truncated: Boolean(state[3]),
            }
          : result;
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
  });
}

export function diffSections(text) {
  return scanText(text, (api, r, _values, input, args) => {
    const sections = new Map();
    while (api.yuki_section(...args)) {
      sections.set(
        input.toString("utf16le", r[3] * 2, r[4] * 2),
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
    (api, r, v, input, args) => {
      r[1] = Number(patch);
      r.set([chars, lines, ...lineOverhead], 11);
      const hunks = [];
      for (;;) {
        const n = api.yuki_diff(
          ...args,
          input.byteOffset + text.length * 2,
          path.length,
        );
        for (let i = 0; i < n; i += 8) {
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
        }
        if (n < v.length) {
          break;
        }
      }
      if (!r[1]) {
        return;
      }
      const counts = new Int32Array(api.memory.buffer, r.byteOffset + 7 * 4, 2);
      return {
        path,
        from: r[9] ? input.toString("utf16le", r[9] * 2, r[10] * 2) : null,
        change: kinds[r[4]],
        binary: Boolean(r[3]),
        truncated: Boolean(r[6]),
        hunks,
        plus: counts[0],
        minus: counts[1],
      };
    },
    path,
    128 * 8,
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
    if (
      api.yuki_fits(ptr + 8, items.length, encodedBytes({ ...diff, hunks: [] }))
    ) {
      return diff;
    }
    const clipped = { ...diff, truncated: true, hunks: [], plus: 0, minus: 0 };
    const n = api.yuki_clip(
      ptr + 8,
      items.length,
      encodedBytes(clipped),
      ptr,
      2,
    );
    for (let i = 0; i < n; i += 2) {
      const hunk = diff.hunks[pairs[i]];
      clipped.hunks.push({ ...hunk, lines: hunk.lines.slice(0, pairs[i + 1]) });
    }
    [clipped.plus, clipped.minus] = new Uint32Array(api.memory.buffer, ptr, 2);
    return clipped;
  });
}

function mediaFormat(mime) {
  return withBuffer(2 * mime.length + 2, (api, ptr) => {
    Buffer.from(api.memory.buffer, ptr, mime.length * 2).write(mime, "utf16le");
    return api.yuki_format(ptr, mime.length);
  });
}

export function validMediaHeader(bytes, contentType) {
  const format = mediaFormat(contentType);
  return withBuffer(12, (api, ptr) => {
    const n = bytes.copy(Buffer.from(api.memory.buffer, ptr, 12));
    return api.yuki_media(ptr, n, format) === 1;
  });
}

export function rasterFrame(bytes, mime, crc32) {
  const format = mediaFormat(mime);
  const words = 14;
  return withBuffer(words * 4 + 4096, (api, ptr) => {
    const header = ptr + words * 4;
    let meta = new Uint32Array(api.memory.buffer, ptr, words);
    meta.fill(0);
    meta[13] = 45;
    let data = null;
    let crc = 0;
    for (;;) {
      const window = Buffer.from(api.memory.buffer, header, meta[13]);
      const n = bytes.copy(window, 0, meta[5]);
      const action = api.yuki_image(
        header,
        n,
        ptr,
        words,
        format,
        bytes.length,
        crc,
      );
      if (!action) {
        return;
      }
      if (action === 1) {
        const [width, height, size, min, max] = meta;
        return data
          ? {
              width,
              height,
              scanlines: { data: data.subarray(0, size), min, max },
            }
          : { width, height };
      }
      if (action >= 3) {
        const end = meta[9];
        meta[6] = bytes.readUInt32BE(end);
        crc = crc32(bytes.subarray(meta[8], end));
        // The callback may have grown memory, detaching every old view.
        meta = new Uint32Array(api.memory.buffer, ptr, words);
        if (action === 4) {
          data ??= Buffer.allocUnsafe(meta[12]);
          bytes.copy(data, meta[11], meta[10], end);
        }
      }
    }
  });
}
