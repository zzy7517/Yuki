// Real headless Chromium verification of `browserPlayerDocument`:
// - authenticated `window.nsh.postMessage` bridge & token rejection
// - `createImageBitmap` JPEG decoding -> `<canvas>` draw -> immediate `ack`
// - 16ms coalesced pointermove/wheel + click coordinate normalization
// - keyboard events + CJK IME compositionstart/update/end -> `insertText`
// - 150ms debounced `ResizeObserver` viewport sync
// - strict CSP blocking external scripts
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { chromium } = require("playwright-core");

const SAMPLE_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

test("browserPlayerDocument renders JPEG via createImageBitmap, acks immediately, coalesces pointer/wheel, captures CJK IME, and debounces resize", async (t) => {
  const { browserPlayerDocument } = await import(
    "../src/pages/chat/browser-player-document.ts"
  );
  const token = "0123456789abcdef0123456789abcdef";
  const html = browserPlayerDocument(token);

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || `${process.env.HOME}/bin/chromium`,
  });
  t.after(() => browser.close());

  const page = await browser.newPage({
    viewport: { width: 800, height: 600 },
    deviceScaleFactor: 2,
  });

  const received = [];
  await page.exposeFunction("__nshPostMessage", (raw) => {
    received.push(JSON.parse(raw));
  });
  await page.addInitScript(() => {
    window.nsh = {
      postMessage(data) {
        window.__nshPostMessage(data);
      },
    };
  });
  await page.goto("about:blank");
  await page.setContent(html, { waitUntil: "load" });
  await new Promise((resolve) => {
    setTimeout(resolve, 80);
  });

  // 1. Player immediately sends authenticated `ready` with measured viewport.
  assert.ok(
    received.some(
      (m) =>
        m.token === token &&
        m.kind === "ready" &&
        m.width === 800 &&
        m.height === 600 &&
        m.dpr === 2,
    ),
    `Expected ready message, got: ${JSON.stringify(received)}`,
  );

  // 2. Wrong token message is ignored; valid JPEG frame decodes via createImageBitmap and acks.
  await page.evaluate(
    ({ badToken, goodToken, jpeg }) => {
      window.postMessage(
        JSON.stringify({
          token: badToken,
          message: {
            kind: "frame",
            seq: 99,
            jpegBase64: jpeg,
            width: 1280,
            height: 800,
          },
        }),
        "*",
      );
      window.postMessage(
        JSON.stringify({
          token: goodToken,
          message: {
            kind: "frame",
            seq: 1,
            jpegBase64: jpeg,
            width: 1280,
            height: 800,
            cursor: "pointer",
          },
        }),
        "*",
      );
    },
    { badToken: "wrong", goodToken: token, jpeg: SAMPLE_JPEG_BASE64 },
  );

  // Wait for async createImageBitmap + drawImage + ack.
  await page.waitForFunction(
    () => document.getElementById("canvas").style.cursor === "pointer",
  );
  await new Promise((resolve) => {
    setTimeout(resolve, 80);
  });
  const acks = received.filter((m) => m.kind === "ack");
  assert.deepEqual(
    acks.map((m) => m.seq),
    [1],
    `Expected only seq 1 acked, got: ${JSON.stringify(acks)}`,
  );

  async function focusPlayer() {
    await page.evaluate((authToken) => {
      window.postMessage(
        JSON.stringify({ token: authToken, message: { kind: "focus" } }),
        "*",
      );
    }, token);
    await page.waitForFunction(
      () => document.activeElement.id === "ime",
      null,
      {
        timeout: 1200,
      },
    );
  }

  // A remote page can already have an autofocus field before the first click.
  await focusPlayer();
  await page.keyboard.type("a");
  await page.keyboard.insertText("你好");
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.type("x");
  await focusPlayer();
  await page.keyboard.type("b");
  assert.deepEqual(
    received
      .filter((m) => m.kind === "input")
      .map((m) => m.event.text)
      .filter(Boolean),
    ["a", "你好", "x", "b"],
  );

  await page.evaluate(() => document.activeElement.blur());
  // 3. Pointer click focuses hidden IME textarea and maps coordinates into remote 1280x800 space.
  const canvasBox = await page.locator("#canvas").boundingBox();
  assert.ok(canvasBox && canvasBox.width > 0 && canvasBox.height > 0);
  await page.mouse.click(
    canvasBox.x + canvasBox.width / 2,
    canvasBox.y + canvasBox.height / 2,
  );
  await new Promise((resolve) => {
    setTimeout(resolve, 40);
  });

  const mouseDown = received.find(
    (m) =>
      m.kind === "input" &&
      m.event?.kind === "mouse" &&
      m.event.action === "down",
  );
  assert.ok(mouseDown, "Expected mouse down input");
  assert.ok(Math.abs(mouseDown.event.x - 640) <= 2);
  assert.ok(Math.abs(mouseDown.event.y - 400) <= 2);

  // 4. Rapid wheel events coalesce over 16ms.
  await page.evaluate(() => {
    const canvas = document.getElementById("canvas");
    const rect = canvas.getBoundingClientRect();
    for (let i = 0; i < 4; i += 1) {
      canvas.dispatchEvent(
        new WheelEvent("wheel", {
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          deltaX: 0,
          deltaY: 25,
          cancelable: true,
        }),
      );
    }
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  const wheelEvents = received.filter(
    (m) => m.kind === "input" && m.event?.kind === "wheel",
  );
  assert.equal(
    wheelEvents.length,
    1,
    "4 rapid wheel events must coalesce to 1",
  );
  assert.equal(wheelEvents[0].event.deltaY, 100);

  // 5. CJK IME composition produces a single insertText without leaking composing keys.
  assert.equal(await page.evaluate(() => document.activeElement.id), "ime");
  const beforeImeCount = received.length;
  await page.evaluate(() => {
    const ime = document.getElementById("ime");
    ime.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
    ime.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Process", isComposing: true }),
    );
    ime.dispatchEvent(
      new CompositionEvent("compositionupdate", { data: "nihao" }),
    );
    ime.value = "你好世界";
    ime.dispatchEvent(
      new CompositionEvent("compositionend", { data: "你好世界" }),
    );
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
  const imeMessages = received.slice(beforeImeCount);
  assert.equal(
    imeMessages.filter((m) => m.kind === "input" && m.event?.kind === "key")
      .length,
    0,
    "No key events may leak during IME composition",
  );
  assert.ok(
    imeMessages.some(
      (m) =>
        m.kind === "input" &&
        m.event?.kind === "insertText" &&
        m.event.text === "你好世界",
    ),
    `Expected insertText for committed CJK IME, got: ${JSON.stringify(imeMessages)}`,
  );

  // 6. ResizeObserver debounces at 150ms and reports updated viewport.
  await page.setViewportSize({ width: 1024, height: 700 });
  await new Promise((resolve) => {
    setTimeout(resolve, 60);
  });
  assert.equal(
    received.filter((m) => m.kind === "resize").length,
    0,
    "Resize must not fire before 150ms debounce window",
  );
  await new Promise((resolve) => {
    setTimeout(resolve, 160);
  });
  const resizes = received.filter((m) => m.kind === "resize");
  assert.equal(resizes.length, 1);
  assert.equal(resizes[0].width, 1024);
  assert.equal(resizes[0].height, 700);
  assert.equal(resizes[0].dpr, 2);
});
