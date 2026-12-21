import { expect, test } from "nsh/test";
import {
  abbreviatePath,
  closeCenterTab,
  createCenterTabsController,
  fileTabLabel,
  joinDisplayPath,
  MAIN_TAB_ID,
  neighborTabId,
  terminalTabLabel,
  upsertFileTab,
  upsertSessionTab,
  upsertTerminalTab,
} from "../src/pages/chat/center-tabs-state";
import { replyFileReferences } from "../src/pages/chat/workspace-links";

test("upsertFileTab deduplicates identical (target, path) and allows distinct files", () => {
  const target = { taskId: "t1", directoryId: "d1" };
  const first = upsertFileTab([], {
    target,
    path: "package.json",
    rootPath: "/Users/alice/test/Setsuna",
  });
  expect(first.tabs).toHaveLength(1);
  expect(first.existed).toBe(false);

  const second = upsertFileTab(first.tabs, {
    target,
    path: "src/login.ts",
    rootPath: "/Users/alice/test/Setsuna",
    mode: "diff",
  });
  expect(second.tabs).toHaveLength(2);
  expect(second.activeId).toBe(second.tabs[1]!.id);

  // Reopening package.json focuses the existing tab instead of duplicating.
  const again = upsertFileTab(second.tabs, {
    target: { directoryId: "d1", taskId: "t1" },
    path: "package.json",
    line: 12,
  });
  expect(again.tabs).toHaveLength(2);
  expect(again.existed).toBe(true);
  expect(again.activeId).toBe(first.tabs[0]!.id);
  expect(again.tabs[0]!.kind === "file" && again.tabs[0]!.line).toBe(12);
});

test("upsertTerminalTab and upsertSessionTab deduplicate by id and permit multiples", () => {
  const target = { taskId: "t1" };
  const t1 = upsertTerminalTab([], {
    target,
    terminalId: "term-1",
    rootPath: "/home/dev/work/app",
    number: 1,
  });
  const t2 = upsertTerminalTab(t1.tabs, {
    target,
    terminalId: "term-2",
    rootPath: "/home/dev/work/app",
    number: 2,
  });
  const t1Again = upsertTerminalTab(t2.tabs, {
    target,
    terminalId: "term-1",
    number: 1,
  });
  expect(t1Again.tabs).toHaveLength(2);
  expect(t1Again.existed).toBe(true);
  expect(t1Again.activeId).toBe(t1.activeId);

  const s1 = upsertSessionTab(t1Again.tabs, {
    conversationId: "conv-1",
    taskId: "t1",
    directoryId: "d1",
    machineId: "m1",
    agentId: "a1",
    name: "Temp 1",
    createdAt: 1,
    updatedAt: 1,
    number: 1,
  });
  const s2 = upsertSessionTab(s1.tabs, {
    conversationId: "conv-2",
    taskId: "t1",
    directoryId: "d1",
    machineId: "m1",
    agentId: "a1",
    name: "Temp 2",
    createdAt: 2,
    updatedAt: 2,
    number: 2,
  });
  expect(s2.tabs).toHaveLength(4);
});

test("closeCenterTab never closes main and picks right neighbor, then left, then main", () => {
  const target = { taskId: "t1" };
  const a = upsertFileTab([], { target, path: "a.ts" });
  const b = upsertFileTab(a.tabs, { target, path: "b.ts" });
  const c = upsertFileTab(b.tabs, { target, path: "c.ts" });

  // Main cannot be closed.
  const keepMain = closeCenterTab(c.tabs, MAIN_TAB_ID, MAIN_TAB_ID);
  expect(keepMain.tabs).toHaveLength(3);
  expect(keepMain.activeId).toBe(MAIN_TAB_ID);

  // Closing middle active tab selects right neighbor (c).
  expect(neighborTabId(c.tabs, b.activeId)).toBe(c.activeId);
  const afterB = closeCenterTab(c.tabs, b.activeId, b.activeId);
  expect(afterB.activeId).toBe(c.activeId);

  // Closing rightmost active tab selects left neighbor (a).
  const afterC = closeCenterTab(afterB.tabs, c.activeId, c.activeId);
  expect(afterC.activeId).toBe(a.activeId);

  // Closing last tab returns to main.
  const afterA = closeCenterTab(afterC.tabs, a.activeId, a.activeId);
  expect(afterA.tabs).toHaveLength(0);
  expect(afterA.activeId).toBe(MAIN_TAB_ID);
});

test("path abbreviation, label disambiguation, and task scope isolation", () => {
  expect(abbreviatePath("/Users/alice/test/Setsuna")).toBe("~/test/Setsuna");
  expect(abbreviatePath("/home/dev/project")).toBe("~/project");
  expect(
    joinDisplayPath("/Users/alice/test/Setsuna/", "apps/host/package.json"),
  ).toBe("/Users/alice/test/Setsuna/apps/host/package.json");

  const host = {};
  const taskA = createCenterTabsController(host, "task:A");
  const taskB = createCenterTabsController(host, "task:B");
  taskA.openFile({ target: { taskId: "A" }, path: "apps/host/package.json" });
  taskA.openFile({ target: { taskId: "A" }, path: "apps/client/package.json" });
  taskA.openTerminal({
    target: { taskId: "A" },
    terminalId: "term-a1",
    rootPath: "/Users/alice/test/Setsuna",
  });
  taskA.openTerminal({
    target: { taskId: "A" },
    terminalId: "term-a2",
    rootPath: "/Users/alice/test/Setsuna",
  });

  // Duplicate file basenames show full relative path; duplicate terminal paths add number suffix.
  const tabsA = taskA.tabs();
  expect(fileTabLabel(tabsA[0] as never, tabsA)).toBe("apps/host/package.json");
  expect(fileTabLabel(tabsA[1] as never, tabsA)).toBe(
    "apps/client/package.json",
  );
  expect(terminalTabLabel(tabsA[2] as never, tabsA, "Terminal 1")).toBe(
    "~/test/Setsuna · 1",
  );
  expect(terminalTabLabel(tabsA[3] as never, tabsA, "Terminal 2")).toBe(
    "~/test/Setsuna · 2",
  );

  // Task B stays completely isolated from Task A.
  expect(taskB.tabs()).toHaveLength(0);
  expect(taskB.activeId()).toBe(MAIN_TAB_ID);
});

test("replyFileReferences extracts links and inline paths while skipping code fences and web URLs", () => {
  const refs = replyFileReferences(
    [
      "Check [pkg](apps/host/package.json#L4) and `src/login.ts:12`.",
      "Also README.md and [Docs](https://example.org/docs).",
      "```ts",
      "src/ignored.ts",
      "```",
    ].join("\n"),
  );
  expect(refs).toEqual([
    { path: "apps/host/package.json", line: 4 },
    { path: "src/login.ts", line: 12 },
    { path: "README.md" },
  ]);
});
