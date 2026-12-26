import assert from "node:assert/strict";
import test from "node:test";
import { additions, analyze } from "./readability.mjs";

test("counts independent callbacks, branches and else-if nesting separately", () => {
  const chain = "if (x) return; " + "else if (y) return; ".repeat(39);
  const nested = "if (x) {".repeat(6) + "return;" + "}".repeat(6);
  const { findings } = analyze([
    [
      "f.tsx",
      `function page() {
    const inner=()=>{${chain}};
    const view=(a,b,c,d,e,f,g)=>{${nested}};
    return <Panel />;
  }`,
    ],
  ]);
  assert.deepEqual(
    findings.map((f) => [f.symbol, f.rule, f.value]),
    [
      ["page.inner", "branches", 40],
      ["page.view", "depth", 6],
      ["page.view", "parameters", 7],
    ],
  );
});

test("line thresholds include both ends and ignore a final newline", () => {
  const body = "function f(){\n" + "\n".repeat(298) + "}\n";
  const { findings } = analyze([["f.ts", body + "\n".repeat(700)]]);
  assert.deepEqual(
    findings.map((f) => [f.rule, f.value]),
    [
      ["fileLines", 1000],
      ["functionLines", 300],
    ],
  );
});

test("compares substantial bodies without comments and preserves different literals", () => {
  const body = "sum += f(a,b,c) + 1;\n".repeat(10);
  const { findings, groups } = analyze([
    ["a.ts", `function original(){\n${body}}`],
    ["b.ts", `function copy(){\n// note\n${body}}`],
    ["c.ts", `function changed(){\n${body.replace("1", "2")}}`],
    ["d.ts", "function one(){return 1} function two(){return 1}"],
  ]);
  assert.equal(groups, 1);
  assert.deepEqual(
    findings.map((f) => f.symbol),
    ["original", "copy"],
  );
});

test("moving a finding between lines is free but a second match consumes another entry", () => {
  const row = { path: "x.ts", symbol: "a", rule: "depth", value: 6, line: 11 };
  const next = { ...row, line: 44 };
  assert.deepEqual(additions([row, next], ["depth x.ts a"]), [next]);
  assert.deepEqual(additions([next], ["depth x.ts a"]), []);
  assert.deepEqual(additions([row], ["depth x.ts b"]), [row]);
});
