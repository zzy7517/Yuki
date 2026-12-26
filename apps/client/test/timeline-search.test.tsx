import type { MessageView } from "@yuki/client-contracts";
import type { TextViewDocument } from "nsh/base";
import { expect, test } from "nsh/test";
import {
  findMatchRanges,
  hasSearchMatch,
  highlightTextViewDocument,
  preserveActiveHitIndex,
  searchTimelineRows,
  stepSearchIndex,
} from "../src/pages/chat/timeline-search";
import {
  enterCodeEditorFocus,
  isCodeEditorFocused,
  leaveCodeEditorFocus,
} from "../src/ui/behaviors/code-editor-scope";

function message(
  id: string,
  text: string,
  author: "user" | "agent" = "agent",
): MessageView {
  return {
    id,
    conversationId: "conv-1",
    seq: 1,
    kind: "message",
    author,
    agentId: author === "agent" ? "ada" : null,
    text,
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: {},
    createdAt: 1000,
    updatedAt: 1000,
  };
}

test("findMatchRanges matches English, Chinese, and mixed identifiers case-insensitively", () => {
  expect(findMatchRanges("Hello world, HELLO again", "hello")).toEqual([
    { start: 0, end: 5 },
    { start: 13, end: 18 },
  ]);
  expect(findMatchRanges("请检查临时专注模式和专注状态", "专注")).toEqual([
    { start: 5, end: 7 },
    { start: 10, end: 12 },
  ]);
  expect(findMatchRanges("queuedEditLease_v1", "editLease")).toEqual([
    { start: 6, end: 15 },
  ]);
  expect(findMatchRanges("anything", "   ")).toEqual([]);
  expect(hasSearchMatch("测试搜索词", "搜索")).toBe(true);
  expect(hasSearchMatch("测试搜索词", "缺失")).toBe(false);
});

test("searchTimelineRows indexes visible rows and folded additions in timeline order", () => {
  const rows = [
    message("m1", "First alpha message", "user"),
    message("m2", "Second reply with Alpha and ALPHA"),
    message("m3", "Unrelated row"),
  ];
  const additions = new Map<string, MessageView[]>([
    ["m3", [message("m3-add", "Steered alpha insert", "user")]],
  ]);

  const result = searchTimelineRows(rows, "alpha", { additions });
  expect(result.hits).toEqual([
    { messageId: "m1", rowIndex: 0, occurrenceInRow: 0, totalInRow: 1 },
    { messageId: "m2", rowIndex: 1, occurrenceInRow: 0, totalInRow: 2 },
    { messageId: "m2", rowIndex: 1, occurrenceInRow: 1, totalInRow: 2 },
    { messageId: "m3", rowIndex: 2, occurrenceInRow: 0, totalInRow: 1 },
  ]);
  expect(result.byRow.get("m1")).toBe(1);
  expect(result.byRow.get("m2")).toBe(2);
  expect(result.byRow.get("m3")).toBe(1);
});

test("stepSearchIndex wraps around cleanly in both directions", () => {
  expect(stepSearchIndex(0, 3, 1)).toBe(1);
  expect(stepSearchIndex(2, 3, 1)).toBe(0);
  expect(stepSearchIndex(0, 3, -1)).toBe(2);
  expect(stepSearchIndex(-1, 3, 1)).toBe(0);
  expect(stepSearchIndex(-1, 3, -1)).toBe(2);
  expect(stepSearchIndex(0, 0, 1)).toBe(-1);
});

test("preserveActiveHitIndex retains the same hit across row updates", () => {
  const hits = [
    { messageId: "m0", rowIndex: 0, occurrenceInRow: 0, totalInRow: 1 },
    { messageId: "m2", rowIndex: 2, occurrenceInRow: 0, totalInRow: 2 },
    { messageId: "m2", rowIndex: 2, occurrenceInRow: 1, totalInRow: 2 },
  ];
  expect(
    preserveActiveHitIndex(hits, { messageId: "m2", occurrenceInRow: 1 }),
  ).toBe(2);
  expect(
    preserveActiveHitIndex(hits, { messageId: "m2", occurrenceInRow: 5 }),
  ).toBe(1);
  expect(
    preserveActiveHitIndex(hits, { messageId: "gone", occurrenceInRow: 0 }),
  ).toBe(0);
  expect(
    preserveActiveHitIndex([], { messageId: "m2", occurrenceInRow: 0 }),
  ).toBe(-1);
});

test("highlightTextViewDocument wraps matched spans in highlight inline nodes", () => {
  const doc: TextViewDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "Check Zen mode and zen layout" }],
      },
    ],
  };
  const highlighted = highlightTextViewDocument(doc, "zen");
  expect(highlighted.blocks[0]).toEqual({
    type: "paragraph",
    content: [
      { type: "text", text: "Check " },
      { type: "highlight", content: [{ type: "text", text: "Zen" }] },
      { type: "text", text: " mode and " },
      { type: "highlight", content: [{ type: "text", text: "zen" }] },
      { type: "text", text: " layout" },
    ],
  });
});

test("code editor focus scope ref-counts cleanly without going negative", () => {
  expect(isCodeEditorFocused()).toBe(false);
  enterCodeEditorFocus();
  expect(isCodeEditorFocused()).toBe(true);
  enterCodeEditorFocus();
  leaveCodeEditorFocus();
  expect(isCodeEditorFocused()).toBe(true);
  leaveCodeEditorFocus();
  expect(isCodeEditorFocused()).toBe(false);
  leaveCodeEditorFocus();
  expect(isCodeEditorFocused()).toBe(false);
});
