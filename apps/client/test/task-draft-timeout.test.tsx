import { expectPresent } from "../../../test/expect-present";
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

test("changes the task branch prefix without changing other settings", async () => {
  const app = await openIt();
  const field = "label:Branch prefix";
  expect(app.value(field)).toBe("yuki");
  await app.clear(field);
  await app.type(field, "refs/heads");
  await app.keyboard.press("enter");
  await app.waitFor("text:Choose a lowercase prefix such as yuki or team/app");
  expect(app.texts().some((text) => text.includes("tasks.setSettings"))).toBe(
    false,
  );
  await app.clear(field);
  await app.type(field, "team/dev");
  await app.keyboard.press("enter");
  await app.waitFor('text:Sent: tasks.setSettings {"branchPrefix":"team/dev"}');
  expect(app.value(field)).toBe("team/dev");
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

test("dispatch options support named agents and installed runtimes per host via reused pickers", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 1550,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("label:Add option to simple");
  for (const tier of ["Simple", "Normal", "Complex", "Ultra"]) {
    expect(app.texts()).toContain(tier);
  }
  // The task tab bar starts on the primary machine, above the global controls.
  expect(app.shows("id:task-host-scope")).toBe(true);
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  expect(expectPresent(app.layout("role:tab[MacBook]")).y).toBeLessThan(
    expectPresent(app.layout("text:Task follow-up")).y,
  );

  // 1. Add a named agent on MacBook: only MacBook's Ada is shown, not Dev Linux's Bob.
  await app.press("label:Add option to simple");
  await app.waitFor("label:Search agents and runtimes");
  expect(app.texts()).toContain("Ada");
  expect(app.texts()).not.toContain("Bob");
  await app.press("label:Ada");
  await app.waitFor("text:Ada");
  expect(app.texts().join(" ")).toContain(
    'tasks.setSettings {"dispatchTiersByHost":{"m-local":{"simple":[{"agentId":"a-ada"}]}}}',
  );

  // 2. Add a bare runtime candidate on MacBook via the reused AgentEditor runtime mode.
  await app.press("label:Add option to simple");
  await app.waitFor("label:Choose runtime and model");
  await app.press("label:Choose runtime and model");
  await app.waitFor("label:Runtime");
  await app.press("label:Runtime");
  await app.press("label:Codex");
  await app.press("label:Model");
  await app.press("label:tiny");
  await app.press("label:Thinking level");
  await app.press("label:low");
  await app.press("label:Apply");
  await app.waitFor("text:Codex · tiny · low");
  expect(app.texts().join(" ")).toContain(
    'tasks.setSettings {"dispatchTiersByHost":{"m-local":{"simple":[{"agentId":"a-ada"},{"runtime":"codex","model":"codex:tiny","thinkingLevel":"low"}]}}}',
  );

  // 3. Switch host to Dev Linux: MacBook's options do not bleed, and only Dev Linux's Bob is offered.
  await app.press("role:tab[Dev Linux]");
  await app.waitUntil(() => !app.texts().includes("Codex · tiny · low"));
  expect(app.accessibility("role:tab[Dev Linux]")?.selected).toBe(true);
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(false);
  expect(
    app.texts().filter((text) => text === "Hidden until you add an option"),
  ).toHaveLength(4);
  await app.press("label:Add option to complex");
  await app.waitFor("label:Search agents and runtimes");
  expect(app.texts()).toContain("Bob");
  expect(app.texts()).not.toContain("Ada");
  await app.press("label:Bob");
  await app.waitFor("text:Bob");
  expect(app.texts().join(" ")).toContain(
    'tasks.setSettings {"dispatchTiersByHost":{"m-dev":{"complex":[{"agentId":"a-bob"}]}}}',
  );

  // 4. Switch back to MacBook: both MacBook candidates are intact and removable.
  await app.press("role:tab[MacBook]");
  await app.waitFor("text:Codex · tiny · low");
  expect(app.texts()).toContain("Ada");
  await app.press("label:Remove option >> nth=0");
  await app.waitUntil(() => !app.texts().includes("Ada"));
  await app.press("label:Remove option");
  await app.waitUntil(() => !app.texts().includes("Codex · tiny · low"));
  expect(app.accessibility("role:tab[Dev Linux]")?.selected).toBe(false);
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
});

test("removing the chosen task host never redirects dispatch or review to the local host", async () => {
  const app = await openIt();
  await app.press("role:tab[Dev Linux]");
  expect(app.accessibility("role:tab[Dev Linux]")?.selected).toBe(true);
  await app.press("label:Remove Dev Linux");
  expect(app.shows("label:Add option to simple")).toBe(false);
  expect(app.shows("label:Default reviewer")).toBe(false);
  expect(app.shows("text:Host no longer available")).toBe(true);
  expect(app.shows(enable)).toBe(true);
  await app.press("role:tab[MacBook]");
  expect(app.shows("label:Add option to simple")).toBe(true);
  expect(app.shows("label:Default reviewer")).toBe(true);
  expect(app.texts()).toContain("Sent: ");
  app.dispose();
});

test("the reviewer preference is unified under the selected host and isolated across hosts", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 1550,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("label:Default reviewer");
  expect(app.texts()).toContain("Automatic");

  // Add a complex tier candidate on MacBook and set MacBook's default reviewer to Complex.
  await app.press("label:Add option to complex");
  await app.waitFor("label:Ada");
  await app.press("label:Ada");
  await app.waitFor("text:Ada");
  await app.press("label:Default reviewer");
  await app.press("label:Complex");
  await app.waitUntil(() =>
    app
      .texts()
      .join(" ")
      .includes(
        'tasks.setSettings {"defaultBugReviewerByHost":{"m-local":{"tier":"complex"}}}',
      ),
  );

  // Switch to Dev Linux: its default reviewer is still Automatic and only Dev Linux's agents appear.
  await app.press("role:tab[Dev Linux]");
  await app.waitFor("label:Default reviewer");
  await app.press("label:Default reviewer");
  await app.press("label:Choose an agent or runtime");
  await app.waitFor("label:Search agents and runtimes");
  expect(app.texts()).toContain("Choose reviewer");
  expect(app.texts()).toContain("Bob");
  expect(app.texts()).not.toContain("Ada");
  await app.press("label:Bob");
  await app.waitUntil(() =>
    app
      .texts()
      .join(" ")
      .includes(
        'tasks.setSettings {"defaultBugReviewerByHost":{"m-dev":{"agentId":"a-bob"}}}',
      ),
  );

  // Switch back to MacBook and reset MacBook's default reviewer to Automatic without affecting Dev Linux.
  await app.press("role:tab[MacBook]");
  await app.waitFor("label:Default reviewer");
  await app.press("label:Default reviewer");
  await app.press("label:Automatic");
  await app.waitUntil(() =>
    app
      .texts()
      .join(" ")
      .includes(
        'tasks.setSettings {"defaultBugReviewerByHost":{"m-local":null}}',
      ),
  );
});

test("custom tier selection prompt saves globally, survives host switches, and resets when cleared", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 1650,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("label:Tier selection prompt");
  await app.type(
    "label:Tier selection prompt",
    "Use simple for tests, ultra for concurrency.",
  );
  // Switching hosts preserves the unsaved prompt draft.
  await app.press("role:tab[Dev Linux]");
  await app.waitFor("label:Tier selection prompt");
  expect(app.value("label:Tier selection prompt")).toBe(
    "Use simple for tests, ultra for concurrency.",
  );
  await app.press("label:Save");
  await app.waitUntil(() =>
    app
      .texts()
      .join(" ")
      .includes(
        'tasks.setSettings {"dispatchPrompt":"Use simple for tests, ultra for concurrency."}',
      ),
  );
  await app.clear("label:Tier selection prompt");
  await app.press("label:Save");
  await app.waitUntil(() =>
    app.texts().join(" ").includes('tasks.setSettings {"dispatchPrompt":""}'),
  );
});
