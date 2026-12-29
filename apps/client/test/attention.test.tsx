import { expect, open, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";

const fixture = "./fixtures/attention.tsx";

test("Attention suppresses Swarm notifications, chimes, and badges before tasks target loads, then alerts only active tasks", async () => {
  const shown: { id?: string; title?: string; body?: string }[] = [];
  const badges: number[] = [];

  const app = await open(fixture, {
    platform: "linux",
    width: 800,
    height: 600,
    locale: "en-US",
    clock: {},
    modules: {
      nsh: {
        "Notifications.show": (opts: {
          id?: string;
          title?: string;
          body?: string;
        }) => {
          shown.push(opts);
        },
        "Notifications.setBadge": (count: number) => {
          badges.push(count);
        },
      },
    },
  });
  await expectPresent(app.clock).runFor(100);
  await app.setLifecycle("background");
  await expectPresent(app.clock).runFor(50);

  // `swarms` arrived before `tasks`: new asks/stalls on done, archived, and active tasks must NOT leak yet.
  await app.press("label:Emit swarm alerts");
  await expectPresent(app.clock).runFor(100);

  expect(shown).toEqual([]);
  expect(app.audio().filter((call) => call.command === "play")).toEqual([]);
  expect(app.shows("text:title:Yuki")).toBe(true);
  expect(badges.at(-1) ?? 0).toBe(0);

  // Once `tasks` arrives, ONLY the active non-archived task notifies, chimes, & updates the badge/title.
  await app.press("label:Load tasks");
  await expectPresent(app.clock).runFor(100);

  expect(shown.map((entry) => [entry.id, entry.title])).toEqual([
    ["swarm:sw-active", "#12 Active task"],
  ]);
  expect(app.audio().filter((call) => call.command === "play")).toHaveLength(1);
  expect(app.shows("text:title:(1) Yuki")).toBe(true);
  expect(badges.at(-1)).toBe(1);

  app.dispose();
});
