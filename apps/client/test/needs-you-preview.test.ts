import { expect, test } from "nsh/test";
import {
  resolveNeedSelection,
  splitNeedOrigin,
  stripMarkdownPreview,
} from "../src/pages/chat/needs-you-preview";

test("stripMarkdownPreview removes Markdown syntax while preserving readable text and snake_case identifiers", () => {
  const md = [
    "## 改动摘要 ##",
    "",
    "- 修复了 `login_callback` 中的 **空指针** 问题与 *重复提交*",
    "- [x] 补充 `use_needs_you` 与 __回归测试__ 和 ~~旧逻辑~~",
    "> 参考 [设计文档](https://example.com/design) 与 ![流程图](diagram.png)",
    "",
    "| 项目 | 状态 |",
    "| :--- | ---: |",
    "| client | passed |",
    "",
    "---",
    "",
    "```ts",
    "const total = count_items(list);",
    "```",
  ].join("\n");

  const preview = stripMarkdownPreview(md);
  expect(preview).not.toContain("##");
  expect(preview).not.toContain("**");
  expect(preview).not.toContain("```");
  expect(preview).not.toContain("~~~");
  expect(preview).not.toContain("---");
  expect(preview).not.toContain("[x]");
  expect(preview).not.toContain("](https://");
  expect(preview).toContain("改动摘要");
  expect(preview).toContain("login_callback");
  expect(preview).toContain("use_needs_you");
  expect(preview).toContain("空指针");
  expect(preview).toContain("重复提交");
  expect(preview).toContain("回归测试");
  expect(preview).toContain("旧逻辑");
  expect(preview).toContain("设计文档");
  expect(preview).toContain("流程图");
  expect(preview).toContain("client · passed");
  expect(preview).toContain("const total = count_items(list);");
});

test("stripMarkdownPreview handles empty input, escapes, autolinks, and reference links", () => {
  expect(stripMarkdownPreview("")).toBe("");
  expect(stripMarkdownPreview("   \n\n  ")).toBe("");
  expect(
    stripMarkdownPreview(
      String.raw`Visit <https://yuki.dev> or [guide][1] with \*literal\* _italic_ text`,
    ),
  ).toBe("Visit https://yuki.dev or guide with *literal* italic text");
});

test("splitNeedOrigin separates project context from task subject", () => {
  expect(splitNeedOrigin("Setsuna · #415 重构待我处理")).toEqual({
    source: "Setsuna",
    subject: "#415 重构待我处理",
  });
  expect(splitNeedOrigin("telegram · 客服机器人")).toEqual({
    source: "telegram",
    subject: "客服机器人",
  });
  expect(splitNeedOrigin("Setsuna")).toEqual({
    source: "Setsuna",
    subject: "",
  });
});

test("resolveNeedSelection retains focused item across updates and clamps slot on removal", () => {
  expect(resolveNeedSelection([], undefined, 0)).toEqual({
    id: undefined,
    index: -1,
  });

  // Defaults to fallback index when no item was explicitly chosen.
  expect(resolveNeedSelection(["a", "b", "c"], undefined, 0)).toEqual({
    id: "a",
    index: 0,
  });

  // Keeps the chosen item even when a new item arrives ahead of it.
  expect(resolveNeedSelection(["new", "a", "b", "c"], "b", 1)).toEqual({
    id: "b",
    index: 2,
  });

  // Retains list slot when the chosen item is resolved and removed.
  expect(resolveNeedSelection(["a", "c"], "b", 1)).toEqual({
    id: "c",
    index: 1,
  });

  // Clamps to the final remaining item when the tail item is removed.
  expect(resolveNeedSelection(["a"], "c", 2)).toEqual({
    id: "a",
    index: 0,
  });

  // Clamps negative fallback index safely.
  expect(resolveNeedSelection(["a", "b"], "missing", -3)).toEqual({
    id: "a",
    index: 0,
  });
});
