// The embedded module imports no syscalls. The same bytes are bundled into
// the SSH daemon and loaded by the standalone JavaScript MCP entry.
import { inflateRawSync } from "node:zlib";
import { core } from "./core.gen.mjs";

const compiled = new WebAssembly.Module(
  inflateRawSync(Buffer.from(core, "base64")),
);
function instantiate() {
  const api = new WebAssembly.Instance(compiled).exports;
  const { __wasm_call_ctors: initialize } = api;
  initialize?.();
  return api;
}
const shared = instantiate();

// A large scan must not pin its peak linear memory for the process lifetime.
// No view may outlive this call: an allocation can grow memory and detach it.
function withBuffer(length, use) {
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

// No callback or allocation in these two exports. A caller receives
// copies, never a view of reusable Wasm memory.
const headerPtr = shared.blood_alloc(32, 16) >>> 0;
if (!headerPtr) {
  throw new RangeError("Blood allocation failed");
}
export function frameHeader(type, id, ack, length) {
  if (length > 2 ** 32 - 1) {
    return;
  }
  const size = shared.yuki_frame_write(headerPtr, 13, type, id, ack, length);
  if (!size) {
    return;
  }
  return Buffer.from(new Uint8Array(shared.memory.buffer, headerPtr, size));
}
export function frameSize(bytes, offset, available, fields) {
  const view = new Uint8Array(shared.memory.buffer, headerPtr, 13);
  view.set(bytes.subarray(offset, offset + 13));
  const size = shared.yuki_frame_read(
    headerPtr,
    13,
    available,
    headerPtr + 16,
    4,
  );
  fields.set(new Uint32Array(shared.memory.buffer, headerPtr + 16, 4));
  return size;
}

// Three cursor words and a bounded batch of (row,column) pairs. Copy only
// the cursor and the hits back to JS before running a caller's predicate.
export function searchLines(lines, query, symbols, visit) {
  if (lines.length === 0 || query.length === 0 || query.length > 256) {
    return;
  }
  const text = lines.join("\n");
  const words = 3 + 128 * 2;
  const size = words * 4 + 2 * (query.length + text.length);
  withBuffer(size, (api, ptr) => {
    const needle = ptr + words * 4;
    const start = needle + 2 * query.length;
    const data = Buffer.from(api.memory.buffer, needle, size - words * 4);
    data.write(query, 0, query.length * 2, "utf16le");
    data.write(text, query.length * 2, text.length * 2, "utf16le");
    new Uint32Array(api.memory.buffer, ptr, 3).fill(0);
    let cursor = 0;
    let matched = -1;
    while (cursor < text.length) {
      const n = api.yuki_search(
        start,
        text.length,
        needle,
        query.length,
        Number(symbols),
        ptr,
        words,
      );
      if (!n) {
        break;
      }
      const hits = new Uint32Array(api.memory.buffer, ptr, 3 + n * 2).slice();
      cursor = hits[0];
      for (let at = 3; at < hits.length; at += 2) {
        const row = hits[at];
        if (matched === row) {
          continue;
        }
        const action = visit(row, hits[at + 1]);
        if (action === "stop") {
          return;
        }
        if (action === "accept") {
          matched = row;
        }
      }
    }
  });
}

// Synchronous, non-allocating exports share a numeric work area. Each
// bucket keeps its independent snapshot on the JS side between calls.
const usagePtr = shared.blood_alloc(23 * 8, 16) >>> 0;
if (!usagePtr) {
  throw new RangeError("Blood allocation failed");
}
export function usageTier(tiers, input, read, write) {
  if (!tiers?.length) {
    return -1;
  }
  return withBuffer(tiers.length * 8, (api, ptr) => {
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
    Number.isFinite(reported) ? reported : 0,
    Number(rates !== undefined),
  );
  const out = new Float64Array(shared.memory.buffer, usagePtr, 3);
  return { cost: out[0], cacheSavings: out[1], priceKnown: out[2] === 1 };
}

export function addUsage(totals, row, priced) {
  const view = new Float64Array(shared.memory.buffer, usagePtr, 23);
  view.set(totals);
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
    Number(
      row.source === "legacy" ||
        row.source === "delta" ||
        row.source === "live",
    ),
    Number(row.parent !== null && row.parent !== ""),
    Number(row.status === "error"),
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
  if (chunk.length === 0) {
    return;
  }
  withBuffer(chunk.length + 16, (api, ptr) => {
    state[0] = 0;
    new Uint32Array(api.memory.buffer, ptr, 4).set(state);
    new Uint8Array(api.memory.buffer, ptr + 16, chunk.length).set(chunk);
    while (state[0] < chunk.length) {
      const start = state[0];
      const status = api.yuki_line(ptr + 16, chunk.length, ptr, 4, limit);
      state.set(new Uint32Array(api.memory.buffer, ptr, 4));
      consume(chunk.subarray(start, start + state[3]), status, state[2]);
      if (status <= 0) {
        break;
      }
    }
  });
}

export function pathOrder(names, fold = false) {
  const keys = fold
    ? names.map((name) => `${name.toLowerCase()}\0${name}`)
    : names;
  const count = names.length;
  const units = keys.reduce((size, key) => size + key.length, 0);
  const byteLength = 4 * (2 * count + 1) + units * 2;
  if (byteLength > 2 ** 31 - 1) {
    throw new RangeError("Directory listing too large");
  }
  return withBuffer(byteLength, (api, ptr) => {
    const result = ptr + 4 * (count + 1);
    const text = result + 4 * count;
    const offsets = new Uint32Array(api.memory.buffer, ptr, count + 1);
    Buffer.from(keys.join(""), "utf16le").copy(
      Buffer.from(api.memory.buffer, text, units * 2),
    );
    let at = 0;
    for (const [i, key] of keys.entries()) {
      offsets[i] = at;
      at += key.length;
    }
    offsets[count] = at;
    api.yuki_order(text, units, ptr, count + 1, result, count);
    return new Uint32Array(api.memory.buffer, result, count).slice();
  });
}

export function eventPayloads(raw) {
  const bytes = Buffer.from(raw);
  return withBuffer(bytes.length + 4, (api, ptr) => {
    const cursor = new Uint32Array(api.memory.buffer, ptr, 1);
    const data = Buffer.from(api.memory.buffer, ptr + 4, bytes.length);
    bytes.copy(data);
    cursor[0] = 0;
    const payloads = [];
    while (cursor[0] < bytes.length) {
      const start = cursor[0];
      const size = api.yuki_event(ptr + 4, bytes.length, ptr, 1);
      const payload = data.toString("utf8", start, start + size).trim();
      if (payload !== "") {
        payloads.push(payload);
      }
    }
    return payloads;
  });
}

// Git and diff return offsets into UTF-16 strings. The aligned prefix holds
// parser cursors, spans and four doubles for Git counts or hunk coordinates.
// The scanners do not allocate or grow memory.
function scanText(text, use) {
  return withBuffer(96 + text.length * 2, (api, ptr) => {
    const state = new Uint32Array(api.memory.buffer, ptr, 16);
    const values = new Float64Array(api.memory.buffer, ptr + 64, 4);
    const input = Buffer.from(api.memory.buffer, ptr + 96, text.length * 2);
    input.write(text, "utf16le");
    state.fill(0);
    values.fill(0);
    return use(api, state, values, input, [
      ptr + 96,
      text.length,
      ptr,
      16,
      ptr + 64,
      4,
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
function gitEntry(text, r) {
  return {
    path: text.slice(r[2], r[3]),
    from: r[4] === 0 ? null : text.slice(r[4], r[5]),
    change: kinds[r[6]],
  };
}

export function gitStatus(text) {
  return scanText(text, (api, r, _values, _input, args) => {
    const entries = [];
    let branch = null;
    for (;;) {
      const action = api.yuki_status(...args);
      if (!action) {
        return { branch, entries };
      }
      if (action === 2) {
        branch = text.slice(r[2], r[3]).trim();
      } else {
        entries.push({
          ...gitEntry(text, r),
          staged: Boolean(r[7]),
          ...(r[8] ? { unstaged: true } : {}),
        });
      }
    }
  });
}

function gitCounts(values) {
  return {
    plus: values[0] === -2 ? Number.NaN : values[0],
    minus: values[1] === -2 ? Number.NaN : values[1],
  };
}

export function gitNumstat(text) {
  return scanText(text, (api, r, values, _input, args) => {
    const counts = new Map();
    while (api.yuki_numstat(...args)) {
      counts.set(text.slice(r[2], r[3]), gitCounts(values));
    }
    return counts;
  });
}

export function gitRaw(text, stats) {
  return scanText(text, (api, r, values, _input, args) => {
    const entries = [];
    const byPath = new Map();
    while (api.yuki_raw(...args, Number(stats))) {
      const entry = gitEntry(text, r);
      if (stats) {
        entries.push({ ...entry, staged: false, ...gitCounts(values) });
      } else {
        byPath.set(entry.path, { change: entry.change, from: entry.from });
      }
    }
    return stats ? entries : byPath;
  });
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
  return withBuffer(chunk.length + 12, (api, ptr) => {
    const view = new Uint32Array(api.memory.buffer, ptr, 3);
    view.set(state);
    new Uint8Array(api.memory.buffer, ptr + 12, chunk.length).set(chunk);
    const action = api.yuki_file_lines(
      ptr + 12,
      chunk.length,
      ptr,
      3,
      size,
      cap,
      limit,
    );
    state.set(view);
    if (!action) {
      return;
    }
    if (action < 0) {
      return { plus: -1, minus: -1 };
    }
    return {
      plus: view[1],
      minus: 0,
      ...(action === 2 ? { truncated: true } : {}),
    };
  });
}

export function gitWorking(entries, tracked, probes, limit, measured) {
  const changes = [];
  const paths = [];
  let complete = true;
  for (const entry of entries) {
    const action = shared.yuki_working(
      kinds.indexOf(entry.change),
      Number(tracked.has(entry.path)),
      measured ? changes.length : paths.length,
      measured ? limit : probes,
    );
    if (action === 3) {
      break;
    }
    if (!measured) {
      if (action === 1) {
        paths.push(entry.path);
      }
      continue;
    }
    const lines = (action === 1 ? measured : tracked).get(entry.path);
    if (action === 1 && (!lines || lines.truncated)) {
      complete = false;
    }
    const removed =
      action === 2 && entry.from !== null ? tracked.get(entry.from) : lines;
    changes.push({
      ...entry,
      plus: lines?.plus ?? 0,
      minus: removed?.minus ?? 0,
    });
  }
  const truncated = changes.length < entries.length;
  return measured
    ? { changes, complete: complete && !truncated, truncated }
    : paths;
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
const lineOverhead = lineKinds.map((kind) => encodedBytes({ kind, text: "" }));
export function unifiedDiff(path, text, patch, chars, lines) {
  return scanText(text, (api, r, v, input, args) => {
    r[1] = Number(patch);
    r[11] = chars;
    r[12] = lines;
    const hunks = [];
    const lineBytes = [];
    let from = null;
    for (;;) {
      const action = api.yuki_diff(...args);
      if (action === 0) {
        break;
      }
      if (action === 5) {
        const source = input.toString("utf16le", r[9] * 2, r[10] * 2);
        if (source !== path) {
          from = source;
        }
        continue;
      }
      const part = text.slice(r[9], r[10]);
      if (action === 1) {
        hunks.push({
          oldStart: v[0],
          oldLines: v[1],
          newStart: v[2],
          newLines: v[3],
          heading: part,
          lines: [],
        });
      } else {
        lineBytes.push(lineOverhead[action] + r[13]);
        hunks.at(-1).lines.push({ kind: lineKinds[action], text: part });
      }
    }
    if (!r[1]) {
      return;
    }
    return fitDiff(
      {
        path,
        from,
        change: from === null ? kinds[r[4]] : "renamed",
        binary: Boolean(r[3]),
        truncated: Boolean(r[6]),
        hunks,
        plus: r[3] ? -1 : r[7],
        minus: r[3] ? -1 : r[8],
      },
      lineBytes,
    );
  });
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
  return fitDiff(diff, []);
}

function fitDiff(diff, lineBytes) {
  // Each empty array already includes its brackets. In the full reply
  // only adjacent elements need a comma. The clipped form additionally
  // reserves a separator for each first element, as in the wire budget.
  const heads = [];
  let bytes = encodedBytes({ ...diff, hunks: [] });
  let at = 0;
  for (const hunk of diff.hunks) {
    const head = encodedBytes({ ...hunk, lines: [] });
    bytes += head + Number(heads.length > 0);
    heads.push(head);
    for (let i = 0; i < hunk.lines.length; i++) {
      lineBytes[at] ??= encodedBytes(hunk.lines[i]);
      bytes += lineBytes[at++] + Number(i > 0);
    }
  }
  if (shared.yuki_diff_room(bytes, 0) < 0) {
    return diff;
  }
  const clipped = { ...diff, truncated: true, hunks: [], plus: 0, minus: 0 };
  const state = new Uint32Array([
    shared.yuki_diff_room(bytes, encodedBytes(clipped)),
    0,
    0,
  ]);
  const accept = (cost, action) =>
    transition(state, shared.yuki_clip, cost, action);
  at = 0;
  for (const [index, hunk] of diff.hunks.entries()) {
    const next = { ...hunk, lines: [] };
    if (!accept(heads[index], 1)) {
      break;
    }
    for (const line of hunk.lines) {
      if (!accept(lineBytes[at++], lineKinds.indexOf(line.kind))) {
        break;
      }
      next.lines.push(line);
    }
    if (next.lines.length > 0) {
      clipped.hunks.push(next);
    }
    if (next.lines.length < hunk.lines.length) {
      break;
    }
  }
  clipped.plus = state[1];
  clipped.minus = state[2];
  return clipped;
}

const mediaFormats = new Map([
  ["image/png", 1],
  ["image/jpeg", 2],
  ["image/gif", 3],
  ["image/webp", 4],
  ["image/avif", 5],
  ["audio/mp4", 6],
  ["video/mp4", 6],
  ["video/webm", 7],
  ["audio/wav", 8],
  ["audio/ogg", 9],
  ["audio/flac", 10],
  ["audio/mpeg", 11],
  ["audio/aac", 12],
  ["application/pdf", 13],
]);

export function validMediaHeader(bytes, contentType) {
  const prefix = bytes.subarray(0, 12);
  return withBuffer(12, (api, ptr) => {
    new Uint8Array(api.memory.buffer, ptr, prefix.length).set(prefix);
    return (
      api.yuki_media(ptr, prefix.length, mediaFormats.get(contentType) ?? 0) ===
      1
    );
  });
}

export function rasterFrame(bytes, mime, crc32) {
  const words = 8;
  // PNG checksums and compressed data stay in Node. Only the fixed
  // prefix (including IHDR) and individual chunk headers enter Wasm.
  const prefix = mime === "image/png" ? bytes.subarray(0, 45) : bytes;
  return withBuffer(words * 4 + prefix.length, (api, ptr) => {
    const meta = new Uint32Array(api.memory.buffer, ptr, words);
    const header = ptr + words * 4;
    const input = Buffer.from(api.memory.buffer, header, prefix.length);
    prefix.copy(input);
    if (
      !api.yuki_image(
        header,
        prefix.length,
        ptr,
        words,
        mediaFormats.get(mime) ?? 0,
      )
    ) {
      return;
    }
    const [width, height, , min, max] = meta;
    if (!meta[5]) {
      return { width, height };
    }
    let data = null;
    let crc = 0;
    for (;;) {
      const start = meta[5];
      const copied = bytes.copy(input, 0, start, start + 8);
      const action = api.yuki_png_chunk(
        header,
        copied,
        ptr,
        words,
        bytes.length,
        crc,
      );
      if (!action) {
        return;
      }
      if (action === 1) {
        return {
          width,
          height,
          scanlines: { data: data.subarray(0, meta[2]), min, max },
        };
      }
      const end = meta[5] - 4;
      meta[6] = bytes.readUInt32BE(end);
      crc = crc32(bytes.subarray(start + 4, end));
      if (meta[7] === 1 && end > start + 8) {
        // A single output bounds storage even for many tiny IDATs. Copy
        // compressed bytes before the caller starts asynchronous inflation.
        data ??= Buffer.allocUnsafe(bytes.length - start);
        bytes.copy(data, meta[2] - (end - start - 8), start + 8, end);
      }
    }
  });
}
