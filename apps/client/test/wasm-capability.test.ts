import { test, expect, open } from "nsh/test";

test("reports Wasm execution capability inside the target app", async () => {
  const app = await open("./fixtures/wasm-probe.tsx");
  const result = app.texts()[0];
  console.log("Wasm probe", result);
  expect(result === "unavailable" || result === "1,0,7000").toBe(true);
});
