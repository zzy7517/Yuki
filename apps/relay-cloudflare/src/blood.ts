import type { WebAssembly as WorkerWasm } from "@cloudflare/workers-types/latest";
import compiled from "../dist/transport.wasm";

declare const WebAssembly: typeof WorkerWasm;
const instance = new WebAssembly.Instance(compiled);
const { __wasm_call_ctors: initialize } = instance.exports;
function initializer(value: unknown): value is () => void {
  return typeof value === "function";
}
if (initializer(initialize)) {
  initialize();
}
export const transport = instance.exports;
