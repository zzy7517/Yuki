import { expectPresent } from "../../../test/expect-present";
import type { WorkspaceBrowserInfo } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  browserTabId,
  browserTabLabel,
  changesTabId,
  changesTabLabel,
  closeCenterTab,
  createCenterTabsController,
  fileTabLabel,
  joinDisplayPath,
  MAIN_TAB_ID,
  neighborTabId,
  subagentTabLabel,
  upsertBrowserTab,
  upsertChangesTab,
  upsertFileTab,
  upsertSessionTab,
  upsertSubagentTab,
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
  expect(second.activeId).toBe(expectPresent(second.tabs[1]).id);

  // Reopening package.json focuses the existing tab instead of duplicating.
  const again = upsertFileTab(second.tabs, {
    target: { directoryId: "d1", taskId: "t1" },
    path: "package.json",
    line: 12,
  });
  expect(again.tabs).toHaveLength(2);
  expect(again.existed).toBe(true);
  expect(again.activeId).toBe(expectPresent(first.tabs[0]).id);
  const reopened = expectPresent(again.tabs[0]);
  expect(reopened.kind === "file" && reopened.line).toBe(12);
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
  expect(
    joinDisplayPath("/Users/alice/test/Setsuna/", "apps/host/package.json"),
  ).toBe("/Users/alice/test/Setsuna/apps/host/package.json");

  const host = {
    call: async (): Promise<never> => {
      throw new Error("Unexpected host call");
    },
  };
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

  // Duplicate file basenames show full relative path; terminals sharing a root have distinct numbers.
  const tabsA = taskA.tabs();
  expect(fileTabLabel(tabsA[0] as never, tabsA)).toBe("apps/host/package.json");
  expect(fileTabLabel(tabsA[1] as never, tabsA)).toBe(
    "apps/client/package.json",
  );
  expect(
    tabsA.slice(2).map((tab) => tab.kind === "terminal" && tab.number),
  ).toEqual([1, 2]);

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

test("linked PR tabs resume by set, distinguish equal-sized selections and leave workspace reviews intact", () => {
  const target = { taskId: "t1", directoryId: "d1" };
  const api = "https://github.com/team/api/pull/1";
  const web = "https://github.com/team/web/pull/1";
  const docs = "https://gitlab.com/team/docs/-/merge_requests/1";
  const local = upsertChangesTab([], { target, guided: true });
  const one = upsertChangesTab(local.tabs, {
    target,
    pullRequests: [api, web],
  });
  const review = expectPresent(one.tabs[1]);
  expect(review.kind === "changes" && review.review?.().phase).toBe("pending");
  const two = upsertChangesTab(one.tabs, {
    target,
    pullRequests: [api, docs],
  });
  const resumed = upsertChangesTab(two.tabs, {
    target,
    pullRequests: [web, api],
  });
  expect(resumed.activeId).toBe(one.activeId);
  expect(resumed.tabs).toHaveLength(3);
  expect(resumed.tabs[0]).toBe(local.tabs[0]);
  expect(resumed.tabs[1]).toBe(one.tabs[1]);
  const titles = resumed.tabs.map((tab) =>
    tab.kind === "changes" ? changesTabLabel(tab, resumed.tabs) : "",
  );
  expect(titles[1]).toContain("team/web#1");
  expect(titles[2]).toContain("team/docs!1");
});

test("discovering a checkout path updates only local comparisons", () => {
  const controller = createCenterTabsController(
    {
      call: async (): Promise<never> => {
        throw new Error("Unexpected host call");
      },
    },
    "task:checkout",
  );
  const target = { taskId: "checkout" };
  controller.openChanges({
    target,
    pullRequests: ["https://github.com/team/api/pull/12"],
  });
  controller.openChanges({ target });
  const linked = expectPresent(controller.tabs()[0]);
  controller.rememberRootPath(target, "/repo");
  expect(controller.tabs()[0]).toBe(linked);
  const local = expectPresent(controller.tabs()[1]);
  expect(
    local.kind === "changes" && !local.pullRequests && local.rootPath,
  ).toBe("/repo");
});

test("upsertChangesTab deduplicates per (target, working/committed), disambiguates repo labels, and refreshes", () => {
  const web = { taskId: "t1", directoryId: "d1" };
  const api = { taskId: "t1", directoryId: "d2" };

  const working = upsertChangesTab([], {
    target: web,
    rootPath: "/repo/web",
    repoLabel: "web",
  });
  expect(working.tabs).toHaveLength(1);
  expect(working.existed).toBe(false);
  expect(working.activeId).toBe(changesTabId(web, false));

  // Reopening uncommitted for the same target reuses the tab and bumps refreshSeq.
  const workingAgain = upsertChangesTab(working.tabs, {
    target: { directoryId: "d1", taskId: "t1" },
    repoLabel: "web",
  });
  expect(workingAgain.tabs).toHaveLength(1);
  expect(workingAgain.existed).toBe(true);
  const reopened = expectPresent(workingAgain.tabs[0]);
  expect(
    reopened.kind === "changes" &&
      !reopened.pullRequests &&
      reopened.refreshSeq,
  ).toBe(2);

  // Committed comparison for the same target opens a separate tab.
  const committed = upsertChangesTab(workingAgain.tabs, {
    target: web,
    committed: "snap-1",
    baseline: "origin/main",
    repoLabel: "web",
  });
  expect(committed.tabs).toHaveLength(2);
  expect(committed.activeId).toBe(changesTabId(web, true));

  // Changing baseline/snapshot updates the existing committed tab in place.
  const committedUpdated = upsertChangesTab(committed.tabs, {
    target: web,
    committed: "snap-2",
    baseline: "origin/dev",
    repoLabel: "web",
  });
  expect(committedUpdated.tabs).toHaveLength(2);
  expect(committedUpdated.existed).toBe(true);
  const committedTab = expectPresent(committedUpdated.tabs[1]);
  expect(
    committedTab.kind === "changes" &&
      !committedTab.pullRequests &&
      committedTab.baseline,
  ).toBe("origin/dev");
  expect(
    committedTab.kind === "changes" &&
      !committedTab.pullRequests &&
      committedTab.committed,
  ).toBe("snap-2");

  // A second repo's uncommitted tab disambiguates both labels by repoLabel.
  const otherRepo = upsertChangesTab(committedUpdated.tabs, {
    target: api,
    repoLabel: "api",
  });
  expect(otherRepo.tabs).toHaveLength(3);
  expect(changesTabLabel(otherRepo.tabs[0] as never, otherRepo.tabs)).toContain(
    "web",
  );
  expect(changesTabLabel(otherRepo.tabs[2] as never, otherRepo.tabs)).toContain(
    "api",
  );
  expect(
    changesTabLabel(otherRepo.tabs[1] as never, otherRepo.tabs),
  ).not.toContain("web");

  // Controller refreshActive dispatches to an active changes tab for the matching target.
  const host = {
    call: async (): Promise<never> => {
      throw new Error("Unexpected host call");
    },
  };
  const controller = createCenterTabsController(host, "task:changes-test");
  const id = controller.openChanges({ target: web, repoLabel: "web" });
  let refreshed = 0;
  controller.hooks.refreshFile.set(id, () => {
    refreshed += 1;
  });
  controller.actions.refreshActive(web);
  controller.actions.refreshActive(api);
  expect(refreshed).toBe(1);
});

test("upsertSubagentTab deduplicates by (sessionId, childKey) and disambiguates duplicate names", () => {
  const first = upsertSubagentTab([], {
    sessionId: "sess-1",
    childKey: "child-1",
    name: "Explore",
    taskId: "t1",
    number: 1,
  });
  expect(first.tabs).toHaveLength(1);
  expect(first.existed).toBe(false);
  expect(subagentTabLabel(first.tabs[0] as never, first.tabs)).toBe("Explore");

  // Second concurrent subagent with the exact same name gets #1 / #2 disambiguation.
  const second = upsertSubagentTab(first.tabs, {
    sessionId: "sess-1",
    childKey: "child-2",
    name: "Explore",
    taskId: "t1",
    number: 2,
  });
  expect(second.tabs).toHaveLength(2);
  expect(subagentTabLabel(second.tabs[0] as never, second.tabs)).toBe(
    "Explore #1",
  );
  expect(subagentTabLabel(second.tabs[1] as never, second.tabs)).toBe(
    "Explore #2",
  );

  // Reopening child-1 deduplicates and focuses it instead of opening a third tab.
  const again = upsertSubagentTab(second.tabs, {
    sessionId: "sess-1",
    childKey: "child-1",
    name: "Explore",
    taskId: "t1",
    number: 1,
  });
  expect(again.tabs).toHaveLength(2);
  expect(again.existed).toBe(true);
  expect(again.activeId).toBe(first.activeId);

  // Closing child-2 reverts child-1 back to plain name; closing child-1 returns to main.
  const afterClose2 = closeCenterTab(
    again.tabs,
    second.activeId,
    second.activeId,
  );
  expect(afterClose2.tabs).toHaveLength(1);
  expect(subagentTabLabel(afterClose2.tabs[0] as never, afterClose2.tabs)).toBe(
    "Explore",
  );
  const afterClose1 = closeCenterTab(
    afterClose2.tabs,
    first.activeId,
    first.activeId,
  );
  expect(afterClose1.tabs).toHaveLength(0);
  expect(afterClose1.activeId).toBe(MAIN_TAB_ID);
});

test("upsertBrowserTab and controller browser lifecycle deduplicate, track live state, and close cleanly", async () => {
  const makeBrowser = (
    browserId: string,
    title: string,
    url: string,
  ): WorkspaceBrowserInfo => ({
    browserId,
    nodeId: "host:dev",
    nodeKind: "host",
    nodeLabel: "dev",
    mode: "managed",
    profile: { kind: "named", name: "default" },
    open: true,
    startedAt: 1,
    url,
    title,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    consoleErrorCount: 0,
    viewport: { width: 1280, height: 800, dpr: 1 },
    viewerCount: 0,
    updatedAt: 1,
    control: "idle",
    secretTaint: false,
  });

  const target = { taskId: "t1" };
  const b1 = makeBrowser("br-1", "Docs", "https://example.com/docs");
  const b2 = makeBrowser("br-2", "", "http://localhost:3000");

  const first = upsertBrowserTab([], { target, browser: b1, number: 1 });
  expect(first.tabs).toHaveLength(1);
  expect(first.activeId).toBe(browserTabId("br-1"));
  expect(first.existed).toBe(false);

  const second = upsertBrowserTab(first.tabs, {
    target,
    browser: b2,
    number: 2,
  });
  expect(second.tabs).toHaveLength(2);
  expect(browserTabLabel(second.tabs[1] as never)).toBe("localhost:3000");

  const dup = upsertBrowserTab(second.tabs, { target, browser: b1, number: 1 });
  expect(dup.tabs).toHaveLength(2);
  expect(dup.existed).toBe(true);
  expect(dup.activeId).toBe(first.activeId);

  const closedCalls: string[] = [];
  const host = {
    call: async (t: string, a: string, args?: unknown): Promise<never> => {
      closedCalls.push(
        `${t}.${a} ${(args as { browserId?: string } | undefined)?.browserId ?? ""}`,
      );
      return { closed: true } as never;
    },
  };
  const controller = createCenterTabsController(host, "task:browser-test");
  const id1 = controller.openBrowser({ target, browser: b1 });
  expect(controller.browserState(id1)?.title).toBe("Docs");

  // Updating reactive browserState updates title without remounting/replacing tabs.
  const tabsRefBefore = controller.tabs();
  controller.setBrowserState(id1, {
    ...b1,
    title: "Updated Docs",
    url: "https://example.com/updated",
  });
  expect(controller.tabs()).toBe(tabsRefBefore);
  expect(
    browserTabLabel(
      controller.tabs()[0] as never,
      controller.browserState(id1),
    ),
  ).toBe("Updated Docs");

  // Closing an open browser tab invokes taskWorkspace.browserClose and removes the tab.
  await controller.closeBrowser(controller.tabs()[0] as never);
  expect(closedCalls).toEqual(["taskWorkspace.browserClose br-1"]);
  expect(controller.tabs()).toHaveLength(0);
  expect(controller.activeId()).toBe(MAIN_TAB_ID);
});
