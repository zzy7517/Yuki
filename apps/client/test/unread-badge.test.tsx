import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/unread-badge.tsx";

const longName = "Release coordination with a long title";

async function openList(layout: "phone" | "desktop", scheme: "light" | "dark") {
  const phone = layout === "phone";
  const app = await open(fixture, {
    platform: "linux",
    width: phone ? 390 : 1100,
    height: 800,
    colorScheme: scheme,
    locale: "en-US",
    clock: { time: Date.UTC(2026, 10, 28, 12, 0) },
    storage: { layout },
  });
  await app.waitFor(`label:${longName}`);
  return app;
}

for (const scheme of ["light", "dark"] as const) {
  for (const layout of ["phone", "desktop"] as const) {
    test(`unread counts sit beside the name (${layout}, ${scheme})`, async () => {
      const app = await openList(layout, scheme);
      const width = layout === "phone" ? 390 : 1100;
      const badge = expectPresent(app.layout("id:unread-c2"));
      const capped = expectPresent(app.layout("id:unread-c100"));
      const title = expectPresent(app.layout(`text:${longName}`));
      const row = expectPresent(app.layout(`label:${longName}`));
      expect(badge).not.toBeNull();
      expect(capped).not.toBeNull();
      expect(app.texts()).toContain("2");
      expect(app.texts()).toContain("99+");
      expect(badge.clipped).toBe(false);
      expect(capped.clipped).toBe(false);
      expect(title.clipped).toBe(false);
      // The name ends before the badge, and the badge stays inside the row.
      expect(title.x + title.width).toBeLessThanOrEqual(badge.x + 1);
      expect(badge.x + badge.width).toBeLessThanOrEqual(row.x + row.width + 1);
      expect(badge.x + badge.width).toBeLessThanOrEqual(width);
      // A finger's row stays at least 44 tall on a phone.
      if (layout === "phone") {
        expect(row.height).toBeGreaterThanOrEqual(44);
      }
      // The desktop tree reserves the trailing edge for unread counts.
      const time = expectPresent(app.layout(`label:${longName} >> text:1h`));
      expect(time).not.toBeNull();
      expect(time.clipped).toBe(false);
      if (layout === "phone") {
        expect(time.x).toBeGreaterThanOrEqual(badge.x + badge.width - 1);
      } else {
        expect(time.x + time.width).toBeLessThanOrEqual(badge.x + 1);
      }
      expect(time.x + time.width).toBeLessThanOrEqual(width);
    });
  }
}

test("the chat entry shows the total, and an archived chat adds nothing", async () => {
  const app = await openList("phone", "light");
  // 2 + 100. The archived 9 is not in it. The tab draws the capped form.
  expect(app.texts()).toContain("102");
  expect(app.texts()).toContain("99+");
  expect(app.shows("label:Old chat")).toBe(false);
  const tab = expectPresent(app.layout("label:Chat"));
  expect(tab).not.toBeNull();
  expect(tab.clipped).toBe(false);
});
