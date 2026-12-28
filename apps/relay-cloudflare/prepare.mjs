// Wrangler imports a WebAssembly.Module. Unpack the identical checked-in
// transport artifact at build time, never compile bytes in a request.
import { mkdirSync, writeFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { transport } from "../../packages/native/src/transport.gen.mjs";

mkdirSync("dist", { recursive: true });
writeFileSync(
  "dist/transport.wasm",
  inflateRawSync(Buffer.from(transport, "base64")),
);
