import { inflateRawSync } from "node:zlib";

// Compile once per module. Large inputs may use a short-lived instance.
export function factory(payload) {
  const compiled = new WebAssembly.Module(
    inflateRawSync(Buffer.from(payload, "base64")),
  );
  return () => {
    const api = new WebAssembly.Instance(compiled).exports;
    const { __wasm_call_ctors: initialize } = api;
    initialize?.();
    return api;
  };
}
