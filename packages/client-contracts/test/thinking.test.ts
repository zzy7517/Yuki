import type { ThinkingCatalog } from "../src";
import { describe, expect, it } from "vitest";
import {
  agentThinking,
  FALLBACK_LEVELS,
  keptLevel,
  levelSupport,
} from "../src";

const catalog: ThinkingCatalog = {
  runtimes: [
    {
      id: "codex",
      status: "available",
      models: [
        {
          id: "gpt-6-astra",
          name: "Astra",
          default: true,
          efforts: ["none", "low", "high", "ultra"],
        },
        { id: "plain", name: "Plain", default: false, efforts: [] },
        {
          id: "unsure",
          name: "Unsure",
          default: false,
          efforts: [],
          effortsUnknown: true,
        },
      ],
    },
  ],
};

const levels = (
  runtime: Parameters<typeof agentThinking>[0],
  model: string | null,
) => agentThinking(runtime, model, catalog).levels;

describe("the levels an agent can be set to", () => {
  it("falls back to five levels when a model's are not known", () => {
    expect(levels("codex", "not-listed")).toEqual(FALLBACK_LEVELS);
    expect(agentThinking("codex", "codex:gpt-6-astra", {}).levels).toEqual(
      FALLBACK_LEVELS,
    );
    expect(levels("codex", "codex:unsure")).toEqual(FALLBACK_LEVELS);
  });

  it("offers ultra only where a runtime lists it, and off where it lists none", () => {
    expect(levels("codex", "codex:gpt-6-astra")).toEqual([
      "off",
      "low",
      "high",
      "ultra",
    ]);
    expect(levels("codex", null)).toEqual(["off", "low", "high", "ultra"]);
  });

  it("offers nothing but the default where a runtime has no effort setting", () => {
    expect(agentThinking("codex", "codex:plain", catalog)).toEqual({
      basis: "none",
      levels: [],
    });
  });
});

describe("a level against a model", () => {
  const astra = agentThinking("codex", "gpt-6-astra", catalog);
  const unknown = agentThinking("codex", "unsure", catalog);

  it("is supported, unsupported, or not known", () => {
    expect(levelSupport(astra, "high")).toBe("supported");
    expect(levelSupport(astra, "max")).toBe("unsupported");
    expect(levelSupport(unknown, "xhigh")).toBe("unknown");
  });

  it("is kept across a model change only where the new model may take it", () => {
    expect(keptLevel(astra, "high")).toBe("high");
    expect(keptLevel(astra, "minimal")).toBeNull();
    expect(keptLevel(unknown, "xhigh")).toBe("xhigh");
    expect(keptLevel(astra, null)).toBeNull();
  });
});
