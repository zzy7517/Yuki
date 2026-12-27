import { type ContextReading, displayContext, displaySpend } from "../src";
import { expect, it } from "vitest";

const sample: ContextReading = {
  source: "acp",
  session: "a",
  model: "m",
  runId: "r",
  observedAt: 1,
  compactedAt: null,
  used: 64_000,
  window: 128_000,
  reason: null,
};

it("only displays a matched and internally consistent observation", () => {
  const show = (patch: Partial<ContextReading>) =>
    displayContext({ ...sample, ...patch }, "a", "en");
  expect(show({}).label).toBe("50%");
  expect(show({ used: 0 }).label).toBe("0%");
  expect(show({ used: 128_000 }).label).toBe("100%");
  for (const patch of [
    { session: "other" },
    { window: 0 },
    { used: null },
    { used: 152_081 },
    { used: -1 },
    { window: Infinity },
    { used: NaN },
    { reason: "compacted" },
  ] as const) {
    const displayed = show(patch);
    expect(displayed).toMatchObject({
      label: "N/A",
      fraction: 0,
    });
    expect(displayed.detail).toMatch(/N\/A · .+/u);
  }
  expect(show({ source: "harness" }).label).toBe("≈50%");
});

it("distinguishes no report, an explicit zero and partial coverage", () => {
  expect(displaySpend(null, "en")).toBe("—");
  expect(displaySpend({ value: 0, coverage: "complete" }, "en")).toBe("0");
  expect(displaySpend({ value: 0, coverage: "partial" }, "zh")).toBe(
    "0 (部分)",
  );
});

it("abbreviates context usage with K/M/B, omits last-checked timestamps, and requires a run id for live readings", () => {
  const { runId: _runId, ...older } = sample;
  const use = { ...older, used: 19_010 };
  const restored = displayContext(
    { ...use, observation: "last-observed" },
    "a",
    "zh",
  );
  expect(restored.shortLabel).toBe("15%");
  expect(restored.label).toBe("15%");
  expect(restored.detail).toBe("15% · 19.0K / 128.0K tokens");
  expect(restored.detail).not.toContain("上次查询");
  expect(restored.detail).not.toContain("Last checked");
  expect(displayContext({ ...use, observation: "live" }, "a", "zh").label).toBe(
    "N/A",
  );
  expect(
    displayContext({ ...sample, used: 512, window: 2_000_000 }, "a", "en")
      .detail,
  ).toBe("0% · 512 / 2.0M tokens");
});
