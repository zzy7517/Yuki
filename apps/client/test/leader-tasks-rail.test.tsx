import { icon } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";

const fixture = "./fixtures/leader-tasks-rail.tsx";
const rail = "id:leader-tasks >> ";

const openRail = (
  options: {
    scenario?: "mixed" | "history-only" | "empty" | "alignment";
    controls?: boolean;
    width?: number;
    height?: number;
    colorScheme?: "dark" | "light";
    locale?: "zh-CN" | "en-US";
  } = {},
) =>
  open(fixture, {
    platform: "web",
    width: options.width ?? 390,
    height: options.height ?? 900,
    colorScheme: options.colorScheme ?? "dark",
    locale: options.locale ?? "zh-CN",
    reducedMotion: true,
    urlScheme: `yuki://fixture/?scenario=${options.scenario ?? "mixed"}&controls=${options.controls === true ? "1" : "0"}&scheme=${options.colorScheme ?? "dark"}`,
  });

test("slims topbar, unifies live status strip, groups tasks into inset containers, and merges collapsed footer", async () => {
  const app = await openRail({ controls: true });
  await app.waitFor("id:leader-tasks");

  // Topbar has only Tasks (with active count 12, never global 87) and Files, no duplicate SectionHeading.
  expect(app.shows("id:leader-panel-tabs >> label:任务")).toBe(true);
  expect(app.shows("id:leader-panel-tabs >> text:12")).toBe(true);
  expect(app.shows("id:leader-panel-tabs >> label:文件")).toBe(true);
  expect(app.shows("label:BTW")).toBe(false);
  expect(app.shows("text:本聊天任务 14")).toBe(false);
  expect(app.shows("text:87")).toBe(false);

  // Right-edge icon button opens global task overview.
  await app.press("label:打开任务总览");
  expect(app.shows("text:overview:1")).toBe(true);

  // Unified status strip agrees with the running & attention groups below (never says 没有在跑的).
  expect(app.shows("id:leader-status-running >> text:2 运行中")).toBe(true);
  expect(app.shows("id:leader-status-attention >> text:5 待处理")).toBe(true);
  expect(app.shows("id:group-status >> text:本聊天")).toBe(true);
  expect(app.shows("id:group-status >> text:没有在跑的")).toBe(false);

  // Three active grouped inset containers: 待我处理 5, 运行中 2, 队列与挂起 5.
  expect(app.shows("id:leader-tasks-group-attention >> text:待我处理")).toBe(
    true,
  );
  expect(app.shows("id:leader-tasks-group-attention >> text:5")).toBe(true);
  expect(app.shows("id:leader-tasks-group-running >> text:运行中")).toBe(true);
  expect(app.shows("id:leader-tasks-group-running >> text:2")).toBe(true);
  expect(app.shows("id:leader-tasks-group-queued >> text:队列与挂起")).toBe(
    true,
  );
  expect(app.shows("id:leader-tasks-group-queued >> text:5")).toBe(true);

  // Task groups stay on the quieter sidebar surface.
  const dark = palette("dark", "default");
  for (const id of ["attention", "running", "queued"] as const) {
    const boxStyle = app.viewStyle(`id:leader-tasks-box-${id}`);
    expect(boxStyle?.backgroundColor).toBe(`${dark.surface}ff`);
    expect(
      expectPresent(app.layout(`id:leader-tasks-box-${id}`)).width,
    ).toBeGreaterThan(200);
  }
  expect(
    app.spanStyle(
      "text:精简 Yuki Leader 右侧任务栏，优先展示待处理任务并折叠历史",
    ).color,
  ).toBe(`${dark.mutedInk}ff`);
  expect(
    app.spanStyle("text:在 dev 远端主机执行冷启动缓存命中基准测试").color,
  ).toBe(`${dark.muted}ff`);

  // Group vertical ordering: attention -> running -> queued.
  const runHeadY = expectPresent(app.layout("id:leader-tasks-group-running")).y;
  const queuedHeadY = expectPresent(
    app.layout("id:leader-tasks-group-queued"),
  ).y;
  for (const id of ["t-195", "t-197", "t-196", "t-192", "t-191"]) {
    expect(
      expectPresent(app.layout(`id:leader-task-row-${id}`)).y,
    ).toBeLessThan(runHeadY);
  }
  for (const id of ["t-198", "t-190"]) {
    const y = expectPresent(app.layout(`id:leader-task-row-${id}`)).y;
    expect(y).toBeGreaterThan(runHeadY);
    expect(y).toBeLessThan(queuedHeadY);
  }
  for (const id of ["t-189", "t-186", "t-188", "t-187", "t-185"]) {
    expect(
      expectPresent(app.layout(`id:leader-task-row-${id}`)).y,
    ).toBeGreaterThan(queuedHeadY);
  }

  // Left 16px linear status icons match exact task semantics.
  expect(app.shows("id:leader-task-state-question-t-195")).toBe(true);
  expect(app.shows("id:leader-task-state-review-t-197")).toBe(true);
  expect(app.shows("id:leader-task-state-review-t-196")).toBe(true);
  expect(app.shows("id:leader-task-state-failed-t-192")).toBe(true);
  expect(app.shows("id:leader-task-state-failed-t-191")).toBe(true);
  expect(app.shows("id:leader-task-state-running-t-198")).toBe(true);
  expect(app.shows("id:leader-task-state-running-t-190")).toBe(true);
  expect(app.shows("id:leader-task-state-queued-t-189")).toBe(true);
  expect(app.shows("id:leader-task-state-blocked-t-186")).toBe(true);
  expect(app.shows("id:leader-task-state-stopped-t-188")).toBe(true);
  expect(app.shows("id:leader-task-state-paused-t-187")).toBe(true);
  expect(app.shows("id:leader-task-state-queued-t-185")).toBe(true);

  // Secondary line carries concise status words and compact tabular time sits on line 1 right edge.
  expect(app.shows("id:leader-task-status-t-195 >> text:待回复")).toBe(true);
  expect(app.shows("id:leader-task-status-t-197 >> text:审核中")).toBe(true);
  expect(app.shows("id:leader-task-status-t-192 >> text:待决定")).toBe(true);
  expect(app.shows("id:leader-task-status-t-191 >> text:失败")).toBe(true);
  expect(app.shows("id:leader-task-status-t-190 >> text:启动中")).toBe(true);
  expect(app.shows("id:leader-task-status-t-189 >> text:排队中")).toBe(true);
  expect(app.shows("id:leader-task-status-t-188 >> text:已停止")).toBe(true);
  expect(app.shows("id:leader-task-status-t-187 >> text:已暂停")).toBe(true);
  expect(app.shows("id:leader-task-status-t-186 >> text:已阻塞")).toBe(true);
  expect(app.shows("id:leader-task-status-t-185 >> text:等前置")).toBe(true);

  expect(app.shows("id:leader-task-time-t-198 >> text:6m")).toBe(true);
  expect(app.shows("id:leader-task-time-t-190 >> text:<1m")).toBe(true);
  expect(app.shows("id:leader-task-time-t-197 >> text:2h")).toBe(true);
  expect(app.shows("id:leader-task-time-t-187 >> text:53m")).toBe(true);

  // Rows with and without a runtime mark share the exact same title left edge (16px left slot).
  const markedTitleX = expectPresent(
    app.layout(
      "id:leader-task-row-t-187 >> text:整理设计系统颜色 token 对比度校验基线",
    ),
  ).x;
  const unmarkedTitleX = expectPresent(
    app.layout(
      "id:leader-task-row-t-185 >> text:补充跨平台无头回归截图对照文档",
    ),
  ).x;
  expect(unmarkedTitleX).toBe(markedTitleX);

  // Runtime marks sit at 12px on the secondary line, not on the left edge.
  const claudeMark = expectPresent(
    app.layout("id:leader-task-runtime-t-197-claude"),
  );
  expect(claudeMark.width).toBe(icon.sm);
  expect(claudeMark.height).toBe(icon.sm);
  expect(claudeMark.x).toBeGreaterThan(markedTitleX);

  // History and archived are merged into one collapsed footer and expand together on click.
  expect(app.shows("id:leader-task-row-t-194")).toBe(false);
  expect(app.shows("id:leader-task-row-t-184")).toBe(false);
  expect(app.shows("id:leader-task-row-t-170")).toBe(false);
  expect(app.shows("id:leader-tasks-footer >> label:已完成 2 · 已归档 1")).toBe(
    true,
  );
  await app.press("id:leader-tasks-footer >> label:已完成 2 · 已归档 1");
  await app.waitFor("id:leader-task-row-t-194");
  expect(app.viewStyle("id:leader-tasks-box-history")?.backgroundColor).toBe(
    `${dark.surface}ff`,
  );
  expect(app.shows("id:leader-task-row-t-184")).toBe(true);
  expect(app.shows("id:leader-task-row-t-170")).toBe(true);
  expect(app.shows("id:leader-task-status-t-194 >> text:已完成")).toBe(true);
  expect(app.shows("id:leader-task-status-t-184 >> text:已取消")).toBe(true);

  // Screen reader labels preserve full title, full status meaning, project, runtime, and full time.
  const reviewA11y = app.accessibility("id:leader-task-row-t-197");
  expect(reviewA11y?.role).toBe("button");
  expect(reviewA11y?.name).toContain("审核中");
  expect(reviewA11y?.name).toContain("#197 · setsuna");
  expect(reviewA11y?.name).toContain("Claude Code");
  expect(reviewA11y?.name).toContain("2 小时前");

  const runningA11y = app.accessibility("id:leader-task-row-t-198");
  expect(runningA11y?.role).toBe("button");
  expect(runningA11y?.name).toContain("运行中");
  expect(runningA11y?.name).toContain("6 分钟");

  await app.press("id:leader-task-row-t-197");
  expect(app.shows("text:opened:t-197")).toBe(true);
});

test("desktop hover reveals in-place micro-actions without layout jitter and dispatches real actions", async () => {
  const app = await openRail({ locale: "zh-CN", controls: true });
  await app.waitFor("id:leader-task-row-t-198");

  // Idle state: no hover action buttons mounted.
  expect(app.shows("id:leader-task-action-t-198")).toBe(false);
  expect(app.shows("id:leader-task-action-t-197")).toBe(false);
  expect(app.shows("id:leader-task-action-t-191")).toBe(false);

  const rowBefore = expectPresent(app.layout("id:leader-task-row-t-198"));
  const timeBefore = expectPresent(app.layout("id:leader-task-time-t-198"));

  // Hovering running #198 fades its time and reveals "停止" without changing row height or time box.
  await app.hover("id:leader-task-row-t-198");
  await app.waitFor("id:leader-task-action-t-198");
  expect(app.shows("id:leader-task-action-t-198 >> text:停止")).toBe(true);
  expect(app.viewStyle("id:leader-task-time-t-198")?.opacity).toBe(0);
  expect(expectPresent(app.layout("id:leader-task-row-t-198")).height).toBe(
    rowBefore.height,
  );
  expect(expectPresent(app.layout("id:leader-task-time-t-198")).x).toBe(
    timeBefore.x,
  );

  // Clicking "停止" calls tasks.interrupt without opening the task row.
  await app.press("id:leader-task-action-t-198");
  await app.waitFor(
    'text:rpc:tasks.interrupt:{"taskId":"t-198","runId":"run-198"}',
  );
  expect(app.shows("text:opened:t-198")).toBe(false);

  // Hovering failed #191 reveals "重试" and clicking calls tasks.rerun.
  await app.hover("id:leader-task-row-t-191");
  await app.waitFor("id:leader-task-action-t-191");
  expect(app.shows("id:leader-task-action-t-191 >> text:重试")).toBe(true);
  await app.press("id:leader-task-action-t-191");
  await app.waitFor('text:rpc:tasks.rerun:{"taskId":"t-191"}');

  // Hovering review #197 reveals "看变更" and clicking opens #197.
  await app.hover("id:leader-task-row-t-197");
  await app.waitFor("id:leader-task-action-t-197");
  expect(app.shows("id:leader-task-action-t-197 >> text:看变更")).toBe(true);
  await app.press("id:leader-task-action-t-197");
  await app.waitFor("text:opened:t-197");

  // Hovering queued #189 keeps time visible with no micro-action.
  await app.hover("id:leader-task-row-t-189");
  await app.wait(100);
  expect(app.shows("id:leader-task-action-t-189")).toBe(false);
  expect(app.viewStyle("id:leader-task-time-t-189")?.opacity ?? 1).toBe(1);
});

test("hover and keyboard focus reveal full title and full status meaning in tooltip", async () => {
  const app = await openRail({ locale: "zh-CN", controls: true });
  await app.waitFor("id:leader-task-row-t-197");

  // Hovering #197 reveals full title and 审核中 meaning with full relative time.
  await app.hover("id:leader-task-row-t-197");
  await app.wait(400);
  expect(
    app
      .texts()
      .some((line) => line.includes("审核中 · #197 · setsuna · Claude Code")),
  ).toBe(true);

  // Hovering offline-queued #189 reveals machine waiting detail.
  await app.hover("id:leader-task-row-t-189");
  await app.wait(400);
  expect(
    app.texts().some((line) => line.includes("排队中 · 等待 dev 连上")),
  ).toBe(true);

  // Keyboard Tab focus into the task rows shows the tooltip immediately and Enter opens the task.
  let focusedReview = false;
  for (let i = 0; i < 12; i += 1) {
    await app.keyboard.press("tab");
    if (app.texts().some((line) => line.includes("审核中 · #197 · setsuna"))) {
      focusedReview = true;
      break;
    }
  }
  expect(focusedReview).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor("text:opened:t-197");
});

test("renders English locale labels, status strip, and compact times accurately", async () => {
  const app = await openRail({ locale: "en-US" });
  await app.waitFor("id:leader-tasks");

  expect(app.shows("id:leader-panel-tabs >> label:Tasks")).toBe(true);
  expect(app.shows("id:leader-panel-tabs >> text:12")).toBe(true);
  expect(app.shows("id:leader-status-running >> text:2 running")).toBe(true);
  expect(app.shows("id:leader-status-attention >> text:5 need you")).toBe(true);
  expect(app.shows("id:group-status >> text:This chat")).toBe(true);

  expect(app.shows("id:leader-tasks-group-attention >> text:Needs you")).toBe(
    true,
  );
  expect(app.shows("id:leader-tasks-group-running >> text:Running")).toBe(true);
  expect(
    app.shows("id:leader-tasks-group-queued >> text:Queued & paused"),
  ).toBe(true);
  expect(
    app.shows("id:leader-tasks-footer >> label:Completed 2 · Archived 1"),
  ).toBe(true);

  expect(app.shows("id:leader-task-time-t-198 >> text:6m")).toBe(true);
  expect(app.shows("id:leader-task-time-t-197 >> text:2h")).toBe(true);
  expect(app.shows("id:leader-task-status-t-187 >> text:Paused")).toBe(true);
});

test("handles real-time state transitions across groups and updates tab count + status strip consistently", async () => {
  const app = await openRail({ controls: true, height: 1100 });
  await app.waitFor("id:leader-tasks");

  // Promote #198 (running -> in_review): moves Running -> Needs you, updates status strip 2->1 running, 5->6 attention.
  await app.press("label:Promote #198 to review");
  await app.waitFor("id:leader-task-state-review-t-198");
  expect(app.count("id:leader-task-row-t-198")).toBe(1);
  expect(app.shows("id:leader-task-state-running-t-198")).toBe(false);
  expect(app.shows("id:leader-status-running >> text:1 运行中")).toBe(true);
  expect(app.shows("id:leader-status-attention >> text:6 待处理")).toBe(true);
  expect(app.shows("id:leader-tasks-group-attention >> text:6")).toBe(true);
  expect(app.shows("id:leader-tasks-group-running >> text:1")).toBe(true);
  expect(expectPresent(app.layout("id:leader-task-row-t-198")).y).toBeLessThan(
    expectPresent(app.layout("id:leader-tasks-group-running")).y,
  );

  // Complete #197 (in_review -> done): moves Needs you -> collapsed footer; active tab count drops 12 -> 11.
  await app.press("label:Complete #197");
  await app.waitUntil(() =>
    app.shows("id:leader-tasks-footer >> label:已完成 3 · 已归档 1"),
  );
  expect(app.count("id:leader-task-row-t-197")).toBe(0);
  expect(app.shows("id:leader-panel-tabs >> text:11")).toBe(true);
  expect(app.shows("id:leader-status-attention >> text:5 待处理")).toBe(true);

  // Fail #190 (starting -> failed): moves Running -> Needs you, hides now-empty Running group!
  await app.press("label:Fail #190");
  await app.waitFor("id:leader-task-status-t-190 >> text:失败");
  expect(app.count("id:leader-task-row-t-190")).toBe(1);
  expect(app.shows("id:leader-tasks-group-running")).toBe(false);
  expect(app.shows("id:leader-status-running")).toBe(false);
  expect(app.shows("id:leader-status-attention >> text:6 待处理")).toBe(true);

  // Answer #195 (question archived): moves Needs you -> Queued (generic blocked).
  await app.press("label:Answer #195");
  await app.waitFor("id:leader-task-status-t-195 >> text:已阻塞");
  expect(app.count("id:leader-task-row-t-195")).toBe(1);
  expect(app.shows("id:leader-status-attention >> text:5 待处理")).toBe(true);
  expect(app.shows("id:leader-tasks-group-queued >> text:6")).toBe(true);
  expect(
    expectPresent(app.layout("id:leader-task-row-t-195")).y,
  ).toBeGreaterThan(
    expectPresent(app.layout("id:leader-tasks-group-queued")).y,
  );

  // Reopen #194 (done -> running): moves footer -> Running group; active count rises 11 -> 12.
  await app.press("label:Reopen #194");
  await app.waitFor("id:leader-task-state-running-t-194");
  expect(app.count("id:leader-task-row-t-194")).toBe(1);
  expect(app.shows("id:leader-tasks-group-running >> text:1")).toBe(true);
  expect(app.shows("id:leader-status-running >> text:1 运行中")).toBe(true);
  expect(app.shows("id:leader-panel-tabs >> text:12")).toBe(true);
  expect(app.shows("id:leader-tasks-footer >> label:已完成 2 · 已归档 1")).toBe(
    true,
  );

  // Reassign #198 updates runtime logo in place without duplicating row.
  await app.press("label:Reassign #198");
  await app.waitFor("id:leader-task-runtime-t-198-cursor");
  expect(app.count("id:leader-task-row-t-198")).toBe(1);
  expect(app.shows("id:leader-task-runtime-t-198-codex")).toBe(false);
});

test("handles history-only and empty states cleanly while hiding empty groups", async () => {
  const historyOnly = await openRail({ scenario: "history-only" });
  await historyOnly.waitFor("id:leader-tasks");
  expect(historyOnly.shows("id:leader-panel-tabs >> text:0")).toBe(true);
  expect(historyOnly.shows("id:group-status >> text:没有在跑的")).toBe(true);
  expect(historyOnly.shows("id:leader-tasks-group-attention")).toBe(false);
  expect(historyOnly.shows("id:leader-tasks-group-running")).toBe(false);
  expect(historyOnly.shows("id:leader-tasks-group-queued")).toBe(false);
  expect(historyOnly.shows(`${rail}text:暂无未结束任务`)).toBe(true);
  expect(
    historyOnly.shows("id:leader-tasks-footer >> label:已完成 3 · 已归档 1"),
  ).toBe(true);
  expect(historyOnly.shows("id:leader-task-row-t-194")).toBe(false);
  await historyOnly.press(
    "id:leader-tasks-footer >> label:已完成 3 · 已归档 1",
  );
  await historyOnly.waitFor("id:leader-task-row-t-194");
  expect(historyOnly.shows("id:leader-task-row-t-170")).toBe(true);
  historyOnly.dispose();

  const empty = await openRail({ scenario: "empty" });
  await empty.waitFor("id:leader-tasks");
  expect(empty.shows("id:leader-panel-tabs >> text:0")).toBe(true);
  expect(empty.shows("id:group-status >> text:没有在跑的")).toBe(true);
  expect(empty.shows("id:leader-tasks-group-attention")).toBe(false);
  expect(empty.shows("id:leader-tasks-group-running")).toBe(false);
  expect(empty.shows("id:leader-tasks-group-queued")).toBe(false);
  expect(empty.shows("id:leader-tasks-footer")).toBe(false);
  expect(empty.shows(`${rail}text:这个聊天还没有任务`)).toBe(true);
  empty.dispose();
});

for (const width of [390, 310, 280] as const) {
  for (const scheme of ["dark", "light"] as const) {
    test(`keeps rows single-line, unclipped, and non-overlapping at ${width}px (${scheme})`, async () => {
      const app = await openRail({ width, height: 1100, colorScheme: scheme });
      await app.waitFor("id:leader-task-row-t-188");

      for (const id of ["t-197", "t-198", "t-188", "t-185"]) {
        const rowBox = expectPresent(app.layout(`id:leader-task-row-${id}`));
        const timeBox = expectPresent(app.layout(`id:leader-task-time-${id}`));
        expect(rowBox.clipped).toBe(false);
        expect(timeBox.clipped).toBe(false);
        expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(
          rowBox.x + rowBox.width,
        );
      }

      // Long Chinese title on #197 stays strictly single-line (no orphan-character wrap).
      const longTitle = expectPresent(
        app.layout(
          "id:leader-task-row-t-197 >> text:修复工作区差异视图在超长中文文件名、深层嵌套目录路径与多端窄屏侧栏下的换行裁剪和滚动定位问题",
        ),
      );
      expect(longTitle.height).toBeLessThanOrEqual(20);

      // Monochrome 12px RuntimeMark on secondary line never clips.
      const logo = expectPresent(
        app.layout("id:leader-task-runtime-t-197-claude"),
      );
      expect(logo.clipped).toBe(false);
      expect(logo.width).toBe(icon.sm);

      // Long project name on #188 never collides with status word or 12px RuntimeMark.
      const metaLeft = expectPresent(
        app.layout(
          "id:leader-task-row-t-188 >> text:#188 · yuki-mobile-companion-workspace",
        ),
      );
      const statusBox = expectPresent(
        app.layout("id:leader-task-status-t-188"),
      );
      const cursorMark = expectPresent(
        app.layout("id:leader-task-runtime-t-188-cursor"),
      );
      expect(statusBox.clipped).toBe(false);
      expect(metaLeft.x + metaLeft.width).toBeLessThanOrEqual(statusBox.x);
      expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(cursorMark.x);

      app.dispose();
    });
  }
}

for (const locale of ["zh-CN", "en-US"] as const) {
  for (const width of [390, 280] as const) {
    test(`vertically aligns left 16px icons and right-edge tabular times across all rows (${locale}, ${width}px)`, async () => {
      const app = await openRail({
        scenario: "alignment",
        locale,
        width,
        height: 1100,
      });
      await app.waitFor("id:leader-task-row-a-inline");

      const rowSpecs = [
        { id: "a-rev-now", kind: "review" },
        { id: "a-rev-min", kind: "review" },
        { id: "a-rev-hr", kind: "review" },
        { id: "a-rev-day", kind: "review" },
        { id: "a-run-sub", kind: "running" },
        { id: "a-run-3m", kind: "running" },
        { id: "a-run-12m", kind: "running" },
        { id: "a-run-2h", kind: "running" },
        { id: "a-run-10d", kind: "running" },
        { id: "a-run-nomark", kind: "running" },
        { id: "a-inline", kind: "stopped" },
      ] as const;

      const leftAnchor = expectPresent(
        app.layout("id:leader-task-state-review-a-rev-now"),
      );
      const rightAnchor = expectPresent(
        app.layout("id:leader-task-time-a-rev-now"),
      );
      expect(leftAnchor.width).toBe(icon.md);

      // Every left 16px status icon shares the exact same left x column, and every right time shares the exact right edge.
      for (const spec of rowSpecs) {
        const rowBox = expectPresent(
          app.layout(`id:leader-task-row-${spec.id}`),
        );
        const iconBox = expectPresent(
          app.layout(`id:leader-task-state-${spec.kind}-${spec.id}`),
        );
        const timeBox = expectPresent(
          app.layout(`id:leader-task-time-${spec.id}`),
        );

        expect(iconBox.clipped).toBe(false);
        expect(iconBox.x).toBe(leftAnchor.x);
        expect(iconBox.width).toBe(icon.md);

        expect(timeBox.clipped).toBe(false);
        expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(
          rowBox.x + rowBox.width,
        );
        expect(
          Math.abs(
            timeBox.x + timeBox.width - (rightAnchor.x + rightAnchor.width),
          ),
        ).toBeLessThanOrEqual(1);
      }

      app.dispose();
    });
  }
}

const openNeeds = (
  params = "",
  options: {
    width?: number;
    height?: number;
    colorScheme?: "dark" | "light";
  } = {},
) =>
  open(fixture, {
    platform: "web",
    width: options.width ?? 1100,
    height: options.height ?? 900,
    colorScheme: options.colorScheme ?? "light",
    locale: "zh-CN",
    reducedMotion: true,
    urlScheme: `yuki://fixture/?scenario=needs&controls=1&${params}`,
  });

test("handles cross-project delivery, decision and independent reports via spotlight hero, 1-line queue, and 640px drawer", async () => {
  const app = await openNeeds();
  await app.waitFor("id:needs-you");
  expect(app.shows("label:待我处理 >> text:3")).toBe(true);
  expect(app.shows("text:2 条汇报")).toBe(true);
  expect(app.shows("id:leader-tasks-group-attention")).toBe(false);
  expect(app.shows("id:panel-waiting")).toBe(false);
  expect(app.shows("text:Invisible delivery")).toBe(false);
  expect(app.shows("id:leader-status-running")).toBe(false);
  expect(app.shows("id:leader-tasks")).toBe(false);

  // Style 4: only 1 spotlight hero card + 1-line queue of 3 + collapsed reports fold.
  expect(app.shows("id:needs-hero-card")).toBe(true);
  expect(app.shows("id:needs-queue")).toBe(true);
  expect(app.shows("id:needs-hero-stepper >> text:1 / 3")).toBe(true);
  expect(app.shows("id:needs-report-row-report:r0")).toBe(false);

  // Clicking review in queue switches spotlight hero card without leaving the rail.
  await app.press("id:needs-queue-row-rev");
  expect(app.shows("id:needs-hero-stepper >> text:3 / 3")).toBe(true);
  expect(app.shows("id:needs-hero-title >> text:#381 修复移动端登录")).toBe(
    true,
  );
  // No inline feedback field or permanent source button inside the hero card.
  expect(app.shows("label:哪里需要修改？")).toBe(false);
  expect(app.shows("id:needs-hero-card >> label:查看来源")).toBe(false);

  // Clicking the already-selected queue row opens the 640px slide-out drawer.
  await app.press("id:needs-queue-row-rev");
  await app.waitFor("id:needs-drawer-body");
  await app.press("id:needs-drawer-source");
  expect(app.shows("text:other")).toBe(true);
  expect(app.shows("id:needs-drawer-body")).toBe(false);

  // Re-open drawer from hero card, toggle on-demand return feedback, and submit.
  await app.press("id:needs-hero-open");
  await app.waitFor("id:needs-drawer-body");
  expect(app.shows("label:哪里需要修改？")).toBe(false);
  await app.press("id:needs-drawer-return-toggle");
  await app.waitFor("label:哪里需要修改？");
  await expect(app.press("id:needs-drawer-return-submit")).rejects.toThrow(
    "is disabled",
  );
  await app.type("label:哪里需要修改？", "补充录屏");
  await app.press("id:needs-drawer-return-submit");
  expect(
    app.shows(
      'text:inbox.review:{"taskId":"other","id":"rev","decision":"return","feedback":"补充录屏"}',
    ),
  ).toBe(true);
  expect(app.shows("label:待我处理 >> text:2")).toBe(true);

  // Continuous review: drawer stays open and advances to the remaining decision item.
  await app.waitFor("text:推荐增量更新，避免中断搜索服务。");
  const dialog = expectPresent(app.layout("role:dialog"));
  const longOption = expectPresent(
    app.layout(
      "label:全量重建，保留旧索引直到新索引通过完整性校验，期间暂停增量写入。校验失败时继续使用旧索引，恢复写入后重新执行。",
    ),
  );
  expect(longOption.clipped).toBe(false);
  expect(longOption.x + longOption.width).toBeLessThanOrEqual(
    dialog.x + dialog.width,
  );
  await app.press("label:增量更新");
  await app.type("label:你的回答", "先灰度");
  await app.press("label:发送回答");
  expect(
    app.shows(
      'text:inbox.answer:{"id":"decision","response":{"kind":"selection","selections":["增量更新"],"comment":"先灰度"}}',
    ),
  ).toBe(true);

  // Drawer advances to the last remaining action (permission); rejecting it closes drawer & auto-expands reports.
  await app.waitFor("id:needs-drawer-deny");
  await app.press("id:needs-drawer-deny");
  expect(
    app.shows(
      'text:channels.rejectPair:{"channelId":"ch1","code":"one-time","senderId":"2048"}',
    ),
  ).toBe(true);
  expect(app.shows("id:needs-drawer-body")).toBe(false);
  expect(app.accessibility("label:待我处理")?.selected).toBe(true);
  expect(app.shows("label:待我处理 >> text:0")).toBe(false);
  await app.waitFor("id:needs-report-row-report:r0");

  // Click report row -> read full text in drawer -> mark read advances to 2nd report -> closes and returns to Tasks.
  await app.press("id:needs-report-row-report:r0");
  await app.waitFor("id:needs-drawer-mark-read");
  await app.press("id:needs-drawer-mark-read");
  expect(app.shows("text:1 条汇报")).toBe(true);
  await app.waitFor("id:needs-drawer-body >> text:回归测试通过，耗时 42 秒。");
  await app.press("id:needs-drawer-mark-read");
  expect(app.shows("id:needs-you")).toBe(false);
  expect(app.shows("label:待我处理")).toBe(false);
  expect(app.accessibility("label:任务")?.selected).toBe(true);
  expect(app.shows("id:leader-task-row-live")).toBe(true);
});

test("accepts the current submission, answers in words, moves review to later, and only allows an unexpired pairing", async () => {
  const app = await openNeeds();
  await app.waitFor("id:needs-you");
  await app.press("id:needs-hero-allow");
  expect(
    app.shows(
      'text:channels.confirmPair:{"channelId":"ch1","code":"one-time","senderId":"2048"}',
    ),
  ).toBe(true);
  // Hero card advances to decision -> open drawer via primary CTA and answer in words.
  await app.press("id:needs-hero-answer");
  await app.waitFor("label:你的回答");
  await app.type("label:你的回答", "先灰度");
  await app.press("label:发送回答");
  expect(
    app.shows(
      'text:inbox.answer:{"id":"decision","response":{"kind":"freeform","text":"先灰度"}}',
    ),
  ).toBe(true);
  // Drawer advances to final review -> accept directly.
  await app.waitFor("id:needs-drawer-approve");
  await app.press("id:needs-drawer-approve");
  expect(
    app.shows(
      'text:inbox.review:{"taskId":"other","id":"rev","decision":"accept"}',
    ),
  ).toBe(true);
  app.dispose();

  // Verify moving review to "later" directly from spotlight hero card.
  const laterApp = await openNeeds();
  await laterApp.waitFor("id:needs-you");
  await laterApp.press("id:needs-queue-row-rev");
  await laterApp.press("id:needs-hero-later");
  expect(
    laterApp.shows('text:tasks.update:{"taskId":"other","status":"later"}'),
  ).toBe(true);
  expect(laterApp.shows("label:待我处理 >> text:2")).toBe(true);
  laterApp.dispose();
});

test("drops repeated sends while pending and keeps the decision and text after failure", async () => {
  const app = await openNeeds("retry=1");
  await app.waitFor("id:needs-you");
  await app.press("id:needs-queue-row-decision");
  await app.press("id:needs-hero-answer");
  await app.waitFor("label:你的回答");
  await app.type("label:你的回答", "先灰度");
  await app.press("label:发送回答");
  await expect(app.press("label:发送回答")).rejects.toThrow("is disabled");
  expect(app.shows("text:attempts:1")).toBe(true);
  await app.press("label:Fail reply");
  await app.waitFor("text:本次回复未送达。");
  expect(app.shows("label:待我处理 >> text:3")).toBe(true);
  await app.press("label:发送回答");
  expect(app.shows("text:attempts:2")).toBe(true);
  expect(
    app.shows(
      'text:inbox.answer:{"id":"decision","response":{"kind":"freeform","text":"先灰度"}}',
    ),
  ).toBe(true);
});

test("keeps the native request id and option reason, and resolves a separate task draft", async () => {
  const app = await openNeeds("native=1&draft=1");
  await app.waitFor("id:needs-you");
  expect(app.shows("label:待我处理 >> text:4")).toBe(true);
  await app.press("id:needs-queue-row-decision");
  await app.press("id:needs-hero-answer");
  await app.waitFor("text:stable · 推荐，已通过测试");
  await app.press("label:stable. 推荐，已通过测试");
  expect(
    app.shows(
      'text:conversations.answerAsk:{"conversationId":"global-leader-chat","messageId":"reply","requestId":"request","answer":{"kind":"answered","answers":{"branch":{"selected":["stable"]}}}}',
    ),
  ).toBe(true);
  // Answering decision advances selection to the draft at the same slot; closing drawer leaves hero on it.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:needs-drawer-body"));
  expect(app.shows("id:needs-hero-title >> text:更新索引文档")).toBe(true);
  await app.press("id:needs-hero-confirm");
  expect(
    app.shows(
      'text:tasks.confirmDraft:{"conversationId":"global-leader-chat","messageId":"proposal"}',
    ),
  ).toBe(true);
  expect(app.shows("label:待我处理 >> text:2")).toBe(true);
});

test("reconnects without replaying a reply or keeping a resolved pairing and cancelled task", async () => {
  const app = await openNeeds("reconnect=1");
  await app.waitFor("id:needs-you");
  await app.press("id:needs-queue-row-decision");
  await app.press("id:needs-hero-answer");
  await app.waitFor("label:你的回答");
  await app.type("label:你的回答", "先灰度");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:needs-drawer-body"));
  await app.press("label:Disconnect");
  await app.press("id:needs-queue-row-rev");
  await expect(app.press("id:needs-hero-approve")).rejects.toThrow(
    "is disabled",
  );
  await app.press("label:Reconnect after remote changes");
  expect(app.shows("label:待我处理 >> text:1")).toBe(true);
  // Queue and 1/1 stepper hide automatically when only 1 action remains.
  expect(app.shows("id:needs-queue")).toBe(false);
  expect(app.shows("id:needs-hero-stepper")).toBe(false);
  expect(app.shows("id:needs-hero-meta >> text:1 / 1")).toBe(false);
  expect(app.shows("id:needs-hero-approve")).toBe(true);
  expect(app.shows("id:needs-hero-allow")).toBe(false);
  expect(app.shows("id:needs-hero-answer")).toBe(false);
  expect(app.shows("text:attempts:0")).toBe(true);
});

test("Needs You and Tasks are peer tabs and unfinished feedback survives inspecting tasks and files", async () => {
  const app = await openNeeds();
  await app.waitFor("id:needs-you");
  expect(app.accessibility("label:待我处理")?.selected).toBe(true);
  expect(app.shows("label:任务 >> text:2")).toBe(true);
  expect(app.shows("label:打开任务总览")).toBe(false);
  // Empty return toggle resets on close; non-empty feedback survives closing drawer and switching tabs.
  await app.press("id:needs-queue-row-rev");
  await app.press("id:needs-hero-open");
  await app.waitFor("id:needs-drawer-return-toggle");
  await app.press("id:needs-drawer-return-toggle");
  await app.waitFor("label:哪里需要修改？");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:needs-drawer-body"));
  await app.press("id:needs-hero-open");
  await app.waitFor("id:needs-drawer-return-toggle");
  expect(app.shows("label:哪里需要修改？")).toBe(false);
  await app.press("id:needs-drawer-return-toggle");
  await app.type("label:哪里需要修改？", "请补充录屏");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:needs-drawer-body"));

  await app.press("label:任务");
  await app.waitFor("id:leader-task-row-live");
  expect(app.shows("id:leader-status-running >> text:1 运行中")).toBe(true);
  expect(app.shows("id:leader-tasks-group-attention")).toBe(false);
  expect(app.shows("label:打开任务总览")).toBe(true);
  expect(app.shows("id:needs-hero-approve")).toBe(false);
  await app.press("label:文件");
  expect(app.shows("id:leader-tasks")).toBe(false);
  expect(app.shows("id:leader-status-running")).toBe(false);
  expect(app.shows("id:needs-hero-approve")).toBe(false);
  await app.press("label:待我处理");
  await app.press("id:needs-hero-open");
  await app.waitFor("id:needs-drawer-return-submit");
  await app.press("id:needs-drawer-return-submit");
  expect(
    app.shows(
      'text:inbox.review:{"taskId":"other","id":"rev","decision":"return","feedback":"请补充录屏"}',
    ),
  ).toBe(true);
});

test("incoming items never switch away from Tasks or Files and the empty tab disappears", async () => {
  const app = await openNeeds("arrivals=1");
  await app.waitFor("id:leader-tasks");
  expect(app.shows("label:待我处理")).toBe(false);
  await app.press("label:Receive question");
  expect(app.shows("label:待我处理 >> text:1")).toBe(true);
  expect(app.accessibility("label:任务")?.selected).toBe(true);
  await app.press("label:文件");
  await app.press("label:Withdraw question");
  expect(app.shows("label:待我处理")).toBe(false);
  expect(app.accessibility("label:文件")?.selected).toBe(true);
  await app.press("label:Receive question");
  expect(app.accessibility("label:文件")?.selected).toBe(true);
  await app.press("label:待我处理");
  await app.waitFor("text:本次更新采用哪种索引策略？");
  await app.press("label:Withdraw question");
  await app.waitFor("id:leader-tasks");
  expect(app.shows("label:待我处理")).toBe(false);
});

for (const scheme of ["light", "dark"] as const) {
  test(`strips Markdown in hero preview and opens 640px side drawer with stepping (${scheme})`, async () => {
    const app = await openNeeds("markdown=1", {
      width: 1100,
      height: 900,
      colorScheme: scheme,
    });
    await app.waitFor("id:needs-you");
    await app.press("id:needs-queue-row-rev");

    // Hero preview strips raw Markdown syntax while preserving readable text.
    const previewTexts = app.texts();
    expect(previewTexts.some((t) => t.includes("移动端登录修复说明"))).toBe(
      true,
    );
    expect(previewTexts.some((t) => t.includes("## 移动端"))).toBe(false);
    expect(previewTexts.some((t) => t.includes("**OAuth"))).toBe(false);

    // Open 640px right-edge drawer and verify geometry + stepper navigation.
    await app.press("id:needs-hero-open");
    await app.waitFor("id:needs-drawer-body");
    const dialog = expectPresent(app.layout("role:dialog"));
    expect(dialog.width).toBe(640);
    expect(dialog.height).toBe(900);
    expect(app.shows("id:needs-drawer-stepper >> text:3 / 3")).toBe(true);

    await app.press("id:needs-drawer-prev");
    expect(app.shows("id:needs-drawer-stepper >> text:2 / 3")).toBe(true);
    await app.press("id:needs-drawer-next");
    expect(app.shows("id:needs-drawer-stepper >> text:3 / 3")).toBe(true);

    // Escape closes the drawer via Modal's dismissible stack.
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:needs-drawer-body"));
    app.dispose();
  });
}

test("renders reading drawer as bottom sheet on phone layout", async () => {
  const app = await openNeeds("markdown=1&layout=phone", {
    width: 390,
    height: 844,
    colorScheme: "dark",
  });
  await app.waitFor("id:needs-you");
  await app.press("id:needs-queue-row-rev");
  await app.press("id:needs-hero-open");
  await app.waitFor("id:needs-drawer-body");

  const dialog = expectPresent(app.layout("role:dialog"));
  expect(dialog.width).toBe(390);
  expect(dialog.height).toBeLessThan(844);
  expect(dialog.y).toBeGreaterThan(0);
  app.dispose();
});

test("hero card body opens drawer, steps via ‹/›, shows draft hint opening feedback, and guards rapid hero misclicks", async () => {
  const app = await openNeeds("draft=1");
  await app.waitFor("id:needs-you");

  // Hero card top-right stepper navigates across items (‹ disabled at index 0).
  expect(app.shows("id:needs-hero-stepper >> text:1 / 4")).toBe(true);
  await expect(app.press("id:needs-hero-prev")).rejects.toThrow("is disabled");
  await app.press("id:needs-hero-next");
  expect(app.shows("id:needs-hero-stepper >> text:2 / 4")).toBe(true);
  await app.press("id:needs-hero-prev");
  expect(app.shows("id:needs-hero-stepper >> text:1 / 4")).toBe(true);

  // Clicking hero card body directly opens the 640px reading drawer.
  await app.press("id:needs-queue-row-rev");
  expect(app.shows("id:needs-hero-draft-hint")).toBe(false);
  await app.press("id:needs-hero-body");
  await app.waitFor("id:needs-drawer-body");

  // Typing return feedback and closing drawer shows quiet draft hint on hero card.
  await app.press("id:needs-drawer-return-toggle");
  await app.type("label:哪里需要修改？", "请补全边界用例");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:needs-drawer-body"));
  expect(app.shows("id:needs-hero-draft-hint")).toBe(true);
  expect(
    app.shows("id:needs-hero-draft-hint >> text:有未发打回草稿 · 继续编辑"),
  ).toBe(true);

  // Clicking draft hint opens drawer with feedback box expanded and draft intact.
  await app.press("id:needs-hero-draft-hint");
  await app.waitFor("id:needs-drawer-return-submit");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:needs-drawer-body"));

  // Anti-misclick cooldown (~350ms): confirming draft promotes review; immediate approve is blocked, then succeeds.
  await app.press("id:needs-queue-row-draft:proposal");
  await app.press("id:needs-hero-confirm");
  await app.waitFor("id:needs-hero-approve");
  await expect(app.press("id:needs-hero-approve")).rejects.toThrow(
    "is disabled",
  );
  await app.wait(420);
  await app.press("id:needs-hero-approve");
  expect(
    app.shows(
      'text:inbox.review:{"taskId":"other","id":"rev","decision":"accept"}',
    ),
  ).toBe(true);
  app.dispose();
});

test("shows unified undoable toasts for hero later, single report read, and bulk FYI mark-all-read with borderless header", async () => {
  const app = await openNeeds();
  await app.waitFor("id:needs-you");

  // Hero card "Later" triggers toast with 5s Undo that restores task to in_review.
  await app.press("id:needs-queue-row-rev");
  await app.press("id:needs-hero-later");
  await app.waitFor("id:toast >> text:已移至晚点再看");
  expect(app.shows("label:待我处理 >> text:2")).toBe(true);
  await app.press("id:toast >> label:撤销");
  await app.waitFor(
    'text:tasks.update:{"taskId":"other","status":"in_review"}',
  );
  expect(app.shows("label:待我处理 >> text:3")).toBe(true);

  // Reports header is borderless (Space Over Chrome) and hides bulk button while collapsed.
  expect(app.shows("id:needs-reports-mark-all-read")).toBe(false);
  const triggerStyle = app.viewStyle("id:needs-reports-header >> role:button");
  expect(triggerStyle?.borderWidths?.[0] ?? 0).toBe(0);

  // Expanding reports reveals "全部已读" when > 1 report exists; clicking marks all read with Undo.
  await app.press("id:needs-reports-header >> label:2 条汇报");
  await app.waitFor("id:needs-report-row-report:r0");
  await app.waitFor("id:needs-reports-mark-all-read");
  await app.press("id:needs-reports-mark-all-read");
  await app.waitFor("id:toast >> text:已将 2 条汇报标为已读");
  expect(
    app.shows(
      'text:inbox.markRead:{"ids":["report:r0","report:r1"],"unread":false}',
    ),
  ).toBe(true);
  expect(app.shows("id:needs-reports-fold")).toBe(false);

  // Clicking Undo restores both reports back into the fold.
  await app.press("id:toast >> label:撤销");
  await app.waitFor("id:needs-report-row-report:r0");
  expect(
    app.shows(
      'text:inbox.markRead:{"ids":["report:r0","report:r1"],"unread":true}',
    ),
  ).toBe(true);

  // Desktop hover quick-read on a single report also shows undoable toast and hides bulk button when 1 remains.
  await app.hover("id:needs-report-row-report:r0");
  await app.waitFor("id:needs-report-read-report:r0");
  await app.press("id:needs-report-read-report:r0");
  await app.waitFor("id:toast >> text:已标为已读");
  expect(app.shows("text:1 条汇报")).toBe(true);
  expect(app.shows("id:needs-reports-mark-all-read")).toBe(false);
  await app.press("id:toast >> label:撤销");
  await app.waitFor("id:needs-report-row-report:r0");
  expect(app.shows("text:2 条汇报")).toBe(true);
  app.dispose();
});

test("drawer adds Markdown CopyButton, keyboard stepping, mod+enter feedback submit, related artifact chips, and queue tooltips", async () => {
  const app = await openNeeds("markdown=1&artifacts=1");
  await app.waitFor("id:needs-you");

  // 1-line queue hover tooltip reveals full title + kind · project · full relative time without height growth.
  const queueRowBefore = expectPresent(app.layout("id:needs-queue-row-rev"));
  await app.hover("id:needs-queue-row-rev");
  await app.wait(400);
  expect(app.texts().some((line) => line.includes("验收交付 · orca · "))).toBe(
    true,
  );
  expect(expectPresent(app.layout("id:needs-queue-row-rev")).height).toBe(
    queueRowBefore.height,
  );

  // Open drawer on permission item -> CopyButton hidden for non-markdown items.
  await app.press("id:needs-hero-open");
  await app.waitFor("id:needs-drawer-body");
  expect(app.shows("id:needs-drawer-copy")).toBe(false);
  expect(app.shows("id:needs-drawer-stepper >> text:1 / 3")).toBe(true);

  // Keyboard `]` and `Alt+Down` / `Alt+Up` / `[` navigate drawer items while not editing.
  await app.keyboard.press("]");
  expect(app.shows("id:needs-drawer-stepper >> text:2 / 3")).toBe(true);
  expect(app.shows("id:needs-drawer-copy")).toBe(false);
  await app.keyboard.press("alt+down");
  expect(app.shows("id:needs-drawer-stepper >> text:3 / 3")).toBe(true);
  await app.keyboard.press("[");
  expect(app.shows("id:needs-drawer-stepper >> text:2 / 3")).toBe(true);
  await app.keyboard.press("alt+up");
  expect(app.shows("id:needs-drawer-stepper >> text:1 / 3")).toBe(true);
  await app.keyboard.press("]");
  await app.keyboard.press("]");
  expect(app.shows("id:needs-drawer-stepper >> text:3 / 3")).toBe(true);

  // Review item shows CopyButton and related non-archived artifacts for taskId "other" only.
  expect(app.shows("id:needs-drawer-copy")).toBe(true);
  await app.press("id:needs-drawer-copy");
  await app.waitUntil(
    () => app.accessibility("id:needs-drawer-copy")?.name === "已复制",
  );
  expect(app.clipboard()).toContain("## 移动端登录修复说明");
  expect(app.clipboard()).toContain("**OAuth 回调**");

  expect(app.shows("id:needs-drawer-artifacts")).toBe(true);
  expect(app.shows("id:needs-drawer-artifact-art-login-report")).toBe(true);
  expect(app.shows("id:needs-drawer-artifact-art-login-trace")).toBe(true);
  expect(app.shows("id:needs-drawer-artifact-art-archived")).toBe(false);
  expect(app.shows("id:needs-drawer-artifact-art-other-task")).toBe(false);

  // Clicking an artifact chip closes drawer and opens central artifact preview with zero extra RPCs.
  await app.press("id:needs-drawer-artifact-art-login-report");
  expect(app.shows("id:needs-drawer-body")).toBe(false);
  expect(
    app.shows(
      'text:{"artifactId":"art-login-report","title":"移动端登录回归报告","kind":"markdown","mode":"preview"}',
    ),
  ).toBe(true);
  expect(app.shows("text:attempts:0")).toBe(true);

  // Re-open review drawer, expand feedback, verify `[`/`]` type into field (not stepping), and submit via mod+enter.
  await app.press("id:needs-hero-open");
  await app.waitFor("id:needs-drawer-return-toggle");
  await app.press("id:needs-drawer-return-toggle");
  await app.waitFor("label:哪里需要修改？");
  await app.type("label:哪里需要修改？", "[补充]回归截图");
  expect(app.shows("id:needs-drawer-stepper >> text:3 / 3")).toBe(true);
  await app.keyboard.press("ctrl+enter");
  await app.waitFor(
    'text:inbox.review:{"taskId":"other","id":"rev","decision":"return","feedback":"[补充]回归截图"}',
  );
  app.dispose();
});
