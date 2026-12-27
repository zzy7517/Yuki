import { type App, expect, open } from "nsh/test";
import { test } from "./async-test";

const entry = "id:composer-new-subtask";
const request = "label:Subtask request";
const openTask = async (scenario: string, width = 1440): Promise<App> =>
  open("./fixtures/task-workspace.tsx", {
    width,
    height: 860,
    locale: "en-US",
    platform: "web",
    storage: { scenario },
  });
const sent = (app: App): string =>
  app.texts().find((one) => one.startsWith("Sent:")) ?? "";

test("a task can ask its own agent for one subtask without overwriting the chat draft", async () => {
  const app = await openTask("subtask-auto");
  await app.waitFor("id:editor");
  await app.type("id:editor", "Unsent draft");
  expect(app.shows(entry)).toBe(true);
  const button = app.layout(entry);
  const usage = app.layout("id:composer-metric-usage");
  expect(button && usage && button.x >= usage.x + usage.width).toBe(true);
  await app.press(entry);
  await app.waitFor(request);
  expect(app.enabled("label:Create directly")).toBe(false);
  expect(app.enabled("label:Ask agent to create")).toBe(false);
  await app.type(request, "Cover the login flow");
  await app.press("label:Ask agent to create");
  await app.waitUntil(() => !app.shows(request));
  expect(app.value("id:editor")).toBe("Unsent draft");
  const log = sent(app);
  expect(log.split("conversations.send").length).toBe(2);
  expect(log).toContain('"conversationId":"execution"');
  expect(log).toContain('"expectedAgentId":"ada"');
  expect(log).toContain('"mode":"steer"');
  expect(log).toContain("create_subtask");
  expect(log).toContain("exactly one");
  expect(log).toContain("Cover the login flow");
  expect(log).not.toContain("Unsent draft");
  expect(log).not.toContain("tasks.createSubtask");
});

test("the default draft flow preserves the request and only sends it on explicit submission", async () => {
  const app = await open("./fixtures/task-workspace.tsx", {
    width: 1024,
    height: 768,
    locale: "zh-CN",
    platform: "web",
    storage: { scenario: "subtask-draft" },
  });
  await app.waitFor("label:新建子任务");
  await app.press(entry);
  await app.type("label:子任务需求", "   ");
  expect(app.enabled("label:让智能体拟稿")).toBe(false);
  expect(app.enabled("label:直接创建")).toBe(false);
  await app.keyboard.press("Escape");
  await app.waitUntil(() => !app.shows("label:子任务需求"));
  expect(sent(app)).not.toContain("conversations.send");
  expect(sent(app)).not.toContain("tasks.createSubtask");
  await app.press(entry);
  await app.type("label:子任务需求", "给登录页面补测试");
  await app.press("label:让智能体拟稿");
  await app.waitUntil(() => !app.shows("label:子任务需求"));
  expect(sent(app)).toContain("只创建 1 个子任务");
  expect(sent(app)).toContain("给登录页面补测试");
});

test("the agent shortcut cannot answer a pending question by accident", async () => {
  const app = await open("./fixtures/task-question.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
  });
  await app.waitFor("text:Which branch should I cut?");
  await app.press(entry);
  await app.waitFor(request);
  expect(app.shows("label:Create directly")).toBe(true);
  expect(app.shows("label:Ask agent to draft")).toBe(false);
  expect(app.shows("label:Ask agent to create")).toBe(false);
  await app.keyboard.press("Escape");
  await app.waitUntil(() => !app.shows(request));
  expect(app.shows("text:Which branch should I cut?")).toBe(true);
  expect(app.shows("text:Nothing sent")).toBe(true);
});

test("direct creation works without usage data and reuses the request ID after a failed response", async () => {
  const app = await openTask("subtask-retry", 390);
  await app.waitFor("id:editor");
  expect(app.shows(entry)).toBe(true);
  const button = app.layout(entry);
  expect(button && button.x + button.width <= 390).toBe(true);
  await app.press(entry);
  await app.waitFor(request);
  expect(app.shows("label:Ask agent to draft")).toBe(true);
  await app.type(request, "  Check staging  ");
  await app.press("label:Create directly");
  await app.waitUntil(() => sent(app).includes("tasks.createSubtask"));
  expect(app.value(request)).toBe("  Check staging  ");
  await app.press("label:Create directly");
  await app.waitUntil(() => !app.shows(request));
  const log = sent(app);
  const ids = [...log.matchAll(/"clientMutationId":"([^"]+)"/gu)];
  expect(ids.length).toBe(2);
  expect(ids[0]?.[1]).toBe(ids[1]?.[1]);
  expect(log).toContain('"conversationId":"execution"');
  expect(log).toContain('"expectedAgentId":"ada"');
  expect(log).toContain('"description":"Check staging"');
  expect(log).not.toContain("model");
  expect(log).not.toContain("conversations.send");
});

test("ordinary chats and hosts without the quick subtask operation have no shortcut", async () => {
  for (const scenario of ["group-subtask", "named"]) {
    const app = await openTask(scenario);
    await app.waitFor("id:editor");
    expect(app.shows(entry)).toBe(false);
  }
});
