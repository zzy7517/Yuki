import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/follow-session-reconnect.tsx";

test("followSession re-sends sessions.resync across new Wire generations and in-place host restarts, and start() clears optimistic ahead patches", async () => {
  const app = await open(fixture, {
    width: 1024,
    height: 768,
    locale: "en-US",
    clock: {},
  });

  // Initial connect: resyncs sess-1 before subscribing on generation 1.
  await app.press("label:Greet");
  await app.waitFor("text:used:1000");
  expect(app.shows("text:missing:false")).toBe(true);
  expect(app.texts().join("\n")).toContain(
    "call:g1:sessions.resync:sess-1 | sub:g1:sessions.sess-1",
  );

  // Reconnect via a new Wire instance (start() with keepWorkspace): must resync sess-1 on generation 2.
  await app.press("label:New wire reconnect");
  await app.waitFor("text:used:2000");
  expect(app.shows("text:missing:false")).toBe(true);
  expect(app.texts().join("\n")).toContain(
    "call:g2:sessions.resync:sess-1 | sub:g2:sessions.sess-1",
  );

  // In-place Wire drop & reconnect after host restart: must resync sess-1 on generation 3 without target:missing.
  await app.press("label:Drop and restart server");
  await expectPresent(app.clock).runFor(600);
  await app.press("label:Greet");
  await app.waitFor("text:used:3000");
  expect(app.shows("text:missing:false")).toBe(true);
  expect(app.texts().join("\n")).toContain(
    "call:g3:sessions.resync:sess-1 | sub:g3:sessions.sess-1",
  );

  // Optimistic patch on host A within the 2s hold window must be cleared immediately on start(host B).
  await app.press("label:Optimistic then switch host");
  await app.waitFor("text:task:Host B fresh title");
  expect(app.shows("text:task:Stale optimistic title")).toBe(false);
  await app.waitFor("text:used:4000");
  // A failed resync is shared too. Only the next visit retries it.
  await app.press("label:Switch session");
  await app.waitFor("text:missing:true");
  await app.press("label:Switch session");
  await app.waitFor("text:used:4000");
  await app.press("label:Switch session");
  await app.waitFor("text:used:4000");
  expect(app.shows("text:missing:true")).toBe(false);
  const frames = app.texts().join("\n");
  expect(frames.match(/call:g\d+:sessions\.resync:sess-\d/gu)).toEqual([
    "call:g1:sessions.resync:sess-1",
    "call:g2:sessions.resync:sess-1",
    "call:g3:sessions.resync:sess-1",
    "call:g4:sessions.resync:sess-1",
    "call:g4:sessions.resync:sess-2",
    "call:g4:sessions.resync:sess-2",
  ]);
});
