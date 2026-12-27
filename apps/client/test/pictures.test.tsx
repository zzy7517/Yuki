import { expectPresent } from "../../../test/expect-present";
import { type App, expect, open, test } from "nsh/test";

const SHOT = "6a0d3f0e-0000-4000-8000-000000000001";
const PHOTO = "6a0d3f0e-0000-4000-8000-000000000002";
const NOTES = "6a0d3f0e-0000-4000-8000-000000000003";
const picture = (type: string) => ({
  headers: { "content-type": type },
  body: "picture bytes",
});
const network = {
  [`GET http://example.invalid/attachments/${SHOT}`]: picture("image/png"),
  [`GET http://example.invalid/attachments/${PHOTO}`]: picture("image/jpeg"),
};

const desktop = () =>
  open("./fixtures/pictures.tsx", {
    platform: "macos",
    width: 1024,
    height: 768,
    network,
    // The preview's delay runs on this clock only.
    clock: { time: 1000 },
  });
const phone = () =>
  open("./fixtures/pictures.tsx", { platform: "ios", network });

const shotChip = "label:View picture shot.png · 2.0 KB";
const photoChip = "label:View picture photo.jpg · 3.0 KB";
const notesChip = "label:Save notes.txt · 1.0 KB";
/** Chips sit in a row under the text, so a press is the chip itself, not a sliver of it. */
const pressChip = (app: App, chip: string) => app.press(chip);
/** The picture itself, beside its chip or in the lightbox. */
const shot = "label:shot.png · 2.0 KB";
const bar = (text: string) => `text:${text}`;
const attachmentRequests = (app: App) =>
  app.requests().filter((request) => request.url.includes("/attachments/"));

test("sent pictures are fetched once, with the host's token; a file that is not a picture is a chip that saves", async () => {
  const app = await desktop();
  await app.waitUntil(() => attachmentRequests(app).length === 2);
  const requests = attachmentRequests(app);
  expect(requests.map((request) => request.url).sort()).toEqual(
    [SHOT, PHOTO]
      .map((id) => `http://example.invalid/attachments/${id}`)
      .sort(),
  );
  for (const request of requests) {
    expect(request.headers.authorization).toBe("Bearer secret");
  }
  expect(app.shows(notesChip)).toBe(true);
  expect(app.shows("label:View picture notes.txt · 1.0 KB")).toBe(false);
  expect(app.shows(shotChip)).toBe(true);
  const boxes = [shotChip, notesChip, photoChip].map((chip) => {
    const box = app.layout(chip);
    expect(box).toBeTruthy();
    return expectPresent(box);
  });
  // All three compact attachments fit on one line on a desktop.
  const [first, second, third] = boxes;
  expect(first.y).toBe(second.y);
  expect(second.y).toBe(third.y);
  expect(first.x < second.x && second.x < third.x).toBe(true);
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = expectPresent(boxes[i]);
      const b = expectPresent(boxes[j]);
      const over =
        a.x < b.x + b.width &&
        b.x < a.x + a.width &&
        a.y < b.y + b.height &&
        b.y < a.y + a.height;
      expect(over).toBe(false);
    }
  }
  // Opening and previewing read the copy the chip fetched: nothing is asked for again.
  await app.hover(shotChip);
  await app.wait(350);
  await pressChip(app, shotChip);
  await app.waitFor(bar("1 / 2 · shot.png · 2.0 KB"));
  expect(attachmentRequests(app).length).toBe(2);
  expect(requests.some((request) => request.url.endsWith(NOTES))).toBe(false);
});

test("resting the mouse on a picture's chip shows the picture after 300ms, and leaving hides it", async () => {
  const app = await desktop();
  await app.waitUntil(() => attachmentRequests(app).length === 2);
  expect(app.shows(shot)).toBe(false);
  await app.hover(shotChip);
  await app.wait(200);
  expect(app.shows(shot)).toBe(false);
  await app.wait(150);
  expect(app.shows(shot)).toBe(true);
  expect(app.shows("text:shot.png · 2.0 KB")).toBe(true);
  await app.hover("label:Elsewhere");
  await app.waitUntil(() => !app.shows(shot));
  // A run's picture previews the same way.
  await app.hover("label:Open image 1 of 2");
  await app.wait(350);
  expect(app.shows("text:PNG · 1 KB")).toBe(true);
});

test("a picture opens over the window, fitted; the arrows and the bar walk through the message's pictures; Escape and Close close it", async () => {
  const app = await desktop();
  await pressChip(app, shotChip);
  await app.waitFor(bar("1 / 2 · shot.png · 2.0 KB"));
  expect(app.enabled("label:Previous")).toBe(false);
  await app.keyboard.press("right");
  await app.waitFor(bar("2 / 2 · photo.jpg · 3.0 KB"));
  expect(app.enabled("label:Next")).toBe(false);
  await app.keyboard.press("right");
  expect(app.shows(bar("2 / 2 · photo.jpg · 3.0 KB"))).toBe(true);
  await app.keyboard.press("left");
  await app.waitFor(bar("1 / 2 · shot.png · 2.0 KB"));
  await app.press("label:Next");
  await app.waitFor(bar("2 / 2 · photo.jpg · 3.0 KB"));
  // A press shows it at its own size, another fits it again.
  await app.press("id:picture-stage");
  expect(app.shows("id:picture-stage")).toBe(true);
  await app.press("id:picture-stage");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows(bar("2 / 2 · photo.jpg · 3.0 KB")));
  // Opened from the second chip, it starts at the second picture; Close closes it.
  await pressChip(app, photoChip);
  await app.waitFor(bar("2 / 2 · photo.jpg · 3.0 KB"));
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("id:picture-stage"));
  // A run's pictures open in their own lightbox.
  await app.press("label:Open image 2 of 2");
  await app.waitFor(bar("2 / 2 · PNG · 1 KB"));
  await app.keyboard.press("left");
  await app.waitFor(bar("1 / 2 · PNG · 1 KB"));
});

test("on a touch screen nothing previews: a tap opens the lightbox, a swipe walks through it", async () => {
  const app = await phone();
  await app.waitUntil(() => attachmentRequests(app).length === 2);
  // A phone has no mouse to rest anywhere.
  let hovered = true;
  await app.hover(shotChip).catch(() => {
    hovered = false;
  });
  expect(hovered).toBe(false);
  await app.wait(600);
  expect(app.shows(shot)).toBe(false);
  await pressChip(app, shotChip);
  await app.waitFor(bar("1 / 2 · shot.png · 2.0 KB"));
  await app.drag("id:picture-stage", { x: -160, y: 0 });
  await app.waitFor(bar("2 / 2 · photo.jpg · 3.0 KB"));
  await app.drag("id:picture-stage", { x: 160, y: 0 });
  await app.waitFor(bar("1 / 2 · shot.png · 2.0 KB"));
  // A swipe up or down is not a step.
  await app.drag("id:picture-stage", { x: 0, y: -160 });
  expect(app.shows(bar("1 / 2 · shot.png · 2.0 KB"))).toBe(true);
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("id:picture-stage"));
  // A run's picture opens on a tap as well.
  await app.press("label:Open image 1 of 2");
  await app.waitFor(bar("1 / 2 · PNG · 1 KB"));
});

test("a picture the host cannot give says so in the lightbox", async () => {
  const app = await open("./fixtures/pictures.tsx", {
    platform: "macos",
    width: 1024,
    height: 768,
    network: {
      [`GET http://example.invalid/attachments/${SHOT}`]: { status: 404 },
      [`GET http://example.invalid/attachments/${PHOTO}`]:
        picture("image/jpeg"),
    },
  });
  await pressChip(app, shotChip);
  await app.waitFor("text:Couldn't load the image");
});

const HIRES_ID = "6a0d3f0e-1000-4000-8000-000000000001";
const WIDE_ID = "6a0d3f0e-1000-4000-8000-000000000002";
const TALL_ID = "6a0d3f0e-1000-4000-8000-000000000003";

// Valid 1-bit grayscale PNGs with real high-res (2400×1600), ultra-wide (3200×400),
// and ultra-tall (400×3200) dimensions so <Image onLoad> reports realistic sizes.
const HIRES_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAACWAAAAZAAQAAAADV0kQcAAAB6klEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADgxwBZqQABqnQbYwAAAABJRU5ErkJggg==",
  "base64",
);
const WIDE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAADIAAAAGQAQAAAABE/seOAAAAsklEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAeDRyrgABNGTwFgAAAABJRU5ErkJggg==",
  "base64",
);
const TALL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAZAAAAyAAQAAAADKxWg6AAAAtUlEQVR42u3BMQEAAADCoPVPbQ0PoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAvgx9ngABN5S67wAAAABJRU5ErkJggg==",
  "base64",
);

const largeNetwork = {
  [`GET http://example.invalid/attachments/${HIRES_ID}`]: {
    headers: { "content-type": "image/png" },
    body: HIRES_PNG,
  },
  [`GET http://example.invalid/attachments/${WIDE_ID}`]: {
    headers: { "content-type": "image/png" },
    body: WIDE_PNG,
  },
  [`GET http://example.invalid/attachments/${TALL_ID}`]: {
    headers: { "content-type": "image/png" },
    body: TALL_PNG,
  },
};

const hiresChip = "label:View picture hires.png · 4.0 KB";
const wideChip = "label:View picture ultrawide.png · 2.0 KB";
const tallChip = "label:View picture ultratall.png · 2.0 KB";

test("high-res, ultra-wide, and ultra-tall message pictures stay within viewport margins and close via Escape, backdrop, and Close button with workspace Escape stack active", async () => {
  const width = 1024;
  const height = 768;
  const app = await open("./fixtures/lightbox.tsx", {
    platform: "macos",
    width,
    height,
    network: largeNetwork,
  });

  await app.waitFor(hiresChip);

  const assertBounded = (expectedRatio?: number) => {
    const dialog = app.layout("id:lightbox-dialog");
    expect(dialog).toBeTruthy();
    // Dialog frame must stay inset from all four viewport edges (leaving clickable scrim
    // and clearing the 32px macOS traffic-light bar at the top).
    expect(expectPresent(dialog).x).toBeGreaterThanOrEqual(24);
    expect(expectPresent(dialog).y).toBeGreaterThanOrEqual(32);
    expect(
      expectPresent(dialog).x + expectPresent(dialog).width,
    ).toBeLessThanOrEqual(width - 24);
    expect(
      expectPresent(dialog).y + expectPresent(dialog).height,
    ).toBeLessThanOrEqual(height - 24);

    const closeBtn = app.layout("label:Close");
    expect(closeBtn).toBeTruthy();
    expect(expectPresent(closeBtn).x).toBeGreaterThanOrEqual(
      expectPresent(dialog).x,
    );
    expect(expectPresent(closeBtn).y).toBeGreaterThanOrEqual(32);
    expect(
      expectPresent(closeBtn).x + expectPresent(closeBtn).width,
    ).toBeLessThanOrEqual(
      expectPresent(dialog).x + expectPresent(dialog).width,
    );
    expect(
      expectPresent(closeBtn).y + expectPresent(closeBtn).height,
    ).toBeLessThanOrEqual(
      expectPresent(dialog).y + expectPresent(dialog).height,
    );

    const stage = app.layout("id:picture-stage");
    expect(stage).toBeTruthy();
    expect(expectPresent(stage).x).toBeGreaterThanOrEqual(24);
    expect(expectPresent(stage).y).toBeGreaterThanOrEqual(32);
    expect(
      expectPresent(stage).x + expectPresent(stage).width,
    ).toBeLessThanOrEqual(width - 24);
    expect(
      expectPresent(stage).y + expectPresent(stage).height,
    ).toBeLessThanOrEqual(height - 24);

    const img = app.layout("id:picture-stage >> id:picture-image");
    expect(img).toBeTruthy();
    expect(expectPresent(img).width).toBeGreaterThan(0);
    expect(expectPresent(img).height).toBeGreaterThan(0);
    expect(expectPresent(img).width).toBeLessThanOrEqual(
      expectPresent(stage).width,
    );
    expect(expectPresent(img).height).toBeLessThanOrEqual(
      expectPresent(stage).height,
    );
    expect(expectPresent(img).x).toBeGreaterThanOrEqual(expectPresent(stage).x);
    expect(expectPresent(img).y).toBeGreaterThanOrEqual(expectPresent(stage).y);
    expect(expectPresent(img).x + expectPresent(img).width).toBeLessThanOrEqual(
      expectPresent(stage).x + expectPresent(stage).width,
    );
    expect(
      expectPresent(img).y + expectPresent(img).height,
    ).toBeLessThanOrEqual(expectPresent(stage).y + expectPresent(stage).height);
    if (expectedRatio !== undefined) {
      const ratio = expectPresent(img).width / expectPresent(img).height;
      expect(Math.abs(ratio - expectedRatio) / expectedRatio).toBeLessThan(
        0.05,
      );
    }
  };

  // 1. Sent message image: fits within viewport, Escape closes even with bindEscapeStack().
  await app.press(hiresChip);
  await app.waitFor(bar("1 / 3 · hires.png · 4.0 KB"));
  await app.wait(50);
  assertBounded();
  // Even when zoomed to 1:1 actual size, the dialog and Close button remain inside the viewport.
  await app.press("id:picture-stage");
  await app.wait(50);
  const zoomedClose = app.layout("label:Close");
  expect(zoomedClose).toBeTruthy();
  expect(expectPresent(zoomedClose).y).toBeGreaterThanOrEqual(32);
  expect(
    expectPresent(zoomedClose).x + expectPresent(zoomedClose).width,
  ).toBeLessThanOrEqual(width);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:picture-stage"));

  // 2. Sent message second image: clicking backdrop scrim closes.
  await app.press(wideChip);
  await app.waitFor(bar("2 / 3 · ultrawide.png · 2.0 KB"));
  await app.wait(50);
  assertBounded();
  await app.press("id:lightbox-backdrop", { position: { x: 8, y: 8 } });
  await app.waitUntil(() => !app.shows("id:picture-stage"));

  // 3. Sent message third image: Close button closes cleanly.
  await app.press(tallChip);
  await app.waitFor(bar("3 / 3 · ultratall.png · 2.0 KB"));
  await app.wait(50);
  assertBounded();
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("id:picture-stage"));
  // Underlying chat message remains interactive after closing.
  expect(app.shows(hiresChip)).toBe(true);

  // 4. Explicit high-res (2400×1600), ultra-wide (3200×400), ultra-tall (400×3200),
  // and degenerate 0×0 dimensions stay proportionally fitted strictly inside the bounded stage.
  await app.press("label:Open invalid index");
  expect(app.shows("id:picture-stage")).toBe(false);

  await app.press("label:Open sized gallery");
  await app.waitFor(bar("1 / 4 · sized-hires.png · 2400×1600"));
  await app.wait(50);
  assertBounded(2400 / 1600);
  await app.press("label:Next");
  await app.waitFor(bar("2 / 4 · sized-wide.png · 3200×400"));
  await app.wait(50);
  assertBounded(3200 / 400);
  await app.press("label:Next");
  await app.waitFor(bar("3 / 4 · sized-tall.png · 400×3200"));
  await app.wait(50);
  assertBounded(400 / 3200);
  // Zooming an ultra-tall 3200px image to 1:1 never pushes Close button or dialog off screen.
  await app.press("id:picture-stage");
  await app.wait(50);
  const tallZoomedDialog = app.layout("id:lightbox-dialog");
  const tallZoomedClose = app.layout("label:Close");
  expect(
    expectPresent(tallZoomedDialog).y + expectPresent(tallZoomedDialog).height,
  ).toBeLessThanOrEqual(height - 24);
  expect(expectPresent(tallZoomedClose).y).toBeGreaterThanOrEqual(32);
  expect(
    expectPresent(tallZoomedClose).x + expectPresent(tallZoomedClose).width,
  ).toBeLessThanOrEqual(width - 24);
  // Degenerate 0×0 metadata falls back to a visible bounded box instead of 1×1 or NaN.
  await app.press("label:Next");
  await app.waitFor(bar("4 / 4 · sized-zero.png · 0×0"));
  await app.wait(50);
  const zeroImg = app.layout("id:picture-stage >> id:picture-image");
  expect(zeroImg).toBeTruthy();
  expect(expectPresent(zeroImg).width).toBeGreaterThan(100);
  expect(expectPresent(zeroImg).height).toBeGreaterThan(100);
  // Bottom-right backdrop corner also dismisses cleanly without any wrapper blocking hit-tests.
  await app.press("id:lightbox-backdrop", {
    position: { x: width - 8, y: height - 8 },
  });
  await app.waitUntil(() => !app.shows("id:picture-stage"));
});

test("tiny window clamps outer margins so the dialog and Close button stay usable inside the viewport", async () => {
  const width = 260;
  const height = 260;
  const app = await open("./fixtures/lightbox.tsx", {
    platform: "macos",
    width,
    height,
    network: largeNetwork,
  });

  await app.press("label:Open sized gallery");
  await app.waitFor(bar("1 / 4 · sized-hires.png · 2400×1600"));
  await app.wait(50);

  const dialog = app.layout("id:lightbox-dialog");
  expect(dialog).toBeTruthy();
  expect(expectPresent(dialog).x).toBeGreaterThanOrEqual(0);
  expect(expectPresent(dialog).y).toBeGreaterThanOrEqual(0);
  expect(expectPresent(dialog).width).toBeGreaterThanOrEqual(200);
  expect(expectPresent(dialog).height).toBeGreaterThanOrEqual(200);
  expect(
    expectPresent(dialog).x + expectPresent(dialog).width,
  ).toBeLessThanOrEqual(width);
  expect(
    expectPresent(dialog).y + expectPresent(dialog).height,
  ).toBeLessThanOrEqual(height);

  const closeBtn = app.layout("label:Close");
  expect(closeBtn).toBeTruthy();
  expect(
    expectPresent(closeBtn).x + expectPresent(closeBtn).width,
  ).toBeLessThanOrEqual(width);
  expect(
    expectPresent(closeBtn).y + expectPresent(closeBtn).height,
  ).toBeLessThanOrEqual(height);
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("id:picture-stage"));
});

test("Escape closes only the Lightbox when opened above an underlying Modal", async () => {
  const app = await open("./fixtures/lightbox.tsx", {
    platform: "macos",
    width: 1024,
    height: 768,
    network: largeNetwork,
  });

  await app.press("label:Open modal");
  await app.waitFor("text:Underlying modal body");
  await app.press(`label:Underlying modal >> ${hiresChip}`);
  await app.waitFor(bar("1 / 3 · hires.png · 4.0 KB"));

  // First Escape closes only the Lightbox; underlying Modal stays open.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:picture-stage"));
  expect(app.shows("text:Underlying modal body")).toBe(true);

  // Second Escape closes the underlying Modal.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:Underlying modal body"));
});

test("phone lightbox keeps ultra-tall images bounded with visible Close button and backdrop dismiss", async () => {
  const width = 390;
  const height = 844;
  const app = await open("./fixtures/lightbox.tsx", {
    platform: "ios",
    width,
    height,
    network: largeNetwork,
  });

  await app.waitFor(tallChip);
  await app.press(tallChip);
  await app.waitFor(bar("3 / 3 · ultratall.png · 2.0 KB"));
  await app.wait(50);

  const dialog = app.layout("id:lightbox-dialog");
  expect(dialog).toBeTruthy();
  expect(expectPresent(dialog).x).toBeGreaterThanOrEqual(8);
  expect(
    expectPresent(dialog).x + expectPresent(dialog).width,
  ).toBeLessThanOrEqual(width - 8);
  expect(
    expectPresent(dialog).y + expectPresent(dialog).height,
  ).toBeLessThanOrEqual(height - 8);

  const closeBtn = app.layout("label:Close");
  expect(closeBtn).toBeTruthy();
  expect(
    expectPresent(closeBtn).x + expectPresent(closeBtn).width,
  ).toBeLessThanOrEqual(width);
  expect(
    expectPresent(closeBtn).y + expectPresent(closeBtn).height,
  ).toBeLessThanOrEqual(height);

  await app.press("id:lightbox-backdrop", { position: { x: 4, y: 4 } });
  await app.waitUntil(() => !app.shows("id:picture-stage"));
});
