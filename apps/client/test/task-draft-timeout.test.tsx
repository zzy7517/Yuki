import { expect, open, test as registerTest } from "nsh/test";

// nsh awaits async test bodies even though its generated declaration only says void.
const test: (name: string, body: () => Promise<void>) => void = registerTest;

// Settings > Tasks > Task drafts: a draft nobody answers is accepted or discarded by the host after
// a number of minutes. Off, 10 minutes and discard until the user says otherwise; a change goes to
// the host at once and a number outside 1 to 1440 is refused before it is sent.
const fixture = "./fixtures/task-draft-timeout.tsx";
const enable = "label:Handle unanswered drafts automatically";
const minutes = "label:Wait before handling";
const action = "label:When time is up";

async function openIt(locale = "en-US", ready = enable) {
  const app = await open(fixture, {
    width: 1024,
    height: 900,
    locale,
    platform: "web",
  });
  await app.waitFor(ready);
  return app;
}

test("shows the three settings with their defaults, and sends nothing yet", async () => {
  const app = await openIt();
  expect(app.texts()).toContain("Task drafts");
  expect(app.value(minutes)).toBe("10");
  expect(app.texts()).toContain("Discard the draft");
  expect(app.texts().some((text) => text.includes("tasks.setSettings"))).toBe(
    false,
  );
});

test("creating tasks directly is its own switch, off until the user turns it on", async () => {
  const app = await openIt();
  const write = "label:Create tasks directly";
  expect(app.texts()).toContain("Create tasks directly");
  expect(app.accessibility(write)?.checked).toBe("false");
  await app.press(write);
  await app.waitFor(
    'text:Sent: tasks.setSettings {"createTasksDirectly":true}',
  );
  expect(app.accessibility(write)?.checked).toBe("true");
});

test("the switch is sent alone and the host's answer is shown", async () => {
  const app = await openIt();
  await app.press(enable);
  await app.waitFor(
    'text:Sent: tasks.setSettings {"draftTimeout":{"enabled":true}}',
  );
});

test("a whole number of minutes in range is sent, anything else is refused with the range", async () => {
  const app = await openIt();
  await app.clear(minutes);
  await app.type(minutes, "45");
  await app.keyboard.press("enter");
  await app.waitFor(
    'text:Sent: tasks.setSettings {"draftTimeout":{"minutes":45}}',
  );

  for (const bad of ["0", "1441", "2.5", "abc"]) {
    await app.clear(minutes);
    await app.type(minutes, bad);
    await app.keyboard.press("enter");
    await app.waitFor("text:Enter a whole number of minutes from 1 to 1440.");
  }
  // Nothing but the one good change went out, and the field shows what the host kept.
  expect(app.texts()).toContain(
    'Sent: tasks.setSettings {"draftTimeout":{"minutes":45}}',
  );
  expect(app.value(minutes)).toBe("45");
});

test("the action is chosen from the menu and sent alone; the hint says accepting starts the task", async () => {
  const app = await openIt();
  expect(app.texts().join(" ")).toContain("starts it at once");
  await app.press(action);
  await app.press("label:Accept the draft");
  await app.waitFor(
    'text:Sent: tasks.setSettings {"draftTimeout":{"action":"accept"}}',
  );
});

test("is in Chinese too", async () => {
  const app = await openIt("zh-CN", "label:自动处理超时未答复的草稿");
  expect(app.texts()).toContain("任务草稿");
  expect(app.texts()).toContain("丢弃草稿");
  expect(app.texts()).toContain("直接创建任务");
});

test("dispatch options round trip through task settings and can be edited and cleared", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 1450,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("label:Add option to simple");
  for (const tier of ["Simple", "Normal", "Complex", "Ultra"]) {
    expect(app.texts()).toContain(tier);
  }
  await app.press("label:Add option to simple");
  await app.press("label:Runtime");
  await app.press("label:Codex");
  await app.type("label:Model", "tiny");
  await app.press("label:Thinking level");
  await app.press("label:low");
  await app.press("label:Save option");
  await app.waitFor("text:Codex · tiny · low");
  expect(app.texts().join(" ")).toContain(
    'tasks.setSettings {"dispatchTiers":{"simple":[{"runtime":"codex","model":"tiny","thinkingLevel":"low"}]}}',
  );
  await app.press("label:Edit option");
  await app.clear("label:Model");
  await app.type("label:Model", "large");
  await app.press("label:Save option");
  await app.waitFor("text:Codex · large · low");
  await app.press("label:Add option to simple");
  await app.press("label:Save option");
  await app.waitFor("text:Claude Code · Runtime default · Model default");
  expect(app.texts()).toContain("Codex · large · low");
  await app.press("label:Remove option >> nth=0");
  await app.waitUntil(() => !app.texts().includes("Codex · large · low"));
  await app.press("label:Remove option");
  expect(app.texts().join(" ")).toContain(
    'tasks.setSettings {"dispatchTiers":{"simple":[]}}',
  );
  expect(
    app.texts().filter((text) => text === "Hidden until you add an option"),
  ).toHaveLength(4);
});

test("the reviewer preference only chooses a reviewer and can be reset", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 1550,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("label:Default reviewer");
  expect(app.texts()).toContain("Automatic");
  await app.press("label:Add option to complex");
  await app.press("label:Save option");
  await app.waitFor("text:Claude Code · Runtime default · Model default");
  await app.press("label:Default reviewer");
  await app.press("label:Complex");
  await app.waitUntil(() =>
    app
      .texts()
      .join(" ")
      .includes('tasks.setSettings {"defaultBugReviewer":{"tier":"complex"}}'),
  );
  await app.press("label:Default reviewer");
  await app.press("label:Automatic");
  await app.waitUntil(() =>
    app
      .texts()
      .join(" ")
      .includes('tasks.setSettings {"defaultBugReviewer":null}'),
  );
  await app.press("label:Default reviewer");
  await app.press("label:Choose an agent or runtime");
  await app.waitFor("label:Search agents and runtimes");
  expect(app.texts()).toContain("Choose reviewer");
});
