import { describe, expect, it } from "vitest";
import { keyMissing, modelSource, providerLabel } from "../src/providers";

describe("what a provider is called", () => {
  it("prefers its own name, then its kind's, then its id", () => {
    expect(providerLabel({ id: "a", kind: "deepseek", name: "公司" })).toBe(
      "公司",
    );
    expect(providerLabel({ id: "a", kind: "deepseek" })).toBe("DeepSeek");
    expect(providerLabel({ id: "a", kind: "commandcode" })).toBe(
      "Command Code",
    );
    expect(providerLabel({ id: "mine", kind: "openai-compatible" })).toBe(
      "mine",
    );
  });
});

describe("kinds", () => {
  it("needs a key for the kinds that cannot run without one, and none for Codex or custom endpoints", () => {
    for (const kind of [
      "eta",
      "deepseek",
      "kimi-coding",
      "zai",
      "zai-coding-cn",
      "opencode",
      "opencode-go",
      "commandcode",
    ] as const) {
      expect(keyMissing({ kind, hasApiKey: false }), kind).toBe(true);
      expect(keyMissing({ kind, hasApiKey: true }), kind).toBe(false);
    }
    for (const kind of [
      "openai-codex",
      "openai-compatible",
      "openai-responses",
    ] as const) {
      expect(keyMissing({ kind, hasApiKey: false }), kind).toBe(false);
    }
    expect(modelSource("openai-codex")?.auth).toBe("sign-in");
    expect(modelSource("deepseek")?.auth).not.toBe("sign-in");
  });

  it("reads nothing off the object prototype for a kind it does not know", () => {
    expect(providerLabel({ id: "x", kind: "constructor" as never })).toBe("x");
    expect(modelSource("toString")).toBeUndefined();
    expect(keyMissing({ kind: "toString" as never, hasApiKey: false })).toBe(
      true,
    );
  });
});
