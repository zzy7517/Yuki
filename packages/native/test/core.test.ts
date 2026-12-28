import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { eventPayloads, cell, pathOrder, ptyStep } from "../src/runtime.mjs";

it("ships the module generated from the current Blood sources", () => {
  const root = resolve(import.meta.dirname, "../../../native/core");
  const hash = createHash("sha256");
  for (const file of readdirSync(root)
    .filter((n) => n.endsWith(".blood"))
    .toSorted()) {
    hash
      .update(file)
      .update("\0")
      .update(readFileSync(join(root, file)))
      .update("\0");
  }
  const generated = readFileSync(
    join(import.meta.dirname, "../src/core.gen.mjs"),
    "utf8",
  );
  expect(generated).toContain(hash.digest("hex"));
});

it("orders non-BMP UTF-16 paths with the same prefix and case ties as JavaScript", () => {
  const names = [
    "A/",
    "a.b/",
    "a/",
    "a",
    "A",
    "İ",
    "i",
    "Σ",
    "猫",
    "🌳",
    "\uE000",
  ];
  expect([...pathOrder(names)].map((i) => names[i])).toEqual(names.toSorted());
  expect([...pathOrder(names, true)].map((i) => names[i])).toEqual(
    names.toSorted((a, b) => {
      const x = a.toLowerCase(),
        y = b.toLowerCase();
      if (x === y) {
        if (a === b) {
          return 0;
        }
        return a < b ? -1 : 1;
      }
      return x < y ? -1 : 1;
    }),
  );
});

it("isolates PTY lifecycles and ignores writes after hangup", () => {
  const a = new Uint32Array([0, 0, 80, 24]);
  const b = new Uint32Array(a);
  expect(cell(1.5, 1, 500)).toBe(0);
  expect(cell(Number.NaN, 1, 500)).toBe(0);
  expect(ptyStep(a, 2)).toBe(0);
  expect(ptyStep(a, 0)).toBe(-1);
  expect(ptyStep(b, 0)).toBe(0);
  expect(ptyStep(a, 3, 0, 15)).toBe(143);
  expect(ptyStep(a, 3, 0, 0)).toBe(-1);
});

it("keeps UTF-8 JSON-RPC data across SSE fields and ignores heartbeats", () => {
  expect(
    eventPayloads(
      ': ping\r\n\r\nevent: message\ndata: {\ndata:   "id":"雪"}\n\ndata:\n\ndata: [1,2]',
    ),
  ).toEqual(['{\n"id":"雪"}', "[1,2]"]);
});
