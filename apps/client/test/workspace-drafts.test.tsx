import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/workspace-drafts.tsx";

test("empty selections never evict feedback or a manual preview", async () => {
  const app = await open(fixture);
  await app.press("label:Fill");
  await app.waitUntil(() => !app.texts().includes("ready"));
  expect(app.texts()).toContain("retained:feedback:custom");
});

test("upgrade guard follows feedback, preview, reset and cancel", async () => {
  const app = await open(fixture);
  await app.press("label:Select");
  await app.waitUntil(() => app.texts().includes("selected"));
  expect(app.texts()).toContain("clear");
  for (const [action, expected] of [
    ["Feedback", "blocked"],
    ["Clear", "clear"],
    ["Preview", "blocked"],
    ["Reset", "clear"],
    ["Preview", "blocked"],
    ["Cancel", "clear"],
  ] as const) {
    await app.press("label:" + action);
    expect(app.texts()).toContain(expected);
  }
});

test("failed file reads never expose the working diff annotation", async () => {
  const app = await open(fixture);
  await app.press("label:Select");
  await app.waitUntil(() => app.texts().includes("selected"));
  await app.press("label:File");
  await app.waitUntil(() => app.texts().includes("failed"));
  expect(app.texts()).toContain("none");
});

test("a newer status request during diff validation prevents delivery until retry", async () => {
  const app = await open(fixture);
  await app.press("label:Select");
  await app.waitUntil(() => app.texts().includes("selected"));
  await app.press("label:Feedback");
  await app.press("label:Race");
  await app.waitUntil(() => app.texts().includes("checked"));
  expect(app.texts()).toContain("sent:0");
  expect(app.texts()).toContain("blocked");
  await app.press("label:Send");
  await app.waitUntil(() => app.texts().includes("sent:1"));
  expect(app.texts()).toContain("clear");
});

test("saving a file after navigating back clears drafts list when its trailing status read is superseded", async () => {
  const app = await open(fixture);
  await app.press("label:SaveBack");
  await app.waitUntil(() => app.texts().includes("saved-after-back"));
  expect(app.texts()).toContain("clear");
  expect(app.texts()).toContain("drafts:");
});
