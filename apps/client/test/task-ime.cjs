// Chromium's input bridge in a release build of the fake host fixture.
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { chromium } = require("playwright-core");
const { test } = require("node:test");

test("desktop task input preserves rapid keys and complete IME commits", async (t) => {
  const output = mkdtempSync(join(tmpdir(), "composer-ime-"));
  t.after(() => {
    rmSync(output, { recursive: true, force: true });
  });
  // Only an entry beside nsh.json includes the application's web-host.js.
  const client = join(__dirname, "..");
  const entry = `Ime${randomUUID()}.tsx`;
  const file = join(client, entry);
  writeFileSync(file, 'import "./test/fixtures/inbox-navigation";\n', {
    flag: "wx",
  });
  t.after(() => {
    rmSync(file, { force: true });
  });
  execFileSync(
    process.execPath,
    [
      join(client, "../../scripts/nsh.mjs"),
      "package",
      entry,
      "--target",
      "web",
      "--out",
      output,
    ],
    { stdio: "inherit" },
  );
  const root = join(output, "Yuki");
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  // A private origin with only the packaged assets. No dev server or host.
  const origin = "http://127.0.0.1";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      return route.abort();
    }
    const path = join(
      root,
      route.request().isNavigationRequest() ? "index.html" : url.pathname,
    );
    return route.fulfill({ path });
  });
  const cdp = await page.context().newCDPSession(page);
  const editor = page.getByTestId("editor");
  const open = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  const press = (key) => page.keyboard.press(key);
  const compose = (text) =>
    cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  const commit = (text) => cdp.send("Input.insertText", { text });
  const a = "#481 Row A";
  const b = "#482 Row B";
  const check = async (text, task = "a", sent = []) => {
    assert.equal(await editor.innerText(), text);
    const handle = await page.waitForFunction(
      ({ id, text }) => {
        const key = Object.keys(localStorage).find(
          (k) =>
            k.includes("yuki.composer.v2.") && k.includes(`chat-task-${id}`),
        );
        const draft = key && JSON.parse(localStorage.getItem(key));
        const saved = draft?.doc?.content
          .map((block) => block.content?.map((n) => n.text).join(""))
          .join("\n");
        return saved === text && draft;
      },
      { id: task, text },
      { timeout: 3000 },
    );
    const draft = await handle.jsonValue();
    await handle.dispose();
    assert.deepEqual(
      draft.outgoing.map((item) => item.text),
      sent,
    );
  };

  await page.goto(origin);
  await open("Expand Website");
  const drafts = { a: "", b: "" };
  for (let i = 0; i < 10; i++) {
    const id = i % 2 ? "b" : "a";
    await open(id === "a" ? a : b);
    await page.keyboard.type("abc");
    drafts[id] += "abc";
    await check(drafts[id], id);
  }
  await open(a);
  await open(a);
  await compose("ni");
  await commit("你");
  await check(`${drafts.a}你`);
  await press("Enter");
  const sent = [`${drafts.a}你`];
  await commit("你");
  await press("Backspace");
  await compose("你h");
  await commit("你好");
  await check("你好", "a", sent);
  await press("Enter");
  sent.push("你好");
  // No compositionstart. The first input event already carries both old characters.
  await commit("你好啊");
  await check("你好啊", "a", sent);
  await press("ArrowLeft");
  await compose("zhong");
  await cdp.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Enter",
    windowsVirtualKeyCode: 229,
  });
  await commit("中");
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    windowsVirtualKeyCode: 13,
  });
  await check("你好中啊", "a", sent);
  await press("Enter");
  sent.push("你好中啊");
  await editor.click();
  await commit("你");
  await press("Backspace");
  await commit("你好");
  await check("你好", "a", sent);
  await page.reload();
  await open(a);
  await press("x");
  await check("你好x", "a", sent);
  await open(b);
  await press("y");
  await check(`${drafts.b}y`, "b");
});
