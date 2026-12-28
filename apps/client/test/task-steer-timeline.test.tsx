import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const IMG_1 = "7a0d3f0e-0000-4000-8000-000000000011";
const IMG_2 = "7a0d3f0e-0000-4000-8000-000000000012";
const IMG_MIX = "7a0d3f0e-0000-4000-8000-000000000013";

const PNG = {
  headers: { "content-type": "image/png" },
  body: "png-bytes",
};

const okNetwork = {
  [`GET http://example.invalid/attachments/${IMG_1}`]: PNG,
  [`GET http://example.invalid/attachments/${IMG_2}`]: PNG,
  [`GET http://example.invalid/attachments/${IMG_MIX}`]: PNG,
};

const fixture = "./fixtures/task-steer-timeline.tsx";

const img1Label = "label:View picture sidebar-1.png · 2.0 KB";
const img2Label = "label:View picture sidebar-2.png · 3.0 KB";
const imgMixLabel = "label:View picture sidebar-3.png · 4.0 KB";

test("the Leader profile only labels the Leader when the same agent executes the task", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1200,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/profile",
  });
  await app.press("label:Leader steer");
  await app.waitFor("id:steered-insert-meta >> text:Luna");
  expect(app.shows("id:reply-meta >> text:cursor devbox")).toBe(true);
});

test("Leader steer stays in chronological place while streaming, user inserts (text, pure image, mixed) follow with clickable thumbnails, and order holds across finish and View all", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1200,
    height: 900,
    locale: "en-US",
    network: okNetwork,
  });

  // 1. Leader sends follow-up while cursor devbox is running.
  await app.press("label:Leader steer");
  await app.waitFor("text:Leader follow-up scope from 21:46");
  expect(app.shows("text:Xiaowan")).toBe(true);
  expect(app.count("text:Leader follow-up scope from 21:46")).toBe(1);

  // 2. User inserts text, pure image (2 images), and mixed text + image.
  await app.press("label:User steers");
  await app.waitFor("text:Check this third screenshot");
  await app.waitFor(img1Label);
  await app.waitFor(img2Label);
  await app.waitFor(imgMixLabel);

  const expectAbove = (upper: string, lower: string) => {
    const top = app.layout(upper);
    const bottom = app.layout(lower);
    expect(top).not.toBeNull();
    expect(bottom).not.toBeNull();
    if (top && bottom) {
      expect(top.y + top.height).toBeLessThanOrEqual(bottom.y);
    }
  };
  const checkOrder = () => {
    expectAbove(
      "text:Leader follow-up scope from 21:46",
      "text:First inserted text",
    );
    expectAbove("text:First inserted text", img1Label);
    expectAbove(img1Label, "text:Check this third screenshot");
    expectAbove("text:Check this third screenshot", imgMixLabel);
  };
  const checkLiveProcess = async (summary: string) => {
    await app.waitFor(`id:process-window >> text:${summary}`);
    checkOrder();
    expect(app.count("label:View more")).toBe(1);
    expect(app.shows("id:process-window >> label:Stop")).toBe(true);
    expectAbove("id:process-window", "label:View more");
  };

  // The timeline can receive all three inserts before the session records their steers.
  await checkLiveProcess("Read b.ts");
  expectAbove("label:View more", "text:First inserted text");

  // Once the transcript catches up, the active process follows the last insert.
  await app.press("label:Sync transcript");
  await checkLiveProcess("Read e.ts");
  expectAbove(imgMixLabel, "id:process-window");

  // Pure-image insert is not an empty bubble: both chips have non-zero size.
  expect(expectPresent(app.layout(img1Label)).width).toBeGreaterThan(20);
  expect(expectPresent(app.layout(img2Label)).width).toBeGreaterThan(20);

  // Clicking pure-image thumbnail opens lightbox with the exact image and navigates to the second.
  await app.press(img1Label);
  await app.waitFor("text:1 / 2 · sidebar-1.png · 2.0 KB");
  await app.press("label:Next");
  await app.waitFor("text:2 / 2 · sidebar-2.png · 3.0 KB");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("id:picture-stage"));

  // Clicking mixed-message thumbnail opens the third image.
  await app.press(imgMixLabel);
  await app.waitFor("text:sidebar-3.png · 4.0 KB");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("id:picture-stage"));

  // 3. Streaming more steps keeps Leader and all inserts in order without moving Leader to bottom.
  await app.press("label:Stream more");
  await checkLiveProcess("Read 2 files");
  expectAbove(imgMixLabel, "id:process-window");
  expect(app.count("text:Leader follow-up scope from 21:46")).toBe(1);

  // 4. Expanded image mode shows non-empty picture cards for pure-image and mixed inserts.
  await app.press("label:Toggle mode");
  await app.waitFor("id:picture-card");
  expect(app.count("id:picture-card")).toBe(3);
  expect(expectPresent(app.layout(img1Label)).height).toBeGreaterThanOrEqual(
    96,
  );
  await app.press("label:Toggle mode");
  await app.waitUntil(() => app.count("id:picture-card") === 0);

  // 5. Run finishes: order stays identical and final answer sits at the end.
  await app.press("label:Finish run");
  await app.waitFor("text:All sidebar updates are complete.");
  checkOrder();
  expectAbove(imgMixLabel, "text:All sidebar updates are complete.");
  expect(app.count("text:Leader follow-up scope from 21:46")).toBe(1);

  // Collapsing/expanding a process segment preserves order and never duplicates.
  await app.press("text:Read a.ts");
  await app.waitFor("label:View more");
  checkOrder();
  // Open "View more" (savedLog fallback with no live session): Leader and pure-image attachments still appear.
  await app.press("label:View more");
  await app.waitFor("text:Xiaowan");
  expect(app.shows("text:Leader follow-up scope from 21:46")).toBe(true);
  expect(app.shows("text:All sidebar updates are complete.")).toBe(true);
});

for (const scenario of ["reopen", "reopen-legacy"] as const) {
  test(`reopening a finished task conversation (${scenario}) keeps Leader in chronological position and renders pure-image and mixed inserts`, async () => {
    const app = await open(fixture, {
      platform: "macos",
      width: 1200,
      height: 900,
      locale: "en-US",
      urlScheme: `yuki://fixture/${scenario}`,
      network: okNetwork,
    });
    await app.waitFor("text:All sidebar updates are complete.");
    await app.waitFor(img1Label);
    const leaderY = expectPresent(
      app.layout("text:Leader follow-up scope from 21:46"),
    ).y;
    const text1Y = expectPresent(app.layout("text:First inserted text")).y;
    const img1Y = expectPresent(app.layout(img1Label)).y;
    const mixedY = expectPresent(
      app.layout("text:Check this third screenshot"),
    ).y;
    const answerY = expectPresent(
      app.layout("text:All sidebar updates are complete."),
    ).y;
    expect(leaderY).toBeLessThan(text1Y);
    expect(text1Y).toBeLessThan(img1Y);
    expect(img1Y).toBeLessThan(mixedY);
    expect(mixedY).toBeLessThan(answerY);
    expect(app.count("text:Leader follow-up scope from 21:46")).toBe(1);

    await app.press(img2Label);
    await app.waitFor("text:2 / 2 · sidebar-2.png · 3.0 KB");
  });
}

test("failed image load in a pure-image insert shows explicit error feedback in compact chip, expanded card, and lightbox", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1200,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/failed-image",
    network: {
      [`GET http://example.invalid/attachments/${IMG_1}`]: { status: 404 },
      [`GET http://example.invalid/attachments/${IMG_2}`]: PNG,
    },
  });

  // Compact mode: chip shows error text inline (never an empty bubble).
  await app.waitFor("text:Couldn't load the image");
  expect(app.shows(img1Label)).toBe(true);
  expect(app.shows(img2Label)).toBe(true);

  // Expanded mode: failed picture card shows explicit error label instead of an endless skeleton.
  await app.press("label:Toggle mode");
  await app.waitFor("id:picture-card");
  expect(app.shows("text:Couldn't load the image")).toBe(true);

  // Opening the failed picture in Lightbox also reports the failure.
  await app.press(img1Label);
  await app.waitFor("text:1 / 2 · sidebar-1.png · 2.0 KB");
  expect(app.shows("text:Couldn't load the image")).toBe(true);
});
