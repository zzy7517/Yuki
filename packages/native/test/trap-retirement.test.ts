import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import { createBufferPool, type BloodWasmBufferApi } from "../src/runtime.mjs";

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

declare const WebAssembly: {
  readonly Module: new (bytes: Uint8Array) => object;
  readonly Instance: new (
    mod: object,
  ) => {
    readonly exports: CoreTrapExports;
  };
  readonly RuntimeError: new (message?: string) => Error;
};

function loadCoreFactory(): () => CoreTrapExports {
  const coreSource = readFileSync(
    join(import.meta.dirname, "../src/core.gen.mjs"),
    "utf8",
  );
  const payloadMatch = /export const core =\s*"([^"]+)";/u.exec(coreSource);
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
