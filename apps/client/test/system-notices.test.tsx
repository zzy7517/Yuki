import { avatar, space } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

import { test as asyncTest } from "./async-test";

// A group's system rows say what happened in the reader's language, naming agents as they are
// called now; an event the client does not know keeps the host's words; Captain's proposal stays a
// card. How a notice looks is shown in the PR with a real browser.

const fixture = "./fixtures/system-notices.tsx";

const english = [
  "Ada is now the steward.",
  "Bob is now the steward, taking over from Ada.",
  "Bob left the chat; it has no steward now.",
  "Cy is no longer the steward.",
  "This message has used its 5 wake-ups; later @mentions stay in the conversation and wake nobody until you write again.",
  "Created by Captain",
  "Routine “Weekly digest” sent a report: Five launches",
  "Requested · Create PR · team/api · yuki/add-login → main",
  "Auto-delivery · Report CI success · team/api#42 · yuki/add-login",
];

const chinese = [
  "Ada 成为主理人。",
  "Bob 成为主理人，接替 Ada。",
  "Bob 退出了这个聊天，现在没有主理人。",
  "Cy 不再是主理人。",
  "这条消息已经用完 5 次唤醒；之后的 @ 只记入对话，等你再发言才会唤醒。",
  "由 Captain 创建",
  "定时任务「Weekly digest」发来汇报：Five launches",
  "已请求创建 PR · team/api · yuki/add-login → main",
  "自动交付 · 汇报 CI 通过 · team/api#42 · yuki/add-login",
];

const unknown = "The launch checklist was archived by the host.";

for (const [locale, lines] of [
  ["en-US", english],
  ["zh-CN", chinese],
] as const) {
  test(`each event reads in the reader's language (${locale})`, async () => {
    const app = await open(fixture, { width: 1440, height: 1400, locale });
    for (const line of lines) expect(app.shows(`text:${line}`)).toBe(true);
    expect(app.shows(`text:${unknown}`)).toBe(true);
    // The host's English for a known event is not what the reader sees.
    expect(app.shows("text:Created by Captain.")).toBe(false);
  });
}

test("a renamed agent's notices use its new name", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 1400,
    locale: "en-US",
  });
  await app.press("Rename Bob");
  expect(app.shows("text:Bea is now the steward, taking over from Ada.")).toBe(
    true,
  );
  expect(app.shows("text:Bea left the chat; it has no steward now.")).toBe(
    true,
  );
});

test("Captain's proposal stays a card, not a notice", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 1400,
    locale: "en-US",
  });
  expect(app.shows("text:Docs revamp")).toBe(true);
  expect(app.shows("text:Create")).toBe(true);
  expect(app.shows("text:Reject")).toBe(true);
  expect(
    app.shows(
      'text:Captain proposed the group "Docs revamp". It is made when the user confirms it.',
    ),
  ).toBe(false);
});

test("a notice is one centred line with the face of the member it is about, and takes less room than a message", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 1400,
    locale: "en-US",
  });
  const centre = (box: { x: number; width: number }) => box.x + box.width / 2;
  /** The notice's own middle, and that of its words, as drawn. */
  const middles = (index: number, words: string) => {
    const notice = expectPresent(
      app.layout(`id:system-notice >> nth=${index}`),
    );
    const text = expectPresent(app.layout(`text:${words}`));
    return { notice, text, offset: centre(text) - centre(notice) };
  };
  // A short notice is one line tall. With a face before its words, they sit half a face and
  // its gap right of the middle; without one, on it.
  const aside = (avatar.sm + space[8]) / 2;
  const about = middles(0, "Ada is now the steward.");
  expect(about.notice.height).toBeLessThanOrEqual(space[24]);
  expect(Math.abs(about.offset - aside)).toBeLessThanOrEqual(1);
  const plain = middles(6, "The launch checklist was archived by the host.");
  expect(plain.notice.height).toBeLessThanOrEqual(space[24]);
  expect(Math.abs(plain.offset)).toBeLessThanOrEqual(1);
  // A long one wraps, and its words are centred in the lines.
  const long = middles(
    4,
    "This message has used its 5 wake-ups; later @mentions stay in the conversation and wake nobody until you write again.",
  );
  expect(long.notice.height).toBeGreaterThan(space[24]);
  expect(Math.abs(long.offset)).toBeLessThanOrEqual(1);
  // A notice about a member shows its small face; one about nobody shows none.
  expect(app.count("id:notice-face")).toBe(4);
  expect(app.shows("id:system-notice >> nth=4 >> id:notice-face")).toBe(false);
  expect(app.shows("id:system-notice >> nth=0 >> id:notice-face")).toBe(true);
});

for (const [locale, expected] of [
  ["en-US", "New session · Context cleared"],
  ["zh-CN", "新会话 · 上下文已清空"],
] as const) {
  test(`context_cleared renders a centred horizontal divider (${locale})`, async () => {
    const app = await open(fixture, { width: 1440, height: 1400, locale });
    expect(app.shows("id:context-cleared-divider")).toBe(true);
    expect(app.shows(`id:context-cleared-divider >> text:${expected}`)).toBe(
      true,
    );
    const divider = expectPresent(app.layout("id:context-cleared-divider"));
    const label = expectPresent(
      app.layout(`id:context-cleared-divider >> text:${expected}`),
    );
    expect(divider.height).toBe(28);
    const dividerMid = divider.x + divider.width / 2;
    const labelMid = label.x + label.width / 2;
    expect(Math.abs(labelMid - dividerMid)).toBeLessThanOrEqual(1);
    expect(divider.width).toBeGreaterThan(label.width + 80);
  });
}

for (const [locale, singleHeading, batchHeading] of [
  ["en-US", "Task #461 question", "2 task updates"],
  ["zh-CN", "任务 #461 请示", "2 条任务更新"],
] as const) {
  asyncTest(
    `worker_question and worker_batch render as collapsed disclosure cards (${locale})`,
    async () => {
      const app = await open(fixture, { width: 1440, height: 1400, locale });
      expect(app.count("id:worker-update-card")).toBe(2);
      expect(app.shows(`text:${singleHeading}`)).toBe(true);
      expect(app.shows(`text:${batchHeading}`)).toBe(true);
      expect(app.shows("text:not a user instruction")).toBe(false);
      expect(app.shows("id:worker-update-body")).toBe(false);

      await app.press("id:worker-update-card >> nth=0 >> role:button");
      await app.waitFor("id:worker-update-body");
      expect(app.shows("text:生产配置仍写死旧域名。")).toBe(true);
      expect(app.shows("text:not a user instruction")).toBe(false);
      expect(app.shows("text:comment_task #461")).toBe(false);

      await app.press("id:worker-update-card >> nth=1 >> role:button");
      expect(app.shows("text:接口逻辑已核对完成。")).toBe(true);
      expect(app.shows("text:是否删除旧配置？")).toBe(true);
    },
  );
}

for (const [
  locale,
  introHeading,
  wakeFromHeading,
  wakeBatchHeading,
  reviveHeading,
  nudgeHeading,
] of [
  [
    "en-US",
    "Swarm brief",
    "Swarm mention from web",
    "2 swarm mentions",
    "Swarm session resumed",
    "Swarm follow-up",
  ],
  [
    "zh-CN",
    "蜂群简报",
    "来自 web 的蜂群点名",
    "2 条蜂群点名",
    "蜂群会话已恢复",
    "蜂群跟进提醒",
  ],
] as const) {
  asyncTest(
    `swarm_delivery renders all 4 delivery kinds as collapsed disclosure cards (${locale})`,
    async () => {
      const app = await open("./fixtures/swarm-panel.tsx", {
        width: 1440,
        height: 1400,
        locale,
        storage: { scenario: "notices" },
      });
      await app.waitFor("id:swarm-delivery-card-intro");
      expect(app.shows("id:swarm-delivery-card-intro")).toBe(true);
      expect(app.count("id:swarm-delivery-card-wake")).toBe(2);
      expect(app.shows("id:swarm-delivery-card-revive")).toBe(true);
      expect(app.shows("id:swarm-delivery-card-nudge")).toBe(true);

      expect(app.shows(`text:${introHeading}`)).toBe(true);
      expect(app.shows(`text:${wakeFromHeading}`)).toBe(true);
      expect(app.shows(`text:${wakeBatchHeading}`)).toBe(true);
      expect(app.shows(`text:${reviveHeading}`)).toBe(true);
      expect(app.shows(`text:${nudgeHeading}`)).toBe(true);
      expect(app.shows("id:swarm-delivery-body")).toBe(false);

      await app.press("id:swarm-delivery-card-intro >> role:button");
      await app.waitFor("id:swarm-delivery-body");
      expect(app.shows("text:You own the token verifier audit.")).toBe(true);

      await app.press("id:swarm-delivery-card-nudge >> role:button");
      expect(
        app.shows("text:No post since last wake; please report status."),
      ).toBe(true);

      app.dispose();
    },
  );
}
