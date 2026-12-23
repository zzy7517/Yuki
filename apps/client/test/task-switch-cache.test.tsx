import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/task-switch-cache.tsx";

type App = Awaited<ReturnType<typeof open>>;

const logItems = (app: App, prefix: string): string[] => {
  const line = app.texts().find((text) => text.startsWith(`${prefix}|`)) ?? "";
  return line
    ? line
        .slice(prefix.length + 1)
        .split("|")
        .filter(Boolean)
    : [];
};

test("switching across 6 tasks retains tasks.<id> and conversations.<id> without re-subscribing, evicts LRU beyond 12, and isolates across Wire rebuilds", async () => {
  const app = await open(fixture, {
    width: 1200,
    height: 800,
    locale: "en-US",
    storage: { scenario: "retention" },
  });

  // Initial task t1 loads both task detail and execution conversation.
  await app.waitFor("text:task:t1:Title t1 (http://host-a.invalid)");
  await app.waitFor("text:chat:c1:Body c1 (http://host-a.invalid)");

  // Switch sequentially through t2..t6 (6 tasks total, exceeding the old 4-conversation cap).
  for (let n = 2; n <= 6; n++) {
    await app.press("label:Next task");
    await app.waitFor(`text:task:t${n}:Title t${n} (http://host-a.invalid)`);
    await app.waitFor(`text:chat:c${n}:Body c${n} (http://host-a.invalid)`);
  }

  // Neither tasks.* nor conversations.* for t1..t6 should have been unsubscribed.
  const afterSix = logItems(app, "LOG");
  expect(afterSix.filter((entry) => entry.startsWith("unsub:"))).toEqual([]);

  // Hold any new subscribe replies, clear log, and switch back to t1:
  // t1 and c1 must render immediately from retained subscriptions with zero new subscribe RTT.
  await app.press("label:Toggle hold sub");
  await app.press("label:Clear log");
  await app.press("label:Go t1");
  await app.waitFor("text:task:t1:Title t1 (http://host-a.invalid)");
  await app.waitFor("text:chat:c1:Body c1 (http://host-a.invalid)");
  expect(app.shows("text:loading:task:t1")).toBe(false);
  expect(app.shows("text:loading:chat:c1")).toBe(false);
  expect(logItems(app, "LOG")).toEqual([]);

  // Revisit t2 as well so t2 is more recent than t1 when we push past the 12-item LRU cap.
  await app.press("label:Go t2");
  await app.waitFor("text:task:t2:Title t2 (http://host-a.invalid)");
  await app.waitFor("text:chat:c2:Body c2 (http://host-a.invalid)");

  // Release subscribe holding and jump from t6 through t13 (13 distinct tasks left after visiting).
  await app.press("label:Toggle hold sub");
  await app.press("label:Go t6");
  await app.waitFor("text:task:t6:Title t6 (http://host-a.invalid)");
  for (let n = 7; n <= 13; n++) {
    await app.press("label:Next task");
    await app.waitFor(`text:task:t${n}:Title t${n} (http://host-a.invalid)`);
    await app.waitFor(`text:chat:c${n}:Body c${n} (http://host-a.invalid)`);
  }
  // Leave t13 so 13 tasks are in the release history (12 kept, 1 evicted).
  await app.press("label:Next task");
  await app.waitFor("text:task:t14:Title t14 (http://host-a.invalid)");

  // t3/c3 was the oldest unvisited task (t1 and t2 were revisited after t3), so t3/c3 is evicted while t1/c1 and t2/c2 stay kept.
  const afterEvict = logItems(app, "LOG");
  expect(afterEvict).toContain("unsub:g1:tasks.t3");
  expect(afterEvict).toContain("unsub:g1:conversations.c3");
  expect(afterEvict).not.toContain("unsub:g1:tasks.t1");
  expect(afterEvict).not.toContain("unsub:g1:conversations.c1");
  expect(afterEvict).not.toContain("unsub:g1:tasks.t2");
  expect(afterEvict).not.toContain("unsub:g1:conversations.c2");

  // Returning to t2 with subscribe held still renders immediately; returning to evicted t3 requires a new subscribe.
  await app.press("label:Toggle hold sub");
  await app.press("label:Clear log");
  await app.press("label:Go t2");
  await app.waitFor("text:task:t2:Title t2 (http://host-a.invalid)");
  await app.waitFor("text:chat:c2:Body c2 (http://host-a.invalid)");
  expect(
    logItems(app, "LOG").filter((entry) => entry.startsWith("sub:")),
  ).toEqual([]);

  await app.press("label:Go t3");
  await app.waitFor("text:loading:task:t3");
  expect(logItems(app, "LOG")).toContain("sub:g1:tasks.t3");
  await app.press("label:Release sub");
  await app.waitFor("text:task:t3:Title t3 (http://host-a.invalid)");
  await app.press("label:Release sub");
  await app.waitFor("text:chat:c3:Body c3 (http://host-a.invalid)");
  await app.press("label:Toggle hold sub");
  await app.press("label:Go t1");
  await app.waitFor("text:task:t1:Title t1 (http://host-a.invalid)");
  await app.waitFor("text:chat:c1:Body c1 (http://host-a.invalid)");

  // Multi-subscriber overlap + manual refresh(): when TaskPanel("t1") unmounts into keptReleases
  // while ExtraTaskWatcher("t1") remains the sole active follower, refresh() must drain the held
  // ref and force a real unsubscribe + re-subscribe.
  await app.press("label:Toggle extra watcher");
  await app.waitFor("text:extra:t1");
  await app.press("label:Go t2");
  await app.waitFor("text:task:t2:Title t2 (http://host-a.invalid)");
  await app.press("label:Clear log");
  await app.press("label:Refresh extra watcher");
  await app.waitUntil(() => logItems(app, "LOG").includes("sub:g1:tasks.t1"));
  expect(logItems(app, "LOG")).toContain("unsub:g1:tasks.t1");
  expect(logItems(app, "LOG")).toContain("sub:g1:tasks.t1");
  await app.press("label:Toggle extra watcher");
  await app.press("label:Go t1");
  await app.waitFor("text:task:t1:Title t1 (http://host-a.invalid)");

  // Switching to Host B rebuilds the Wire: no Host A kept targets are subscribed on Host B and no stale state leaks.
  await app.press("label:Clear log");
  await app.press("label:Switch host B");
  await app.waitFor("text:task:t1:Title t1 (http://host-b.invalid)");
  await app.waitFor("text:chat:c1:Body c1 (http://host-b.invalid)");
  const hostBLog = logItems(app, "LOG");
  expect(hostBLog.filter((entry) => entry.startsWith("sub:g2:"))).toEqual([
    "sub:g2:tasks.t1",
    "sub:g2:conversations.c1",
  ]);
  expect(app.shows("text:task:t1:Title t1 (http://host-a.invalid)")).toBe(
    false,
  );

  // In-place drop on the same Wire clears background kept targets so reconnect only re-subscribes active targets.
  await app.press("label:Go t2");
  await app.waitFor("text:task:t2:Title t2 (http://host-b.invalid)");
  await app.press("label:Clear log");
  await app.press("label:Drop in-place");
  await app.wait(600);
  await app.press("label:Greet current");
  await app.waitFor("text:task:t2:Title t2 (http://host-b.invalid)");
  const dropLog = logItems(app, "LOG");
  expect(dropLog.filter((entry) => entry.startsWith("sub:g3:"))).toEqual([
    "sub:g3:tasks.t2",
    "sub:g3:conversations.c2",
  ]);

  // Reconnecting with a rebuilt Wire (keepWorkspace) cleanly subscribes active target on generation 4.
  await app.press("label:Clear log");
  await app.press("label:Reconnect new wire");
  await app.waitFor("text:task:t2:Title t2 (http://host-b.invalid)");
  await app.waitFor("text:chat:c2:Body c2 (http://host-b.invalid)");
  const reconnectLog = logItems(app, "LOG");
  expect(reconnectLog.filter((entry) => entry.startsWith("sub:g4:"))).toEqual([
    "sub:g4:tasks.t2",
    "sub:g4:conversations.c2",
  ]);
});

test("workspace Files tab uses bounded SWR tree cache without loading flicker or redundant RPCs, and refreshes on mutations", async () => {
  const app = await open(fixture, {
    width: 1200,
    height: 800,
    locale: "en-US",
    storage: { scenario: "workspace-tree" },
  });

  // Cold mount of t1: 1 status + 1 tree.
  await app.waitFor("label:src/alpha.ts");
  expect(app.shows("label:README.md")).toBe(true);
  expect(logItems(app, "CALLS")).toEqual([
    "http://host-a.invalid:status:t1",
    "http://host-a.invalid:tree:t1",
  ]);

  // Switch to t2 and verify t2 loads cleanly.
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");

  // Hold t1's next tree RPC and switch back to t1:
  // Cached directory tree must appear immediately with zero loading state, while exactly 1 status + 1 tree run in background.
  await app.press("label:Set t1 tree v2");
  await app.press("label:Toggle hold tree");
  await app.press("label:Clear calls");
  await app.press("label:Task t1");
  await app.waitFor("label:src/alpha.ts");
  expect(app.shows("label:README.md")).toBe(true);
  expect(app.shows("text:Reading the workspace…")).toBe(false);
  await app.waitUntil(
    () =>
      logItems(app, "CALLS").filter(
        (c) => c === "http://host-a.invalid:tree:t1",
      ).length === 1,
  );
  expect(logItems(app, "CALLS")).toEqual([
    "http://host-a.invalid:status:t1",
    "http://host-a.invalid:tree:t1",
  ]);

  // Background SWR resolution silently updates the tree with the new file.
  await app.press("label:Resolve tree");
  await app.waitFor("label:src/gamma.ts");
  await app.press("label:Toggle hold tree");

  // Rapid switch A -> B -> A while t1's tree RPC is still in flight coalesces into a single RPC.
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Toggle hold tree");
  await app.press("label:Clear calls");
  await app.press("label:Task t1");
  await app.waitFor("label:src/gamma.ts");
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Task t1");
  await app.waitFor("label:src/gamma.ts");
  await app.wait(40);
  expect(
    logItems(app, "CALLS").filter((c) => c === "http://host-a.invalid:tree:t1")
      .length,
  ).toBe(1);
  await app.press("label:Resolve tree");
  await app.press("label:Toggle hold tree");

  // Folder collapse state in Files tab is preserved across task switches.
  await app.press("label:src/");
  await app.waitUntil(() => !app.shows("label:src/gamma.ts"));
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Task t1");
  await app.waitFor("label:README.md");
  expect(app.shows("label:src/gamma.ts")).toBe(false);
  await app.press("label:src/");
  await app.waitFor("label:src/gamma.ts");

  // Sibling skipInitialRead workspace state (e.g. CenterFileTabView) refreshing must NOT wipe treeCache.
  await app.press("label:Center refresh");
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Toggle hold tree");
  await app.press("label:Task t1");
  await app.waitFor("label:src/gamma.ts");
  expect(app.shows("text:Reading the workspace…")).toBe(false);
  await app.press("label:Resolve tree");
  await app.press("label:Toggle hold tree");

  // Workspace path change clears old cached tree and loads the new checkout's tree.
  await app.press("label:Move t1 path");
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Task t1");
  await app.waitFor("label:src/moved.ts");
  expect(app.shows("label:src/gamma.ts")).toBe(false);

  // Agent turn completion (workspaceActivitySignature change) auto-refreshes both status and tree.
  await app.press("label:Agent step");
  await app.waitFor("label:src/from-agent.ts");

  // Saving an edited file refreshes the file tree and updates the cached snapshot.
  await app.press("label:README.md");
  await app.waitFor("label:File contents");
  await app.type("label:File contents", " // edited");
  await app.waitFor("label:Save");
  await app.press("label:Save");
  await app.waitFor("id:workspace-back");
  await app.press("id:workspace-back");
  await app.waitFor("label:src/after-save.ts");

  // Commit supersedes any in-flight pre-commit tree read, refreshes the current Files tab, and repopulates treeCache.
  await app.press("label:Toggle hold tree");
  await app.press("label:Agent step");
  await app.wait(260);
  await app.type("label:Commit message", "Ship changes");
  await app.waitFor("id:workspace-commit");
  await app.press("id:workspace-commit");
  await app.waitUntil(() => !app.shows("id:workspace-commit"));
  // Resolve the stale pre-commit tree first: must be ignored.
  await app.press("label:Resolve oldest tree");
  await app.wait(50);
  expect(app.shows("label:src/from-agent.ts")).toBe(false);
  // Resolve the post-commit tree: current Files tab updates immediately and warms treeCache.
  await app.press("label:Resolve tree");
  await app.waitFor("label:src/after-commit.ts");
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Task t1");
  await app.waitFor("label:src/after-commit.ts");
  expect(app.shows("text:Reading the workspace…")).toBe(false);
  await app.press("label:Resolve tree");
  await app.press("label:Toggle hold tree");

  // Sync branch (outcome: synced) invalidates cache and refreshes Files tree.
  await app.press("label:Make t1 clean for sync");
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Task t1");
  await app.waitFor("label:src/after-commit.ts");
  await app.press("label:Changes");
  await app.waitFor("label:Rebase");
  await app.press("label:Rebase");
  await app.waitFor("label:Files");
  await app.press("label:Files");
  await app.waitFor("label:src/after-sync.ts");
  expect(app.shows("label:src/after-commit.ts")).toBe(false);

  // Switching comparison branch updates the displayed target.
  await app.press("label:Changes");
  await app.waitFor("label:Comparison branch");
  await app.press("label:Comparison branch");
  await app.waitFor("label:origin/release");
  await app.press("label:origin/release");
  await app.waitUntil(() =>
    logItems(app, "CALLS").includes("http://host-a.invalid:setComparison:t1"),
  );
  await app.press("label:Files");
  await app.waitFor("label:src/after-sync.ts");

  // Removing the workspace (no_workspace) evicts cached status and tree so restoring later never resurrects stale files.
  await app.press("label:Remove t1 workspace");
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Task t1");
  await app.waitUntil(() => !app.shows("label:src/after-sync.ts"));
  await app.press("label:Restore t1 workspace");
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Toggle hold tree");
  await app.press("label:Task t1");
  await app.waitFor("text:Reading the workspace…");
  expect(app.shows("label:src/after-sync.ts")).toBe(false);
  await app.press("label:Resolve tree");
  await app.waitFor("label:src/restored.ts");
  await app.press("label:Toggle hold tree");

  // Cross-host isolation: Host A's cached tree for t2 is never shown on Host B for t2.
  await app.press("label:Task t2");
  await app.waitFor("label:src/beta.ts");
  await app.press("label:Toggle hold tree");
  await app.press("label:Switch host B");
  await app.waitFor("text:Reading the workspace…");
  expect(app.shows("label:src/beta.ts")).toBe(false);
  await app.press("label:Resolve tree");
  await app.waitFor("label:src/host-b-only.ts");
  await app.press("label:Toggle hold tree");
});

test("workspace tree cache enforces 32-entry LRU bound", async () => {
  const app = await open(fixture, {
    width: 1200,
    height: 800,
    locale: "en-US",
    storage: { scenario: "workspace-tree" },
  });
  await app.waitFor("label:src/alpha.ts");

  // Visit lru-1 and lru-2, then revisit lru-2 so lru-1 is older than lru-2.
  await app.press("label:Next LRU task");
  await app.waitFor("label:src/lru-1.ts");
  await app.press("label:Next LRU task");
  await app.waitFor("label:src/lru-2.ts");
  await app.press("label:Go lru-1");
  await app.waitFor("label:src/lru-1.ts");
  await app.press("label:Go lru-2");
  await app.waitFor("label:src/lru-2.ts");

  // Visit lru-3 through lru-33 (32 newer entries after lru-1: lru-2..lru-33).
  for (let n = 3; n <= 33; n++) {
    await app.press("label:Next LRU task");
    await app.waitFor(`label:src/lru-${n}.ts`);
  }

  // Hold tree replies: lru-2 (within 32) renders immediately; lru-1 (evicted) falls back to loading.
  await app.press("label:Toggle hold tree");
  await app.press("label:Go lru-2");
  await app.waitFor("label:src/lru-2.ts");
  expect(app.shows("text:Reading the workspace…")).toBe(false);

  await app.press("label:Go lru-1");
  await app.waitFor("text:Reading the workspace…");
  expect(app.shows("label:src/lru-1.ts")).toBe(false);
  await app.press("label:Resolve tree");
  await app.waitFor("label:src/lru-1.ts");
});

test("workspace Files tree virtualizes 1500 expanded files instead of mounting every row", async () => {
  const app = await open(fixture, {
    width: 1200,
    height: 800,
    locale: "en-US",
    storage: { scenario: "workspace-tree" },
  });
  await app.waitFor("label:src/alpha.ts");

  const before = app.workCounts();
  await app.press("label:Load 1500 files");
  await app.waitFor("label:packages/");
  // Filtering matches all 1500 files and auto-expands every folder in the visible projection.
  await app.type("label:Filter files", "file-");
  await app.waitFor("label:packages/mod-00/file-00.ts");

  // Top rows are visible while far-off-screen rows remain unmounted by the virtualized List.
  expect(app.shows("label:packages/mod-00/file-00.ts")).toBe(true);
  expect(app.shows("label:packages/mod-01/file-00.ts")).toBe(false);
  expect(app.shows("label:packages/mod-29/file-49.ts")).toBe(false);
  const mounted = app.workCounts().mountItems - before.mountItems;
  expect(mounted).toBeLessThan(2500);
});
