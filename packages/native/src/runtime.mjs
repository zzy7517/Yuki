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
