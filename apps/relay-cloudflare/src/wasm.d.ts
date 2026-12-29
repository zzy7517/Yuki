declare module "*.wasm" {
  import type { WebAssembly } from "@cloudflare/workers-types/latest";

  const compiled: WebAssembly.Module;
  export default compiled;
}
