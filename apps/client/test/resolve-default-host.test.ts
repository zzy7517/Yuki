import { expect, test } from "nsh/test";
import { resolveDefaultHost } from "../src/pages/settings/overview";

const dev = { id: "m-dev", kind: "ssh" };
const local = { id: "m-local", kind: "primary" };
const box = { id: "m-box", kind: "ssh" };

test("prefers the local primary host even when it is not first", () => {
  expect(resolveDefaultHost([dev, local, box])).toBe(local);
  expect(resolveDefaultHost([dev, local, box], "")).toBe(local);
});

test("falls back to the first host when no local primary host exists", () => {
  expect(resolveDefaultHost([dev, box])).toBe(dev);
  expect(resolveDefaultHost([{ id: "s-lab" }, { id: "s-vault" }])).toEqual({
    id: "s-lab",
  });
});

test("preserves an explicit manual host choice when still present", () => {
  expect(resolveDefaultHost([local, dev, box], "m-dev")).toBe(dev);
  expect(resolveDefaultHost([dev, box], "m-box")).toBe(box);
});

test("falls back via the same rule when the selected host is removed", () => {
  // With primary present: falls back to local primary.
  expect(resolveDefaultHost([dev, local], "m-box")).toBe(local);
  // Without primary: falls back to the first remaining host.
  expect(resolveDefaultHost([box, dev], "m-removed")).toBe(box);
});

test("returns undefined when no hosts are available", () => {
  const empty: readonly { id: string; kind?: string }[] = [];
  expect(resolveDefaultHost(empty)).toBeUndefined();
  expect(resolveDefaultHost(empty, "m-dev")).toBeUndefined();
});
