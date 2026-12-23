import { describe, expect, it } from "vitest";
import { filterQuickMessages, type QuickMessageView } from "../src/index";

const sample: QuickMessageView[] = [
  {
    id: "qm-1",
    title: "Code review",
    content: "Please review this diff for correctness and edge cases.",
    position: 0,
    createdAt: 1000,
    updatedAt: 1000,
  },
  {
    id: "qm-2",
    title: "继续推进",
    content: "请继续执行剩余步骤，完成后运行定向测试。",
    position: 1,
    createdAt: 2000,
    updatedAt: 2000,
  },
  {
    id: "qm-3",
    title: "Summarize status",
    content: "Give a concise review of progress, blockers, and next steps.",
    position: 2,
    createdAt: 3000,
    updatedAt: 3000,
  },
];

describe("filterQuickMessages", () => {
  it("preserves user order for empty or whitespace queries", () => {
    expect(filterQuickMessages(sample, "").map((item) => item.id)).toEqual([
      "qm-1",
      "qm-2",
      "qm-3",
    ]);
    expect(filterQuickMessages(sample, "   ").map((item) => item.id)).toEqual([
      "qm-1",
      "qm-2",
      "qm-3",
    ]);
  });

  it("ranks title matches ahead of body-only matches", () => {
    expect(
      filterQuickMessages(sample, "review").map((item) => item.id),
    ).toEqual(["qm-1", "qm-3"]);
  });

  it("matches multi-term queries across title and body case-insensitively", () => {
    expect(
      filterQuickMessages(sample, "SUMMARIZE blockers").map((item) => item.id),
    ).toEqual(["qm-3"]);
    expect(
      filterQuickMessages(sample, "继续 测试").map((item) => item.id),
    ).toEqual(["qm-2"]);
  });

  it("returns empty when no entry matches all terms", () => {
    expect(filterQuickMessages(sample, "nonexistent")).toEqual([]);
  });
});
