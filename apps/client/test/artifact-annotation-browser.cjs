// The native UI tests have no DOM. Exercise the picker in an opaque iframe with trusted input.
const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { delimiter, join } = require("node:path");
const { test } = require("node:test");
const { chromium } = require("playwright-core");

test("clicks and 12px drags select once without triggering the underlying page", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "yuki-art-picker-"));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROMIUM ||
      (process.env.PATH ?? "")
        .split(delimiter)
        .map((dir) => join(dir, "chromium"))
        .find(existsSync),
    env: { ...process.env, HOME: home },
    args: ["--disable-background-networking"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  // Give Chrome a committed document before attaching a sandboxed child.
  await page.goto("data:text/html,<!doctype html>");
  const { artifactPickerScript: script } = await import(
    "../src/pages/chat/widgets/artifact-picker.ts"
  );
  await page.setContent(
    '<style>body,iframe{margin:0;border:none}</style><iframe sandbox="allow-scripts allow-forms"></iframe>',
  );
  await page.evaluate((script) => {
    document.querySelector("iframe").srcdoc = `<!doctype html>
    <style>body{margin:0}button{display:block;box-sizing:border-box;margin:0;border:0;width:200px;height:60px}</style>
    <div id="hero"><button data-comment-target><span>Install</span></button><button data-uncommentable>Ignore</button></div>
    <input id="pass" type="password" value="private">
    <script>
    window.picks=[];
    window.clicked=0;
    window.mode=(${script})(value=>picks.push(value));
    mode(true);
    addEventListener("click",event=>{if(event.isTrusted) clicked++},true);
    </script>`;
  }, script);
  const frame = page.frames().find((item) => item !== page.mainFrame());
  assert.ok(frame);
  await frame.waitForFunction(() => typeof window.mode === "function");
  assert.equal(await frame.evaluate(() => origin), "null");
  await frame.evaluate(() => {
    document.querySelector("button").click();
  });
  await page.mouse.click(20, 80);
  assert.deepEqual(await frame.evaluate(() => picks), []);
  await page.mouse.click(100, 30);
  assert.deepEqual(await frame.evaluate(() => picks), [
    {
      selector: "#hero>button:nth-of-type(1)",
      tag: "button",
      excerpt: "Install",
      x: 0.5,
      y: 0.5,
    },
  ]);
  assert.equal(await frame.evaluate(() => clicked), 0);
  for (const dx of [11, 12]) {
    await frame.evaluate(() => mode(true));
    await page.mouse.move(100, 30);
    await page.mouse.down();
    await page.mouse.move(100 - dx, 30);
    await page.mouse.up();
  }
  const picks = await frame.evaluate(() => window.picks);
  assert.equal(picks.length, 3);
  assert.equal(picks[1].width, undefined);
  assert.equal(picks[2].width, 12 / 200);
  assert.equal(picks[2].x, 88 / 200);
  assert.equal(await frame.evaluate(() => clicked), 0);
  await frame.evaluate(() => mode(true));
  await page.mouse.click(40, 129);
  assert.equal(await frame.evaluate(() => picks.at(-1).excerpt), "");
  await frame.evaluate(() => mode(true));
  await page.keyboard.press("Escape");
  assert.equal(await frame.evaluate(() => picks.at(-1)), null);
  await page.mouse.click(100, 30);
  assert.equal(await frame.evaluate(() => clicked), 1);
});
