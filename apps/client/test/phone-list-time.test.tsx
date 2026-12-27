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

const pendingRows = [
  {
    rowLabel: "Confirm deploying the updated mobile row layout?",
    titleText: "Confirm deploying the updated mobile row layout?",
  },
  {
    rowLabel: "Select the target locale bundle for phone regression checks",
    titleText: "Select the target locale bundle for phone regression checks",
  },
  {
    rowLabel: "#481 Keep phone list timestamps on a single line",
    titleText: "#481 Keep phone list timestamps on a single line",
  },
  {
    rowLabel: "#482 Verify Pending inbox row alignment on narrow screens",
    titleText: "#482 Verify Pending inbox row alignment on narrow screens",
  },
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

async function assertPhoneTimestamps(
  mode: "groups" | "pending",
  locale: "zh-CN" | "en-US",
) {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale,
    clock: { time: fixedNow },
    storage: { mode, refs: "1" },
  });
  const rows =
    mode === "groups"
      ? chatRows.map((name) => ({ rowLabel: name, titleText: name }))
      : [...pendingRows];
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
  if (mode === "groups") {
    expect(app.shows("label:群聊")).toBe(false);
    expect(app.shows("label:Group chats")).toBe(false);
    expect(app.count(`label:${expectPresent(rows[1]).rowLabel}`)).toBe(1);
  }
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
    await assertPhoneTimestamps("groups", locale);
  });

  test(`phone PendingRow keeps timestamps on one line (${locale})`, async () => {
    await assertPhoneTimestamps("pending", locale);
  });
}

/** How a phone's pending row starts the line under a task that waits to be checked. */
const reviewDetail = {
  "zh-CN": "交给你验收",
  "en-US": "For you to review",
} as const;

for (const locale of ["zh-CN", "en-US"] as const) {
  test(`a phone's pending row says a task waits for you in the page's language (${locale})`, async () => {
    // These words were once written in English alone: a Chinese page said "For you to check".
    const app = await open(fixture, {
      width: 390,
      height: 844,
      locale,
      clock: { time: fixedNow },
      storage: { mode: "pending", refs: "1" },
    });
    await app.waitFor(`label:${expectPresent(pendingRows[2]).rowLabel}`);
    const texts = app.texts();
    const other = reviewDetail[locale === "zh-CN" ? "en-US" : "zh-CN"];
    expect(
      texts.filter((text) => text?.startsWith(reviewDetail[locale])).length,
    ).toBe(2);
    expect(texts.filter((text) => text?.startsWith(other)).length).toBe(0);
  });
}
