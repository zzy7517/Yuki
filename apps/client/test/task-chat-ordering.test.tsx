import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/task-chat-ordering.tsx";

const REPORT_1 =
  "首报（北京时间 12/18）| ops-cli 实查 cocome Prometheus，ParseTaskSelectAllQuery 均耗超 100 ms。";
const USER_FOLLOW = "为什么会出现这种情况，你能帮我优化吗。";
const LEADER_STEER =
  "已看到你收到的用户追问。按用户最新要求，原先只读范围可扩展到独立工作树内的针对性优化与测试。";
const REPORT_2 =
  "再汇报：已核对 24 小时分布与 SQL 索引，正在工作树内验证针对性优化。";
const FINAL_REPORT =
  "最终汇报：已完成 SQL 查询优化与回归测试，平均耗时降至 18 ms。";
const POST_LEADER = "已复核优化结论，请准备收尾。";
const RUN_2_PROGRESS = "第二轮进度：正在核对告警规则配置。";

test("Task #105 live sequence (same name & same agent ID): strict chronological order, distinct Leader/Executor roles, live progress at bottom, and Stop targets active run", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1200,
    height: 1600,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/same-id-live",
  });

  await app.waitFor(`text:${REPORT_1}`);
  await app.waitFor(`text:${REPORT_2}`);

  const assertChronologicalLive = () => {
    // No duplicate or missing messages.
    expect(app.count(`text:${REPORT_1}`)).toBe(1);
    expect(app.count(`text:${USER_FOLLOW}`)).toBe(1);
    expect(app.count(`text:${LEADER_STEER}`)).toBe(1);
    expect(app.count(`text:${REPORT_2}`)).toBe(1);
    expect(app.count("id:progress-report")).toBe(2);
    expect(app.count("id:steered-insert")).toBe(2);

    // Distinct text role badges beside real name "小万" (never altering agent name).
    expect(app.shows("id:reply-meta >> text:小万")).toBe(true);
    expect(app.shows("id:reply-meta >> text: · 执行者")).toBe(true);
    expect(app.shows("id:progress-report >> nth=0 >> text:小万")).toBe(true);
    expect(app.shows("id:progress-report >> nth=0 >> text: · 执行者")).toBe(
      true,
    );
    expect(app.shows(`id:progress-report >> nth=0 >> text:${REPORT_1}`)).toBe(
      true,
    );
    expect(app.shows("id:steered-insert-meta >> text:小万")).toBe(true);
    expect(app.shows("id:steered-insert-meta >> text: · Leader")).toBe(true);
    expect(app.shows("id:reply-resumed-meta >> text:小万")).toBe(true);
    expect(app.shows("id:reply-resumed-meta >> text: · 执行者")).toBe(true);

    // Report 1 is NEVER placed inside Leader's steered insert.
    expect(app.shows(`id:steered-insert >> text:${REPORT_1}`)).toBe(false);

    // Strict vertical chronological ordering from top to bottom:
    // 14:08 reply-meta < 14:09 progress #1 < 14:10 user insert < 14:10 Leader steer
    // < resumed executor header < 14:11 progress #2 < live process window (with Stop) < View more
    const startHeaderY = expectPresent(app.layout("id:reply-meta")).y;
    const report1Box = expectPresent(app.layout("id:progress-report >> nth=0"));
    const report1TextY = expectPresent(app.layout(`text:${REPORT_1}`)).y;
    const userInsertY = expectPresent(app.layout(`text:${USER_FOLLOW}`)).y;
    const leaderHeaderY = expectPresent(app.layout("id:steered-insert-meta")).y;
    const leaderTextY = expectPresent(app.layout(`text:${LEADER_STEER}`)).y;
    const report2Box = expectPresent(app.layout("id:progress-report >> nth=1"));
    const report2TextY = expectPresent(app.layout(`text:${REPORT_2}`)).y;
    const liveWindow = expectPresent(app.layout("id:process-window"));
    const viewMoreY = expectPresent(app.layout("label:查看全部")).y;

    expect(startHeaderY).toBeLessThan(report1Box.y);
    expect(report1Box.y).toBeLessThan(report1TextY);
    expect(report1Box.y + report1Box.height).toBeLessThanOrEqual(userInsertY);
    expect(userInsertY).toBeLessThan(leaderHeaderY);
    expect(leaderHeaderY).toBeLessThan(leaderTextY);
    expect(leaderTextY).toBeLessThan(report2Box.y);
    expect(report2Box.y).toBeLessThan(report2TextY);
    expect(report2Box.y + report2Box.height).toBeLessThanOrEqual(liveWindow.y);
    expect(liveWindow.y).toBeLessThan(viewMoreY);

    // Exactly one Stop button, on the active live process window at the bottom.
    expect(app.count("label:停止")).toBe(1);
    expect(app.shows("id:process-window >> label:停止")).toBe(true);
    expect(app.shows("id:process-earlier >> label:停止")).toBe(false);
  };

  assertChronologicalLive();

  // Streaming more steps keeps the live process below 14:11 report without moving earlier items.
  await app.press("id:process-window >> label:思考过程");
  await app.press("label:Stream more");
  await app.waitFor("text:commandExecution · ops-cli verify cocome-index");
  assertChronologicalLive();

  // Simulating reconnect/refresh while live preserves exact order and roles.
  await app.press("label:Reconnect");
  await app.waitFor(`text:${REPORT_2}`);
  assertChronologicalLive();

  // Stop targets active run r1.
  await app.press("label:停止");
  await app.waitFor(
    'text:conversations.stop {"conversationId":"task-105-chat","messageId":"r1"}',
  );

  // Finishing r1 puts the final summary at the very bottom and removes Stop.
  await app.press("label:Finish run");
  await app.waitFor(`text:${FINAL_REPORT}`);
  expect(app.count("label:停止")).toBe(0);
  expect(app.count(`text:${REPORT_1}`)).toBe(1);
  expect(app.count(`text:${LEADER_STEER}`)).toBe(1);
  expect(app.count(`text:${REPORT_2}`)).toBe(1);
  expect(app.count(`text:${FINAL_REPORT}`)).toBe(1);
  expect(expectPresent(app.layout(`text:${REPORT_1}`)).y).toBeLessThan(
    expectPresent(app.layout(`text:${USER_FOLLOW}`)).y,
  );
  expect(expectPresent(app.layout(`text:${USER_FOLLOW}`)).y).toBeLessThan(
    expectPresent(app.layout(`text:${LEADER_STEER}`)).y,
  );
  expect(expectPresent(app.layout(`text:${LEADER_STEER}`)).y).toBeLessThan(
    expectPresent(app.layout(`text:${REPORT_2}`)).y,
  );
  expect(expectPresent(app.layout(`text:${REPORT_2}`)).y).toBeLessThan(
    expectPresent(app.layout(`text:${FINAL_REPORT}`)).y,
  );

  // Starting a second run keeps r1 finished and points active running state + Stop to r2.
  await app.press("label:Start run 2");
  await app.waitFor(`text:${RUN_2_PROGRESS}`);
  expect(app.count("label:停止")).toBe(1);
  expect(expectPresent(app.layout(`text:${FINAL_REPORT}`)).y).toBeLessThan(
    expectPresent(app.layout(`text:${POST_LEADER}`)).y,
  );
  expect(expectPresent(app.layout(`text:${POST_LEADER}`)).y).toBeLessThan(
    expectPresent(app.layout(`text:${RUN_2_PROGRESS}`)).y,
  );
  expect(expectPresent(app.layout(`text:${RUN_2_PROGRESS}`)).y).toBeLessThan(
    expectPresent(app.layout("id:process-window")).y,
  );
  await app.press("label:停止");
  await app.waitFor(
    'text:conversations.stop {"conversationId":"task-105-chat","messageId":"r2"}',
  );
});

for (const scenario of [
  "same-id-finished",
  "same-id-legacy-finished",
] as const) {
  test(`reopening finished Task #105 (${scenario}) preserves order, roles, post-run Leader note, and View more replay`, async () => {
    const app = await open(fixture, {
      platform: "macos",
      width: 1200,
      height: 1600,
      locale: "zh-CN",
      urlScheme: `yuki://fixture/${scenario}`,
    });

    await app.waitFor(`text:${FINAL_REPORT}`);
    await app.waitFor(`text:${POST_LEADER}`);

    expect(app.count(`text:${REPORT_1}`)).toBe(1);
    expect(app.count(`text:${USER_FOLLOW}`)).toBe(1);
    expect(app.count(`text:${LEADER_STEER}`)).toBe(1);
    expect(app.count(`text:${REPORT_2}`)).toBe(1);
    expect(app.count(`text:${FINAL_REPORT}`)).toBe(1);
    expect(app.count(`text:${POST_LEADER}`)).toBe(1);
    expect(app.count("label:停止")).toBe(0);

    // Order matches live execution identically.
    const r1Y = expectPresent(app.layout(`text:${REPORT_1}`)).y;
    const u2Y = expectPresent(app.layout(`text:${USER_FOLLOW}`)).y;
    const l1Y = expectPresent(app.layout(`text:${LEADER_STEER}`)).y;
    const r2Y = expectPresent(app.layout(`text:${REPORT_2}`)).y;
    const finalY = expectPresent(app.layout(`text:${FINAL_REPORT}`)).y;
    const postY = expectPresent(app.layout(`text:${POST_LEADER}`)).y;
    expect(r1Y).toBeLessThan(u2Y);
    expect(u2Y).toBeLessThan(l1Y);
    expect(l1Y).toBeLessThan(r2Y);
    expect(r2Y).toBeLessThan(finalY);
    expect(finalY).toBeLessThan(postY);

    // Both steered Leader note and post-run Leader note show Leader role; executor shows 执行者.
    expect(app.shows("id:steered-insert-meta >> text: · Leader")).toBe(true);
    expect(app.shows("id:progress-report >> nth=0 >> text: · 执行者")).toBe(
      true,
    );
    expect(app.shows("id:reply-meta >> nth=1 >> text: · Leader")).toBe(true);

    // Opening "查看全部" (savedLog fallback) also distinguishes Executor and Leader roles.
    await app.press("label:这一轮做了什么 >> nth=0");
    await app.waitFor("label:查看全部");
    await app.press("label:查看全部");
    await app.waitFor("text:小万 · 执行者");
    expect(app.shows("text:小万 · Leader")).toBe(true);
  });
}

test("legacy live Task #105 DB rows without taskRole/joinedReplies/progressFor* still render chronologically with distinct roles", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1200,
    height: 1600,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/same-id-legacy-live",
  });

  await app.waitFor(`text:${REPORT_1}`);
  await app.waitFor(`text:${REPORT_2}`);

  expect(app.shows(`id:steered-insert >> text:${REPORT_1}`)).toBe(false);
  expect(app.shows("id:steered-insert-meta >> text: · Leader")).toBe(true);
  expect(app.shows("id:progress-report >> nth=0 >> text: · 执行者")).toBe(true);
  expect(expectPresent(app.layout(`text:${REPORT_1}`)).y).toBeLessThan(
    expectPresent(app.layout(`text:${USER_FOLLOW}`)).y,
  );
  expect(expectPresent(app.layout(`text:${USER_FOLLOW}`)).y).toBeLessThan(
    expectPresent(app.layout(`text:${LEADER_STEER}`)).y,
  );
  expect(expectPresent(app.layout(`text:${LEADER_STEER}`)).y).toBeLessThan(
    expectPresent(app.layout(`text:${REPORT_2}`)).y,
  );
  expect(expectPresent(app.layout(`text:${REPORT_2}`)).y).toBeLessThan(
    expectPresent(app.layout("id:process-window")).y,
  );
});

for (const scenario of [
  "different-executor",
  "same-name-different-id",
] as const) {
  test(`English locale and ${scenario}: localized Executor/Leader badges and chronological order hold`, async () => {
    const app = await open(fixture, {
      platform: "macos",
      width: 1200,
      height: 1600,
      locale: "en-US",
      urlScheme: `yuki://fixture/${scenario}`,
    });

    await app.waitFor(`text:${REPORT_1}`);
    await app.waitFor(`text:${REPORT_2}`);

    const executorName =
      scenario === "different-executor" ? "cursor devbox" : "小万";
    expect(app.shows(`id:reply-meta >> text:${executorName}`)).toBe(true);
    expect(app.shows("id:reply-meta >> text: · Executor")).toBe(true);
    expect(app.shows("id:steered-insert-meta >> text:小万")).toBe(true);
    expect(app.shows("id:steered-insert-meta >> text: · Leader")).toBe(true);
    expect(expectPresent(app.layout(`text:${REPORT_1}`)).y).toBeLessThan(
      expectPresent(app.layout(`text:${USER_FOLLOW}`)).y,
    );
    expect(expectPresent(app.layout(`text:${USER_FOLLOW}`)).y).toBeLessThan(
      expectPresent(app.layout(`text:${LEADER_STEER}`)).y,
    );
    expect(expectPresent(app.layout(`text:${LEADER_STEER}`)).y).toBeLessThan(
      expectPresent(app.layout(`text:${REPORT_2}`)).y,
    );
    expect(expectPresent(app.layout(`text:${REPORT_2}`)).y).toBeLessThan(
      expectPresent(app.layout("id:process-window")).y,
    );
  });
}

for (const phase of ["waiting", "done"]) {
  test(`Task #163 keeps pre-start Leader records above the reserved reply and its two inserts (${phase})`, async () => {
    const app = await open("./fixtures/task-chat-wait.tsx", {
      platform: "macos",
      width: 1200,
      height: 2000,
      locale: "zh-CN",
      urlScheme: `yuki://fixture/${phase}`,
    });
    const first = "text:请核对项目入口";
    const second = "text:目标是去掉单独的项目leader哈。";
    const notes = [1, 2, 3, 4, 5].map((i) => `text:评审留言 ${i}`);
    const order = (live: boolean, streamed = false) => {
      const segment = live ? "id:process-earlier" : "label:这一轮做了什么";
      const selectors = [
        "text:等待依赖后评审",
        ...notes,
        `${segment} >> nth=0`,
        first,
        `${segment} >> nth=1`,
        second,
        ...(live && streamed ? ["text:最后确认移除结果。"] : []),
        ...(live
          ? ["id:process-window"]
          : [`${segment} >> nth=2`, "text:评审完成", "text:验收留言"]),
      ];
      const positions = selectors.map((s) => {
        const box = app.layout(s);
        expect(box).toBeDefined();
        return box?.y ?? -1;
      });

      for (const selector of selectors) {
        expect(app.count(selector)).toBe(1);
      }
      expect(positions).toEqual([...new Set(positions)].sort((a, b) => a - b));
      expect(app.count("id:steered-insert")).toBe(2);
      expect(app.count("id:progress-report")).toBe(0);
      expect(app.count(segment)).toBe(live ? 2 : 3);
      expect(app.count("id:process-window")).toBe(live ? 1 : 0);
      expect(app.shows("id:process-window >> label:停止")).toBe(live);
      expect(app.count("id:reply-meta >> text:codex")).toBe(live ? 5 : 6);
      expect(app.count("id:reply-meta >> text:pi")).toBe(1);
      expect(app.count("id:reply-meta >> text: · Leader")).toBe(live ? 5 : 6);
      expect(app.shows("id:reply-meta >> text: · 执行者")).toBe(true);
      expect(app.count("id:reply-resumed-meta >> text: · 执行者")).toBe(2);
      expect(app.count("label:停止")).toBe(live ? 1 : 0);
    };
    if (phase === "waiting") {
      await app.waitFor("text:评审留言 5");
      expect(app.shows("id:process-window >> text:排队中")).toBe(true);
      expect(app.count("id:steered-insert")).toBe(0);
      await app.press("label:Start");
      await app.waitFor(second);
      order(true);
      for (const reconnect of [false, true]) {
        if (reconnect) {
          await app.press("label:Disconnect");
        }
        await app.press("label:Stream");
        await app.waitFor("id:process-window >> label:思考过程");
        await app.press("id:process-window >> label:思考过程");
        await app.waitFor(
          "id:process-window >> text:commandExecution · check-removal",
        );
        order(true, true);
        await app.press("id:process-window >> label:思考过程");
      }
      await app.press("id:process-window >> label:停止");
      await app.waitFor(
        'text:conversations.stop {"conversationId":"review-chat","messageId":"reserved"}',
      );
      await app.press("label:Finish");
    }
    await app.waitFor("text:评审完成");
    order(false);
  });
}

test("new causal task timeline renders queued/starting tail indicator below mixed pre-start messages and transitions seamlessly to live reply (#239)", async () => {
  const app = await open("./fixtures/task-chat-wait.tsx", {
    platform: "macos",
    width: 1200,
    height: 2000,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/causal",
  });
  const first = "text:请核对项目入口";
  const second = "text:目标是去掉单独的项目leader哈。";
  const notes = [1, 2, 3, 4, 5].map((i) => `text:评审留言 ${i}`);

  // Queued: pending tail indicator sits below all pre-start mixed messages (steer/record/queue/user).
  await app.waitFor("text:评审留言 5");
  expect(app.shows("id:pending-task-run >> text:排队中")).toBe(true);
  expect(app.count("id:process-window")).toBe(1);
  expect(expectPresent(app.layout("text:评审留言 5")).y).toBeLessThan(
    expectPresent(app.layout("id:pending-task-run")).y,
  );
  await app.press("id:pending-task-run >> label:停止");
  await app.waitFor('text:tasks.interrupt {"taskId":"review","runId":"run"}');

  // Starting: switches indicator label to 启动中 while staying below pre-start messages.
  await app.press("label:Starting");
  await app.waitFor("id:pending-task-run >> text:启动中");
  expect(expectPresent(app.layout("text:评审留言 5")).y).toBeLessThan(
    expectPresent(app.layout("id:pending-task-run")).y,
  );

  // Start: pending tail indicator is replaced cleanly by the real working reply row.
  await app.press("label:Start");
  await app.waitFor(second);
  expect(app.count("id:pending-task-run")).toBe(0);
  expect(app.count("id:process-window")).toBe(1);
  const livePositions = [
    "text:等待依赖后评审",
    ...notes,
    "id:process-earlier >> nth=0",
    first,
    "id:process-earlier >> nth=1",
    second,
    "id:process-window",
  ].map((s) => expectPresent(app.layout(s)).y);
  expect(livePositions).toEqual(
    [...new Set(livePositions)].sort((a, b) => a - b),
  );
  await app.press("id:process-window >> label:停止");
  await app.waitFor(
    'text:conversations.stop {"conversationId":"review-chat","messageId":"reserved"}',
  );

  // Finish: keeps strict causal order with post-run comment at bottom.
  await app.press("label:Finish");
  await app.waitFor("text:评审完成");
  const donePositions = [
    "text:等待依赖后评审",
    ...notes,
    "label:这一轮做了什么 >> nth=0",
    first,
    "label:这一轮做了什么 >> nth=1",
    second,
    "label:这一轮做了什么 >> nth=2",
    "text:评审完成",
    "text:验收留言",
  ].map((s) => expectPresent(app.layout(s)).y);
  expect(donePositions).toEqual(
    [...new Set(donePositions)].sort((a, b) => a - b),
  );
});

test("reopening legacy #239 DB rows keeps pre-start steer, record, queue, and user messages above the reply and its mid-run steers", async () => {
  const app = await open("./fixtures/task-chat-wait.tsx", {
    platform: "macos",
    width: 1200,
    height: 2000,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/legacy-239",
  });
  await app.waitFor("text:评审完成");
  const selectors = [
    "text:等待依赖后评审",
    ...[1, 2, 3, 4, 5].map((i) => `text:评审留言 ${i}`),
    "label:这一轮做了什么 >> nth=0",
    "text:请核对项目入口",
    "label:这一轮做了什么 >> nth=1",
    "text:目标是去掉单独的项目leader哈。",
    "label:这一轮做了什么 >> nth=2",
    "text:评审完成",
    "text:验收留言",
  ];
  const positions = selectors.map((s) => expectPresent(app.layout(s)).y);
  expect(positions).toEqual([...new Set(positions)].sort((a, b) => a - b));
  expect(app.count("id:steered-insert")).toBe(2);
});
