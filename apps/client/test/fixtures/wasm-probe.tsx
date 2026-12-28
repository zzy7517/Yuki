import { mount, Text } from "nsh";
import { inflateRawSync } from "zlib";
import type { transport as policyExports } from "../../../../packages/native/src/transport.mjs";
import { transport } from "../../../../packages/native/src/transport.gen.mjs";

interface Runtime {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (
    module: object,
  ) => {
    exports: typeof policyExports;
  };
}
function supported(value: object): value is { WebAssembly: Runtime } {
  return (
    "WebAssembly" in value &&
    typeof value.WebAssembly === "object" &&
    value.WebAssembly !== null &&
    "Module" in value.WebAssembly &&
    "Instance" in value.WebAssembly
  );
}

// Run inside the target app. Use the actual Blood artifact and no Node loader.
function probe(global: object): string {
  const wasm = supported(global) ? global.WebAssembly : undefined;
  if (!wasm) {
    return "unavailable";
  }
  const bytes = inflateRawSync(Buffer.from(transport, "base64"));
  const policy = new wasm.Instance(new wasm.Module(bytes)).exports;
  return [
    policy.yuki_route(1, 0, 1),
    policy.yuki_route(1, 1, 1),
    policy.yuki_retry(2, 4503, 0.5),
  ].join(",");
}

mount(() => <Text>{probe(globalThis)}</Text>);
