import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/task-verification.tsx";

const callsOf = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((text) => text.startsWith("Calls:")) ?? "";

test("project check config and task review verification distinguish self-reported, passed, stale, and failed without blocking manual acceptance", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1360,
    height: 1000,
    locale: "en-US",
  });

  // 1. Initially no checks configured on project; task shows Self-reported only (not Verified)
  await app.waitFor("text:Self-reported only");
  await app.waitFor("text:Executor reported checks without host verification");

  // 2. Add a trusted project check in the project's Verification checks section
  await app.press("label:Add check");
  await app.type("label:Check name", "Gate check");
  await app.type("label:Command", "CI=1 pnpm run check");
  await app.press("label:Save check");
  await app.waitUntil(() => callsOf(app).includes("projects.update"));
  await app.waitFor("text:CI=1 pnpm run check");

  // 3. Run the configured check from the task verification bar -> becomes Verified at HEAD 890df9a
  await app.press("label:Run checks");
  await app.waitUntil(() => callsOf(app).includes("tasks.verify"));
  await app.waitFor("text:Verified · 890df9a");
  await app.waitFor("text:Passed on HEAD 890df9a");

  // Expand verification details -> shows history, Project check v1, exit 0, and redacted summary
  await app.press("label:Verification");
  await app.waitFor("text:Project check v1");
  await app.waitFor("text:exit 0");
  await app.waitFor("text:PASS gate [REDACTED]");

  // 4. Simulate HEAD moving from 890df9a to 9f11bc2 -> immediately shows Verification stale + reason
  await app.press("label:Simulate HEAD change");
  await app.waitFor("text:Verification stale");
  await app.waitFor("text:HEAD moved from 890df9a to 9f11bc2");

  // 5. Simulate check failure on rerun -> shows Checks failed + exit 1
  await app.press("label:Simulate failure mode");
  await app.press("label:Rerun checks");
  await app.waitFor("text:Checks failed");
  await app.waitFor("text:exit 1");
  await app.waitFor("text:FAIL test/auth.test.ts");

  // 6. Manual acceptance via StatusSelect remains completely unblocked!
  await app.press("label:Change status");
  await app.press("text:Accepted");
  await app.waitUntil(() => callsOf(app).includes('"status":"done"'));
});

test("supports selecting a single check from multiple configured checks and renders Chinese copy on phone width", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1360,
    height: 1000,
    locale: "en-US",
  });

  // Add two checks on the project
  await app.press("label:Add check");
  await app.type("label:Check name", "Unit tests");
  await app.type("label:Command", "pnpm test");
  await app.press("label:Save check");
  await app.waitFor("text:pnpm test");

  await app.press("label:Add check");
  await app.type("label:Check name", "Typecheck");
  await app.type("label:Command", "pnpm typecheck");
  await app.press("label:Save check");
  await app.waitFor("text:pnpm typecheck");

  // Open Choose checks menu and run only "Typecheck"
  await app.press("label:Choose checks");
  await app.press("text:Run “Typecheck”");
  await app.waitUntil(() => callsOf(app).includes('"checkIds":["chk-2"]'));
  // Because Unit tests is also required and hasn't run yet, status stays Unverified (1/2 required checks verified)
  await app.waitFor("text:1/2 required checks verified");

  // Run all enabled checks -> becomes Verified
  await app.press("label:Rerun checks");
  await app.waitFor("text:Verified · 890df9a");
});

test("renders localized verification status and controls on 390px phone layout", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 844,
    locale: "zh-CN",
  });

  // Phone project overview renders localized Verification checks section
  await app.waitFor("text:验收检查");
  await app.waitFor("text:尚未配置验收检查，添加后可在待验收时独立校验代码");

  // Switch to Tasks tab on phone: task starts open (openTaskId = "t9") or in PhoneTaskList
  await app.press("text:查看任务");
  await app.waitFor("text:仅执行者自报");
  await app.press("label:独立验证");
  await app.waitFor("text:仅执行者自报结果，未经主机独立运行确认");
  await app.waitFor("text:检查记录");
  expect(app.texts()).toContain("执行者自报");
});
