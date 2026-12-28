import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/phone-list-time.tsx";
const fixedNow = new Date(2026, 10, 28, 12, 0, 0).getTime();

const chatRows = [
  "Mobile layout verification and QA thread",
  "Release coordination with long conversation title",
  "Design system token cleanup for mobile rows",
  "Client runtime localization and date formatting",
] as const;

function expectedStamps(locale: "zh-CN" | "en-US"): string[] {
  const twoDaysAgo = new Date(fixedNow - 2 * 86_400_000).toLocaleDateString(
    locale,
    { month: "short", day: "numeric" },
  );
  if (locale === "zh-CN") {
    return ["刚刚", "30 分钟", "12 小时", twoDaysAgo];
  }
  return ["now", "30m", "12h", "Nov 26"];
}

async function assertPhoneTimestamps(locale: "zh-CN" | "en-US") {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale,
    clock: { time: fixedNow },
    urlScheme: "yuki://fixture/refs",
  });
  const rows = chatRows.map((name) => ({ rowLabel: name, titleText: name }));
  await app.waitFor(`label:${expectPresent(rows[0]).rowLabel}`);

  const stamps = expectedStamps(locale);
  for (const stamp of stamps) {
    expect(app.texts()).toContain(stamp);
  }

  const singleLine = expectPresent(
    app.layout(`id:list-root >> text:${stamps[0]}`),
  );
  expect(singleLine).not.toBeNull();
  const firstRight = singleLine.x + singleLine.width;

  /** One row's rectangles: the row, its title, its stamp, and the stamp drawn on a line of its own. */
  const measure = (
    { rowLabel, titleText }: { rowLabel: string; titleText: string },
    stamp: string,
  ) => {
    const rowRect = expectPresent(app.layout(`label:${rowLabel}`));
    const titleRect = expectPresent(
      app.layout(`id:list-root >> text:${titleText}`),
    );
    const rect = expectPresent(app.layout(`id:list-root >> text:${stamp}`));
    const ref = expectPresent(app.layout(`id:time-refs >> text:${stamp}`));
    expect(rowRect).not.toBeNull();
    expect(titleRect).not.toBeNull();
    expect(rect).not.toBeNull();
    expect(ref).not.toBeNull();
    return { rowRect, titleRect, rect, ref };
  };
  /**
   * A chat of one and a chat of several read in one list on a phone: the list is no longer two
   * tabs. The second conversation is a chat of several, and is measured where it stands, among
   * the others.
   */
  expect(app.shows("label:群聊")).toBe(false);
  expect(app.shows("label:Group chats")).toBe(false);
  expect(app.count(`label:${expectPresent(rows[1]).rowLabel}`)).toBe(1);
  const measured = rows.map((row, i) => measure(row, expectPresent(stamps[i])));

  // Strictly one line (matches shortest timestamp height and unconstrained single-line reference).
  for (const { rect, ref } of measured) {
    expect(rect.height).toBeLessThanOrEqual(singleLine.height + 1);
    expect(Math.abs(rect.height - ref.height)).toBeLessThanOrEqual(1);
  }

  for (const { rowRect, titleRect, rect, ref } of measured) {
    // No horizontal clipping or truncation.
    expect(rect.clipped).toBe(false);
    expect(rect.width).toBeGreaterThanOrEqual(ref.width - 1);
    expect(Math.abs(rect.width - ref.width)).toBeLessThanOrEqual(1);

    // Right edge aligns with every other row immediately before <RowChevron /> (16px slot + 12px gap + 12px paddingRight).
    const rightEdge = rect.x + rect.width;
    expect(Math.abs(rightEdge - firstRight)).toBeLessThanOrEqual(1);
    expect(
      Math.abs(rightEdge - (rowRect.x + rowRect.width - 40)),
    ).toBeLessThanOrEqual(1);

    // Title column never collides with the timestamp.
    expect(titleRect.x + titleRect.width).toBeLessThanOrEqual(rect.x);
  }
}

for (const locale of ["zh-CN", "en-US"] as const) {
  test(`phone chat rows keep timestamps on one line, chats and group chats alike (${locale})`, async () => {
    await assertPhoneTimestamps(locale);
  });
}
