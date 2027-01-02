import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import { createFrameRuntime, type FrameWasmExports } from "../src/frame.mjs";
import {
  createBufferPool,
  createSharedRuntime,
  type BloodWasmBufferApi,
} from "../src/runtime.mjs";
import { createTransportRuntime } from "../src/transport.mjs";

interface CoreTrapExports extends BloodWasmBufferApi {
  readonly __wasm_call_ctors?: () => void;
  readonly memory: { readonly buffer: ArrayBuffer };
  readonly yuki_order: (
    dataPtr: number,
    dataLen: number,
    offsetsPtr: number,
    offsetsLen: number,
    outPtr: number,
    count: number,
  ) => void;
  readonly yuki_cpu: (busy: number, total: number, logical: number) => number;
}

interface FrameTrapExports extends FrameWasmExports {
  readonly __wasm_call_ctors?: () => void;
}

interface TransportTrapExports {
  readonly __wasm_call_ctors?: () => void;
  readonly yuki_route: (
    fallback: number,
    attached: number,
    network: number,
  ) => number;
}

type AnyTrapExports = CoreTrapExports & FrameTrapExports & TransportTrapExports;

declare const WebAssembly: {
  readonly Module: new (bytes: Uint8Array) => object;
  readonly Instance: new (
    mod: object,
  ) => {
    readonly exports: AnyTrapExports;
  };
  readonly RuntimeError: new (message?: string) => Error;
};

function loadWasmFactory(
  relPath: string,
  pattern: RegExp,
): () => AnyTrapExports {
  const source = readFileSync(join(import.meta.dirname, relPath), "utf8");
  const payloadMatch = pattern.exec(source);
  expect(payloadMatch?.[1]).toBeDefined();
  const wasmBytes = inflateRawSync(
    Buffer.from(payloadMatch?.[1] ?? "", "base64"),
  );
  const compiled = new WebAssembly.Module(wasmBytes);
  return () => {
    const api = new WebAssembly.Instance(compiled).exports;
    const { __wasm_call_ctors: initialize } = api;
    initialize?.();
    return api;
  };
}

function loadCoreFactory(): () => CoreTrapExports {
  return loadWasmFactory(
    "../src/core.gen.mjs",
    /export const core =\s*"([^"]+)";/u,
  );
}

it("retires a trapped Blood 0.0.28 wasm32 instance without calling blood_free and recovers", () => {
  const instantiate = loadCoreFactory();
  let created = 0;
  let freedOnFirst = 0;
  const pool = createBufferPool(() => {
    created += 1;
    const raw = instantiate();
    const index = created;
    return {
      ...raw,
      blood_free(ptr: number, length: number) {
        if (index === 1) {
          freedOnFirst += 1;
        }
        raw.blood_free(ptr, length);
      },
    };
  });

  // Trigger a genuine Blood 0.0.28 freestanding wasm32 trap (OOB pointer).
  const oobPtr = 2_147_483_632;
  expect(() => {
    pool.withBuffer(16, (api) => {
      api.yuki_order(oobPtr, 100, oobPtr, 10, oobPtr, 10);
    });
  }).toThrow(WebAssembly.RuntimeError);

  // blood_free must NOT be called on the retired instance (which would re-trap).
  expect(freedOnFirst).toBe(0);
  expect(created).toBe(1);

  // Next call creates a fresh instance and works normally.
  const cores = pool.withBuffer(16, (api) => api.yuki_cpu(50, 100, 4));
  expect(cores).toBe(2);
  expect(created).toBe(2);
});

it("preserves the original RuntimeError message instead of masking it via blood_free", () => {
  let created = 0;
  const freed: number[] = [];
  const pool = createBufferPool(() => {
    created += 1;
    const id = created;
    let retired = false;
    return {
      id,
      blood_alloc() {
        if (retired) {
          throw new WebAssembly.RuntimeError("retired blood_alloc");
        }
        return 64;
      },
      blood_free() {
        freed.push(id);
        if (retired) {
          throw new WebAssembly.RuntimeError("masked re-trap in blood_free");
        }
      },
      trapNow() {
        retired = true;
        throw new WebAssembly.RuntimeError("original wasm trap");
      },
    };
  });

  expect(() => {
    pool.withBuffer(32, (api) => {
      api.trapNow();
    });
  }).toThrow(/original wasm trap/u);
  expect(freed).toEqual([]);

  // Subsequent call gets a fresh instance and frees cleanly.
  const nextId = pool.withBuffer(32, (api) => api.id);
  expect(nextId).toBe(2);
  expect(freed).toEqual([2]);
});

it("still frees buffers and reuses the pooled instance on non-trap JS errors", () => {
  let created = 0;
  let frees = 0;
  const pool = createBufferPool(() => {
    created += 1;
    return {
      blood_alloc: () => 128,
      blood_free: () => {
        frees += 1;
      },
    };
  });

  expect(() => {
    pool.withBuffer(64, () => {
      throw new Error("caller callback abort");
    });
  }).toThrow(/caller callback abort/u);
  expect(frees).toBe(1);
  expect(created).toBe(1);

  pool.withBuffer(64, () => "ok");
  expect(frees).toBe(2);
  expect(created).toBe(1);
});

it("skips blood_free in outer withBuffer when a nested call traps and is swallowed", () => {
  let created = 0;
  const freed: number[] = [];
  const pool = createBufferPool(() => {
    created += 1;
    const id = created;
    return {
      id,
      blood_alloc: () => 256,
      blood_free: () => {
        freed.push(id);
      },
    };
  });

  pool.withBuffer(64, () => {
    try {
      pool.withBuffer(64, () => {
        throw new WebAssembly.RuntimeError("nested trap");
      });
    } catch {
      // Caller swallows the inner trap; outer finally still must not call blood_free on #1.
    }
  });
  expect(freed).toEqual([]);

  const recoveredId = pool.withBuffer(64, (api) => api.id);
  expect(recoveredId).toBe(2);
  expect(freed).toEqual([2]);
});

it("does not retire the pooled instance when a >1MiB disposable instance traps", () => {
  let created = 0;
  const freed: number[] = [];
  const pool = createBufferPool(() => {
    created += 1;
    const id = created;
    return {
      id,
      blood_alloc: () => 512,
      blood_free: () => {
        freed.push(id);
      },
    };
  });

  expect(pool.withBuffer(64, (api) => api.id)).toBe(1);
  expect(() => {
    pool.withBuffer(1024 * 1024 + 16, () => {
      throw new WebAssembly.RuntimeError("disposable trap");
    });
  }).toThrow(/disposable trap/u);
  // Pooled instance #1 is still alive; disposable #2 was never freed after trapping.
  expect(pool.withBuffer(64, (api) => api.id)).toBe(1);
  expect(freed).toEqual([1, 1]);
  expect(created).toBe(2);
});

it("retires and recreates the shared singleton and scratch views after a genuine wasm trap", () => {
  const instantiate = loadCoreFactory();
  let created = 0;
  const { shared, scratch } = createSharedRuntime(() => {
    created += 1;
    return instantiate();
  });

  const outScratch = scratch(Float64Array, 3);
  const beforeView = outScratch();
  expect(shared.yuki_cpu(50, 100, 4)).toBe(2);
  expect(created).toBe(1);

  // Trigger a genuine Blood 0.0.28 freestanding wasm32 trap on `shared`.
  const oobPtr = 2_147_483_632;
  expect(() => {
    shared.yuki_order(oobPtr, 100, oobPtr, 10, oobPtr, 10);
  }).toThrow(WebAssembly.RuntimeError);

  // Next call lazily instantiates a fresh core Wasm instance and re-allocates scratch views.
  const afterView = outScratch();
  expect(created).toBe(2);
  expect(afterView.buffer).not.toBe(beforeView.buffer);
  expect(shared.yuki_cpu(25, 100, 8)).toBe(2);
});

it("retires and recreates frame singleton and scratch buffers after a wasm trap", () => {
  const instantiateFrame: () => FrameTrapExports = loadWasmFactory(
    "../src/frame.gen.mjs",
    /export const frame =\s*"([^"]+)";/u,
  );

  let created = 0;
  let shouldTrapNextWrite = false;
  const runtime = createFrameRuntime(() => {
    created += 1;
    const raw = instantiateFrame();
    let retired = false;
    return {
      memory: raw.memory,
      blood_alloc(length, align) {
        if (retired) {
          throw new WebAssembly.RuntimeError("retired frame blood_alloc");
        }
        return raw.blood_alloc(length, align);
      },
      yuki_frame_write(ptr, len, type, id, ack, bodyLen) {
        if (retired) {
          throw new WebAssembly.RuntimeError("retired frame write");
        }
        if (shouldTrapNextWrite) {
          shouldTrapNextWrite = false;
          retired = true;
          throw new WebAssembly.RuntimeError("simulated frame trap");
        }
        return raw.yuki_frame_write(ptr, len, type, id, ack, bodyLen);
      },
      yuki_frame_read(ptr, len, available, outPtr, outLen) {
        if (retired) {
          throw new WebAssembly.RuntimeError("retired frame read");
        }
        return raw.yuki_frame_read(ptr, len, available, outPtr, outLen);
      },
    };
  });

  const payload = Buffer.from("ping");
  const encodedBefore = runtime.frameBytes(1, 7, 3, payload);
  expect(encodedBefore).toBeDefined();
  expect(created).toBe(1);

  shouldTrapNextWrite = true;
  expect(() => runtime.frameBytes(1, 8, 3, payload)).toThrow(
    WebAssembly.RuntimeError,
  );

  // Subsequent frameBytes + frameSize recover on a fresh instance with fresh scratch buffers.
  const encodedAfter = runtime.frameBytes(1, 9, 4, payload);
  expect(created).toBe(2);
  expect(encodedAfter).toBeDefined();
  if (encodedAfter === undefined) {
    throw new Error("expected frameBytes recovery buffer");
  }
  const fields = new Uint32Array(4);
  const size = runtime.frameSize(encodedAfter, 0, encodedAfter.length, fields);
  expect(size).toBe(encodedAfter.length);
  expect([...fields]).toEqual([1, 9, 4, payload.length]);

  // Reject out-of-bounds offset/available or u32 overflow so stale header bytes can never leak.
  expect(() => runtime.frameSize(Buffer.from([1, 0]), 0, 18, fields)).toThrow(
    RangeError,
  );
  expect(() =>
    runtime.frameSize(encodedAfter, -1, encodedAfter.length, fields),
  ).toThrow(RangeError);
  expect(() =>
    runtime.frameSize(encodedAfter, encodedAfter.length + 1, 0, fields),
  ).toThrow(RangeError);
  expect(() =>
    runtime.frameSize(encodedAfter, 0, 4_294_967_296, fields),
  ).toThrow(RangeError);
  expect(() =>
    runtime.frameSize(encodedAfter, 0, encodedAfter.length, new Uint32Array(2)),
  ).toThrow(RangeError);
  // Short valid slice (< 13 bytes) returns 0 without leaking prior decoded fields.
  const shortFields = new Uint32Array([99, 99, 99, 99]);
  expect(runtime.frameSize(encodedAfter, 0, 5, shortFields)).toBe(0);
  expect([...shortFields]).toEqual([0, 0, 0, 0]);
});

it("retires and recreates transport singleton after a wasm trap", () => {
  const instantiateTransport: () => TransportTrapExports = loadWasmFactory(
    "../src/transport.gen.mjs",
    /export const transport =\s*"([^"]+)";/u,
  );

  let created = 0;
  let shouldTrapNext = false;
  const transportApi = createTransportRuntime(() => {
    created += 1;
    const raw = instantiateTransport();
    let retired = false;
    return {
      yuki_route(fallback: number, attached: number, network: number) {
        if (retired) {
          throw new WebAssembly.RuntimeError("retired transport instance");
        }
        if (shouldTrapNext) {
          shouldTrapNext = false;
          retired = true;
          throw new WebAssembly.RuntimeError("simulated transport trap");
        }
        return raw.yuki_route(fallback, attached, network);
      },
    };
  });

  const before = transportApi.yuki_route(0, 1, 1);
  expect(typeof before).toBe("number");
  expect(created).toBe(1);

  shouldTrapNext = true;
  expect(() => transportApi.yuki_route(0, 1, 1)).toThrow(
    WebAssembly.RuntimeError,
  );

  // Next call lazily instantiates a fresh transport instance and returns the same result.
  const after = transportApi.yuki_route(0, 1, 1);
  expect(created).toBe(2);
  expect(after).toBe(before);
});
