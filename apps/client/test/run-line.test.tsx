import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/run-line.tsx";

test("a task in progress says its run is running only while it is; once stopped, failed or done, it says that instead", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:Board");
  await app.press("label:Board");
  await app.waitFor("text:Stopped mid-way");
  await app.waitFor("text:Failed outright");
  const texts = app.texts();
  // The running one and the one on an old host: running, for a minute now, in words alone.
  expect(texts.filter((text) => text === "Running 1 min").length).toBe(2);
  // The others: how their run ended, in the task page's words, and never "running".
  expect(texts).toContain("Stopped");
  expect(texts).toContain("Failed");
  expect(texts).toContain("Done");
  expect(texts.filter((text) => /^Running/.test(text ?? "")).length).toBe(2);
  // A dot before the line marks a run that is under way, and only such a run: not one stopped,
  // failed, done or waiting.
  const dot = (id: string) => app.viewStyle(`id:run-dot:${id}`) ?? null;
  expect(dot("t8")).toBeNull();
  expect(dot("t1")).not.toBeNull();
  expect(dot("t5")).not.toBeNull();
  for (const id of ["t2", "t3", "t4", "t6", "t7"]) expect(dot(id)).toBeNull();
  // The card says the run's state above its title.
  const stateAbove = (title: string) => texts[texts.indexOf(title) - 1];
  expect(stateAbove("Never ran")).toBe("In progress");
  expect(stateAbove("Stopped mid-way")).toBe("Stopped");
  expect(stateAbove("Failed outright")).toBe("Failed");
  expect(stateAbove("Done without a word")).toBe("Done");
  // Queued is said as waiting, not running; for a machine that is away, by its name.
  expect(stateAbove("Waits its turn")).toBe("Queued");
  expect(stateAbove("Waits for lab")).toBe("Queued · waiting for lab");
});

test("in Chinese", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "zh-CN",
  });
  await app.waitFor("label:看板");
  await app.press("label:看板");
  await app.waitFor("text:Stopped mid-way");
  const texts = app.texts();
  expect(texts.filter((text) => text === "运行中 1 分钟").length).toBe(2);
  const stateAbove = (title: string) => texts[texts.indexOf(title) - 1];
  expect(stateAbove("Never ran")).toBe("进行中");
  expect(stateAbove("Stopped mid-way")).toBe("已停止");
  expect(stateAbove("Failed outright")).toBe("失败");
  expect(stateAbove("Done without a word")).toBe("已完成");
  expect(stateAbove("Waits its turn")).toBe("排队中");
  expect(stateAbove("Waits for lab")).toBe("排队中 · 等待 lab 连上");
});

test("switching to List preserves the run result and the queue reason on each task", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:List");
  await app.press("label:List");
  await app.waitFor("text:Not part of anything");
  for (const [title, result] of [
    ["Failed outright", "Failed"],
    ["Stopped mid-way", "Stopped"],
    ["Done without a word", "Done"],
    ["Never ran", "In progress"],
    ["Waits its turn", "Queued"],
    ["Waits for lab", "Queued · waiting for lab"],
    ["Runs now", "Running 1 min"],
    ["On an old host", "Running 1 min"],
  ]) {
    expect(app.shows(`label:${title} >> text:${result}`)).toBe(true);
  }
});
