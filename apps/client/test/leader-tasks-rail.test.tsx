import { expect, open, test } from "nsh/test";
import { avatar, icon, space } from "../src/components/tokens";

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
    urlScheme: `yuki://fixture/?scenario=${options.scenario ?? "mixed"}&controls=${options.controls ? "1" : "0"}&scheme=${options.colorScheme ?? "dark"}`,
  });

test("scopes header count to this chat, groups tasks accurately, hides review/running text, and folds history", async () => {
  const app = await openRail({ controls: true });
  await app.waitFor("id:leader-tasks");

  // Header shows this chat's count (14), never the global total (87), and keeps View all -> overview.
  expect(app.shows(rail + "text:本聊天任务 14")).toBe(true);
  expect(app.shows(rail + "text:总览 87")).toBe(false);
  expect(app.shows(rail + "text:87")).toBe(false);
  await app.press(rail + "label:打开任务总览");
  expect(app.shows("text:overview:1")).toBe(true);

  // Groups: 待我处理 5, 未结束 7, collapsed 历史 2, collapsed 已归档 1.
  expect(app.shows("id:leader-tasks-group-attention >> text:待我处理 5")).toBe(
    true,
  );
  expect(app.shows("id:leader-tasks-group-open >> text:未结束 7")).toBe(true);
  expect(app.shows(rail + "label:历史 2")).toBe(true);
  expect(app.shows(rail + "label:已归档 1")).toBe(true);

  // Never permanently displays 待验收 / 运行中 / 进行中 or synonymous titles in the rail.
  const visible = app.texts();
  for (const forbidden of ["待验收", "运行中", "进行中", "启动中", "执行中"]) {
    expect(visible).not.toContain(forbidden);
  }

  // Only evidence-backed attention items (#195 reply, #197/#196 review, #192 cancelled dep, #191 failed)
  // sit above the Open heading; generic blocked #186 stays in Open.
  const openHeadY = app.layout("id:leader-tasks-group-open")!.y;
  for (const id of ["t-195", "t-197", "t-196", "t-192", "t-191"]) {
    expect(app.layout(`id:leader-task-row-${id}`)!.y).toBeLessThan(openHeadY);
  }
  for (const id of [
    "t-198",
    "t-190",
    "t-189",
    "t-186",
    "t-188",
    "t-187",
    "t-185",
  ]) {
    expect(app.layout(`id:leader-task-row-${id}`)!.y).toBeGreaterThan(
      openHeadY,
    );
  }

  // Review eye appears only on in_review tasks; progress ring appears only on genuinely running/starting tasks.
  expect(app.shows("id:leader-task-state-review-t-197")).toBe(true);
  expect(app.shows("id:leader-task-state-review-t-196")).toBe(true);
  expect(app.shows("id:leader-task-state-running-t-198")).toBe(true);
  expect(app.shows("id:leader-task-state-running-t-190")).toBe(true);
  for (const notRunning of [
    "t-191",
    "t-189",
    "t-188",
    "t-187",
    "t-186",
    "t-185",
  ]) {
    expect(app.shows(`id:leader-task-state-running-${notRunning}`)).toBe(false);
  }

  // Distinct status words for non-icon states and distinguishable running vs last-updated time.
  expect(app.shows("id:leader-task-status-t-195 >> text:待回复")).toBe(true);
  expect(app.shows("id:leader-task-status-t-192 >> text:待决定")).toBe(true);
  expect(app.shows("id:leader-task-status-t-191 >> text:失败")).toBe(true);
  expect(app.shows("id:leader-task-status-t-189 >> text:排队中")).toBe(true);
  expect(app.shows("id:leader-task-status-t-188 >> text:已停止")).toBe(true);
  expect(app.shows("id:leader-task-status-t-187 >> text:已暂停")).toBe(true);
  expect(app.shows("id:leader-task-status-t-186 >> text:已阻塞")).toBe(true);
  expect(app.shows("id:leader-task-status-t-185 >> text:等前置")).toBe(true);

  expect(app.shows("id:leader-task-status-t-198 >> text:6 分钟")).toBe(true);
  expect(app.shows("id:leader-task-status-t-190 >> text:<1 分钟")).toBe(true);
  expect(app.shows("id:leader-task-status-t-197 >> text:2 小时前")).toBe(true);
  expect(app.shows("id:leader-task-status-t-187 >> text:53 分钟前")).toBe(true);

  // History and archived stay collapsed by default and expand cleanly on demand.
  expect(app.shows("id:leader-task-row-t-194")).toBe(false);
  expect(app.shows("id:leader-task-row-t-184")).toBe(false);
  expect(app.shows("id:leader-task-row-t-170")).toBe(false);
  await app.press(rail + "label:历史 2");
  await app.waitFor("id:leader-task-row-t-194");
  expect(app.shows("id:leader-task-row-t-184")).toBe(true);
  expect(app.shows("id:leader-task-status-t-194 >> text:已完成")).toBe(true);
  expect(app.shows("id:leader-task-status-t-184 >> text:已取消")).toBe(true);
  await app.press(rail + "label:已归档 1");
  await app.waitFor("id:leader-task-row-t-170");

  // Full-row click and screen reader label preserve task navigation and status meaning.
  const reviewA11y = app.accessibility("id:leader-task-row-t-197");
  expect(reviewA11y?.role).toBe("button");
  expect(reviewA11y?.name).toContain("待验收");
  expect(reviewA11y?.name).toContain("#197 · setsuna");
  expect(reviewA11y?.name).toContain("Claude Code");

  const runningA11y = app.accessibility("id:leader-task-row-t-198");
  expect(runningA11y?.role).toBe("button");
  expect(runningA11y?.name).toContain("运行中");
  expect(runningA11y?.name).toContain("6 分钟");

  await app.press("id:leader-task-row-t-197");
  expect(app.shows("text:opened:t-197")).toBe(true);
});

test("hover and keyboard focus reveal full title and icon status meaning without permanent text", async () => {
  const app = await openRail({ locale: "zh-CN", controls: true });
  await app.waitFor("id:leader-task-row-t-197");

  // Closed tooltips do not leak 待验收 / 运行中 into visible text.
  expect(app.texts()).not.toContain("待验收");
  expect(app.texts()).not.toContain("运行中");

  // Hovering #197 reveals full title and 待验收 meaning.
  await app.hover("id:leader-task-row-t-197");
  await app.wait(400);
  expect(
    app.texts().some((line) => line.includes("待验收 · #197 · setsuna")),
  ).toBe(true);

  // Hovering #198 reveals 运行中 meaning.
  await app.hover("id:leader-task-row-t-198");
  await app.wait(400);
  expect(
    app.texts().some((line) => line.includes("运行中 · #198 · setsuna")),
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
    if (app.texts().some((line) => line.includes("待验收 · #197 · setsuna"))) {
      focusedReview = true;
      break;
    }
  }
  expect(focusedReview).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor("text:opened:t-197");
});

test("hides permanent In review and Running words in English locale too", async () => {
  const app = await openRail({ locale: "en-US" });
  await app.waitFor("id:leader-tasks");

  expect(app.shows("id:leader-tasks-group-attention >> text:Needs you 5")).toBe(
    true,
  );
  expect(app.shows("id:leader-tasks-group-open >> text:Open 7")).toBe(true);
  expect(app.shows(rail + "label:History 2")).toBe(true);

  const visible = app.texts();
  for (const forbidden of ["In review", "Running", "In progress", "Starting"]) {
    expect(visible).not.toContain(forbidden);
  }
  expect(app.shows("id:leader-task-status-t-198 >> text:6 min")).toBe(true);
  expect(app.shows("id:leader-task-status-t-197 >> text:2 h ago")).toBe(true);
  expect(app.shows("id:leader-task-status-t-187 >> text:Paused")).toBe(true);
});

test("handles real-time state transitions across groups without duplicating or dropping tasks", async () => {
  const app = await openRail({ controls: true, height: 1100 });
  await app.waitFor("id:leader-tasks");

  // Promote #198 (running -> in_review): moves Open -> Needs you, swaps ring -> eye.
  await app.press("label:Promote #198 to review");
  await app.waitFor("id:leader-task-state-review-t-198");
  expect(app.count("id:leader-task-row-t-198")).toBe(1);
  expect(app.shows("id:leader-task-state-running-t-198")).toBe(false);
  expect(app.shows("id:leader-tasks-group-attention >> text:待我处理 6")).toBe(
    true,
  );
  expect(app.shows("id:leader-tasks-group-open >> text:未结束 6")).toBe(true);
  expect(app.layout("id:leader-task-row-t-198")!.y).toBeLessThan(
    app.layout("id:leader-tasks-group-open")!.y,
  );

  // Complete #197 (in_review -> done): moves Needs you -> collapsed History.
  await app.press("label:Complete #197");
  await app.waitUntil(() => app.shows(rail + "label:历史 3"));
  expect(app.count("id:leader-task-row-t-197")).toBe(0);
  expect(app.shows("id:leader-tasks-group-attention >> text:待我处理 5")).toBe(
    true,
  );

  // Fail #190 (starting -> failed): moves Open -> Needs you with 失败 label.
  await app.press("label:Fail #190");
  await app.waitFor("id:leader-task-status-t-190 >> text:失败");
  expect(app.count("id:leader-task-row-t-190")).toBe(1);
  expect(app.shows("id:leader-task-state-running-t-190")).toBe(false);
  expect(app.shows("id:leader-tasks-group-attention >> text:待我处理 6")).toBe(
    true,
  );
  expect(app.shows("id:leader-tasks-group-open >> text:未结束 5")).toBe(true);

  // Answer #195 (question archived): moves Needs you -> Open (generic blocked).
  await app.press("label:Answer #195");
  await app.waitFor("id:leader-task-status-t-195 >> text:已阻塞");
  expect(app.count("id:leader-task-row-t-195")).toBe(1);
  expect(app.shows("id:leader-tasks-group-attention >> text:待我处理 5")).toBe(
    true,
  );
  expect(app.shows("id:leader-tasks-group-open >> text:未结束 6")).toBe(true);
  expect(app.layout("id:leader-task-row-t-195")!.y).toBeGreaterThan(
    app.layout("id:leader-tasks-group-open")!.y,
  );

  // Reopen #194 (done -> running): moves History -> Open with progress ring.
  await app.press("label:Reopen #194");
  await app.waitFor("id:leader-task-state-running-t-194");
  expect(app.count("id:leader-task-row-t-194")).toBe(1);
  expect(app.shows(rail + "label:历史 2")).toBe(true);
  expect(app.shows("id:leader-tasks-group-open >> text:未结束 7")).toBe(true);

  // Reassign #198 updates runtime logo in place without duplicating row.
  await app.press("label:Reassign #198");
  await app.waitFor("id:leader-task-runtime-t-198-cursor");
  expect(app.count("id:leader-task-row-t-198")).toBe(1);
  expect(app.shows("id:leader-task-runtime-t-198-codex")).toBe(false);

  // Header count remains exact (14) throughout all live transitions.
  expect(app.shows(rail + "text:本聊天任务 14")).toBe(true);
});

test("handles history-only and empty states cleanly while hiding empty groups", async () => {
  const historyOnly = await openRail({ scenario: "history-only" });
  await historyOnly.waitFor("id:leader-tasks");
  expect(historyOnly.shows(rail + "text:本聊天任务 3")).toBe(true);
  expect(historyOnly.shows("id:leader-tasks-group-attention")).toBe(false);
  expect(historyOnly.shows("id:leader-tasks-group-open")).toBe(false);
  expect(historyOnly.shows(rail + "text:暂无未结束任务")).toBe(true);
  expect(historyOnly.shows(rail + "label:历史 3")).toBe(true);
  expect(historyOnly.shows(rail + "label:已归档 1")).toBe(true);
  expect(historyOnly.shows("id:leader-task-row-t-194")).toBe(false);
  await historyOnly.press(rail + "label:历史 3");
  await historyOnly.waitFor("id:leader-task-row-t-194");
  historyOnly.dispose();

  const empty = await openRail({ scenario: "empty" });
  await empty.waitFor("id:leader-tasks");
  expect(empty.shows(rail + "text:本聊天任务 0")).toBe(true);
  expect(empty.shows("id:leader-tasks-group-attention")).toBe(false);
  expect(empty.shows("id:leader-tasks-group-open")).toBe(false);
  expect(empty.shows(rail + "text:这个聊天还没有任务")).toBe(true);
  empty.dispose();
});

for (const width of [390, 310, 280] as const) {
  for (const scheme of ["dark", "light"] as const) {
    test(`keeps rows unclipped and non-overlapping at ${width}px (${scheme})`, async () => {
      const app = await openRail({ width, height: 1100, colorScheme: scheme });
      await app.waitFor("id:leader-task-row-t-188");

      for (const id of ["t-197", "t-198", "t-188"]) {
        const rowBox = app.layout(`id:leader-task-row-${id}`)!;
        const statusBox = app.layout(`id:leader-task-status-${id}`)!;
        expect(rowBox.clipped).toBe(false);
        expect(statusBox.clipped).toBe(false);
        expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(
          rowBox.x + rowBox.width,
        );
      }

      const logo = app.layout("id:leader-task-runtime-t-197-claude")!;
      expect(logo.clipped).toBe(false);
      expect(logo.width).toBe(avatar.sm);

      // Long project name on #188 never collides with status + time on the right.
      const metaLeft = app.layout(
        "id:leader-task-row-t-188 >> text:#188 · yuki-mobile-companion-workspace",
      )!;
      const metaRight = app.layout("id:leader-task-status-t-188")!;
      expect(metaLeft.x + metaLeft.width).toBeLessThanOrEqual(metaRight.x);

      app.dispose();
    });
  }
}

for (const locale of ["zh-CN", "en-US"] as const) {
  for (const width of [390, 280] as const) {
    test(`vertically aligns running rings and review eyes across varying time widths (${locale}, ${width}px)`, async () => {
      const app = await openRail({
        scenario: "alignment",
        locale,
        width,
        height: 1100,
      });
      await app.waitFor("id:leader-task-row-a-inline");

      const expectedTimes =
        locale === "zh-CN"
          ? {
              "a-rev-now": "刚刚",
              "a-rev-min": "59 分钟前",
              "a-rev-hr": "2 小时前",
              "a-rev-day": "10 天前",
              "a-run-sub": "<1 分钟",
              "a-run-3m": "3 分钟",
              "a-run-12m": "12 分钟",
              "a-run-2h": "2 小时",
              "a-run-10d": "10 天",
              "a-run-nomark": "4 分钟",
              "a-inline": "42 分钟前",
            }
          : {
              "a-rev-now": "Just now",
              "a-rev-min": "59 min ago",
              "a-rev-hr": "2 h ago",
              "a-rev-day": "10d ago",
              "a-run-sub": "<1 min",
              "a-run-3m": "3 min",
              "a-run-12m": "12 min",
              "a-run-2h": "2 h",
              "a-run-10d": "10d",
              "a-run-nomark": "4 min",
              "a-inline": "42 min ago",
            };

      const iconSpecs = [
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
      ] as const;

      const anchor = app.layout("id:leader-task-state-review-a-rev-now")!;
      expect(anchor.width).toBe(icon.sm);
      const timeWidths = new Set<number>();

      // Every status icon (ReviewEye and RunningRing) must share the exact same x column.
      for (const spec of iconSpecs) {
        const rowBox = app.layout(`id:leader-task-row-${spec.id}`)!;
        const iconBox = app.layout(
          `id:leader-task-state-${spec.kind}-${spec.id}`,
        )!;
        expect(iconBox.clipped).toBe(false);
        expect(iconBox.x).toBe(anchor.x);
        expect(iconBox.x + iconBox.width).toBe(anchor.x + anchor.width);
        expect(iconBox.x + iconBox.width).toBeLessThanOrEqual(
          rowBox.x + rowBox.width,
        );
      }

      // Time labels stay unclipped, tightly paired to the left of their icon, and span varying widths.
      for (const spec of iconSpecs) {
        const iconBox = app.layout(
          `id:leader-task-state-${spec.kind}-${spec.id}`,
        )!;
        const timeText = expectedTimes[spec.id];
        const timeBox = app.layout(
          `id:leader-task-status-${spec.id} >> text:${timeText}`,
        )!;
        expect(timeBox.clipped).toBe(false);
        expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(iconBox.x);
        expect(iconBox.x - (timeBox.x + timeBox.width)).toBeLessThanOrEqual(
          space[4] + 1,
        );
        timeWidths.add(Math.round(timeBox.width));
      }

      // Sanity check that the fixture actually exercises multiple distinct time label widths.
      expect(timeWidths.size).toBeGreaterThanOrEqual(3);

      // Inline text status row keeps its [label · time] order, readability, and right-edge alignment.
      const inlineLabelText = locale === "zh-CN" ? "已停止" : "Stopped";
      const inlineStatusBox = app.layout("id:leader-task-status-a-inline")!;
      const inlineLabelBox = app.layout(
        `id:leader-task-status-a-inline >> text:${inlineLabelText}`,
      )!;
      const inlineDotBox = app.layout(
        "id:leader-task-status-a-inline >> text:·",
      )!;
      const inlineTimeBox = app.layout(
        `id:leader-task-status-a-inline >> text:${expectedTimes["a-inline"]}`,
      )!;

      expect(inlineStatusBox.clipped).toBe(false);
      expect(inlineLabelBox.clipped).toBe(false);
      expect(inlineTimeBox.clipped).toBe(false);
      expect(inlineLabelBox.x + inlineLabelBox.width).toBeLessThanOrEqual(
        inlineDotBox.x,
      );
      expect(inlineDotBox.x + inlineDotBox.width).toBeLessThanOrEqual(
        inlineTimeBox.x,
      );
      expect(
        Math.abs(
          inlineStatusBox.x + inlineStatusBox.width - (anchor.x + anchor.width),
        ),
      ).toBeLessThanOrEqual(1);

      app.dispose();
    });
  }
}
