import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/run-line.tsx";

test("a task in progress says its run is running only while it is; once stopped, failed or done, it says that instead", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:List");
  await app.press("label:List");
  await app.waitFor("text:Stopped mid-way");
  await app.waitFor("text:Failed outright");
  const texts = app.texts();
  // The running one and the one on an old host: running, for a minute now, in words alone.
  expect(texts.filter((text) => text === "Running 1 min").length).toBe(2);
  // The others: how their run ended, in the task page's words, and never "running".
  expect(texts).toContain("Stopped");
  expect(texts).toContain("Failed");
  expect(texts).toContain("Done");
  expect(texts.filter((text) => /^Running/u.test(text ?? "")).length).toBe(2);
  // A dot before the line marks a run that is under way, and only such a run: not one stopped,
  // failed, done or waiting.
  const dot = (id: string) => app.viewStyle(`id:run-dot:${id}`) ?? null;
  expect(dot("t8")).toBeNull();
  expect(dot("t1")).not.toBeNull();
  expect(dot("t5")).not.toBeNull();
  for (const id of ["t2", "t3", "t4", "t6", "t7"]) {
    expect(dot(id)).toBeNull();
  }
  for (const [title, result] of [
    ["Never ran", "In progress"],
    ["Stopped mid-way", "Stopped"],
    ["Failed outright", "Failed"],
    ["Done without a word", "Done"],
    ["Waits its turn", "Queued"],
    ["Waits for lab", "Queued · waiting for lab"],
    ["Runs now", "Running 1 min"],
    ["On an old host", "Running 1 min"],
  ]) {
    expect(app.shows(`label:${title} >> text:${result}`)).toBe(true);
  }
});

test("in Chinese", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
  });
  await app.waitFor("label:列表");
  await app.press("label:列表");
  await app.waitFor("text:Stopped mid-way");
  const texts = app.texts();
  expect(texts.filter((text) => text === "运行中 1 分钟").length).toBe(2);
  for (const [title, result] of [
    ["Never ran", "进行中"],
    ["Stopped mid-way", "已停止"],
    ["Failed outright", "失败"],
    ["Done without a word", "已完成"],
    ["Waits its turn", "排队中"],
    ["Waits for lab", "排队中 · 等待 lab 连上"],
    ["Runs now", "运行中 1 分钟"],
    ["On an old host", "运行中 1 分钟"],
  ]) {
    expect(app.shows(`label:${title} >> text:${result}`)).toBe(true);
  }
});
