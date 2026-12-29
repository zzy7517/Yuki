import { transport as payload } from "./transport.gen.mjs";
import { factory } from "./wasm.mjs";

export const transport = factory(payload)();
