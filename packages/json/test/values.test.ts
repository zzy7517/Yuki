import { describe, expect, it } from "vitest";
import { isList, isOneOf, isRecord, isStringArray, parseJson } from "../src";

describe("reading data from other processes", () => {
  it("distinguishes a missing field, a null value, and a malformed document", () => {
    expect(() => parseJson("{")).toThrow(SyntaxError);
    const data = parseJson('{"name":null,"values":["ok",42]}');
    if (!isRecord(data)) {
      throw new TypeError("object expected");
    }
    expect(data.name).toBeNull();
    expect(data.missing).toBeUndefined();
    expect(isList(data.values)).toBe(true);
    expect(isRecord(data.values)).toBe(false);
    expect(isStringArray(data.values)).toBe(false);
    expect(isRecord(data.name)).toBe(false);
  });

  it("never coerces a value to match another kind", () => {
    expect(isOneOf("1", [true, 1])).toBe(false);
    expect(isOneOf("ok", ["ok", "cancel"])).toBe(true);
    expect(isStringArray(["a", "", "b"])).toBe(true);
    expect(isStringArray([null])).toBe(false);
    expect(isStringArray("text")).toBe(false);
  });
});
