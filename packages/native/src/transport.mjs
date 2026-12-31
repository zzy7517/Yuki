import { transport as payload } from "./transport.gen.mjs";
import { factory } from "./wasm.mjs";

export function createTransportRuntime(createInstance) {
  let current = createInstance();

  function get() {
    current ??= createInstance();
    return current;
  }

  function retire() {
    current = null;
  }

  const api = {};
  for (const key of Object.keys(current)) {
    if (typeof current[key] === "function") {
      api[key] = (...args) => {
        const instance = get();
        try {
          return instance[key](...args);
        } catch (error) {
          if (error instanceof WebAssembly.RuntimeError) {
            retire();
          }
          throw error;
        }
      };
    } else {
      Object.defineProperty(api, key, {
        enumerable: true,
        get() {
          return get()[key];
        },
      });
    }
  }
  return api;
}

export const transport = createTransportRuntime(factory(payload));
