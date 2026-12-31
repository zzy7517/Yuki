import { expectPresent } from "../../../test/expect-present";
import { type Platform, expect, open, test } from "nsh/test";

const fixture = "./fixtures/ui-select.tsx";
const platforms: Platform[] = ["ios", "android", "web", "linux"];

test("LayoutSelect applies nested row styles from left to right in searchable popups", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    platform: "web",
  });
  await app.press("label:Styled select");
  await app.waitFor("role:menuitemradio[Alpha]");
  expect(app.layout("role:menuitemradio[Alpha]")?.height).toBe(40);
});

test("LayoutSelect updates selection in desktop native mode and phone sheet fallback", async () => {
  const app = await open(fixture, {
    width: 600,
    height: 480,
  });
  expect(app.shows("text:desktop:alpha")).toBe(true);
  expect(app.shows("text:phone:alpha")).toBe(true);

  await app.press("label:Desktop select");
  await app.waitFor("text:Beta");
  await app.press("text:Beta");
  await app.waitFor("text:desktop:beta");

  await app.press("label:Phone select");
  await app.waitFor("label:Gamma");
  await app.press("label:Gamma");
  await app.waitFor("text:phone:gamma");
});

for (const platform of platforms) {
  test(`LayoutSelect renders phone sheet chrome and clears bottom safe area on ${platform}`, async () => {
    const app = await open(fixture, {
      width: 393,
      height: 852,
      safeArea: { top: 59, bottom: 34 },
      locale: "en-US",
      platform,
    });

    await app.press("label:Phone select");
    await app.waitFor("label:Gamma");
    expect(app.shows("id:menu-grabber")).toBe(true);
    expect(app.shows("id:select-sheet-header")).toBe(true);
    expect(app.shows("id:select-sheet-header >> text:Phone select")).toBe(true);
    expect(app.shows("id:select-sheet-header >> label:Close")).toBe(true);

    const gamma = app.layout("label:Gamma");
    expect(gamma).not.toBeNull();
    expect(expectPresent(gamma).height).toBeGreaterThanOrEqual(52);
    expect(expectPresent(gamma).y + expectPresent(gamma).height).toBe(
      852 - 34 - 8,
    );

    await app.press("id:select-sheet-header >> label:Close");
    await app.waitUntil(() => !app.shows("id:menu-grabber"));
    expect(app.shows("text:phone:alpha")).toBe(true);

    await app.press("label:Phone select");
    await app.waitFor("label:Gamma");
    await app.press("label:Gamma");
    await app.waitFor("text:phone:gamma");
    await app.waitUntil(() => !app.shows("id:menu-grabber"));
  });
}

test("phone sheet does not double-pad when safeArea.bottom is 0", async () => {
  const app = await open(fixture, {
    width: 393,
    height: 852,
    safeArea: { top: 0, bottom: 0 },
    locale: "en-US",
    platform: "android",
  });

  await app.press("label:Phone select");
  await app.waitFor("label:Gamma");
  const gamma = app.layout("label:Gamma");
  expect(gamma).not.toBeNull();
  expect(expectPresent(gamma).y + expectPresent(gamma).height).toBe(852 - 8);
});

for (const platform of ["ios", "android"] as const) {
  test(`ModelSelect renders styled phone sheet with safe-area padding and search on ${platform}`, async () => {
    const app = await open(fixture, {
      width: 393,
      height: 852,
      safeArea: { top: 59, bottom: 34 },
      locale: "en-US",
      platform,
    });

    await app.press("id:phone-model >> label:Model");
    await app.waitFor("label:GPT-5");
    expect(app.shows("label:Search models")).toBe(true);
    expect(app.shows("id:select-sheet-header >> text:Model")).toBe(true);
    expect(app.count("text:Gateway")).toBe(1);

    const option = app.layout("label:GPT-5");
    expect(option).not.toBeNull();
    expect(expectPresent(option).width).toBe(393);
    expect(expectPresent(option).height).toBeGreaterThanOrEqual(52);
    expect(
      expectPresent(option).y + expectPresent(option).height,
    ).toBeLessThanOrEqual(852 - 34);

    await app.type("label:Search models", "GPT");
    await app.waitUntil(() => !app.shows("label:Claude Sonnet"));
    expect(app.count("text:Gateway")).toBe(1);
    expect(app.shows("label:GPT-5")).toBe(true);

    await app.press("label:GPT-5");
    await app.waitFor("text:phone-model:llm:gpt-5");
  });
}

test("the empty Leader picker closes before opening the agent creator", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    platform: "web",
  });
  await app.press("label:Leader");
  await app.waitFor("text:No agent on This computer yet");
  await app.press("label:New agent…");
  await app.waitFor("text:Creating agent");
  await app.waitUntil(() => !app.shows("label:Search agents"));
});

test("ModelSelect keeps desktop popup behavior on linux", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "linux",
  });

  await app.press("id:desktop-model >> label:Model");
  await app.waitFor("label:GPT-5");
  const option = app.layout("label:GPT-5");
  expect(option).not.toBeNull();
  expect(expectPresent(option).width).toBeGreaterThanOrEqual(336);
  expect(expectPresent(option).height).toBe(28);

  await app.type("label:Search models", "no match");
  await app.waitFor("text:No matching models");
  expect(app.shows("text:Gateway")).toBe(false);
  await app.press("label:Clear search");
  await app.type("label:Search models", "gateway");
  await app.waitFor("role:menuitemradio[GPT-5]");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("text:desktop-model:llm:gpt-5");
});

test("searchable LayoutSelect uses SearchField + MenuRow with single-line truncation, filtering and keyboard selection", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    platform: "web",
  });
  expect(app.shows("text:branch:origin/main")).toBe(true);

  await app.press("label:Branch select");
  await app.waitFor("id:select-search-header");
  expect(app.shows("label:Search branches")).toBe(true);

  // Selected item carries checked accessibility state and long branch stays single-line.
  expect(app.accessibility("role:menuitemradio[origin/main]")?.checked).toBe(
    "true",
  );
  const longRow = app.layout(
    "role:menuitemradio[origin/feature/very-long-branch-name-that-must-truncate-on-one-line]",
  );
  expect(longRow).not.toBeNull();
  expect(expectPresent(longRow).height).toBe(32);

  // Search filtering narrows rows and shows empty state when nothing matches.
  await app.type("label:Search branches", "nope-missing");
  await app.waitFor("text:No matching remote branches");
  await app.press("label:Clear search");
  await app.waitFor("role:menuitemradio[origin/release-2.0]");

  // Keyboard filtering + arrow navigation + Enter selects the highlighted row and closes.
  await app.type("label:Search branches", "origin/");
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("text:branch:origin/release-2.0");
  await app.waitUntil(() => !app.shows("id:select-search-header"));

  // Escape closes without changing the selection.
  await app.press("label:Branch select");
  await app.waitFor("id:select-search-header");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:select-search-header"));
  expect(app.shows("text:branch:origin/release-2.0")).toBe(true);
});

test("a plain desktop toolbar select has one compact trigger and no duplicate label", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1024,
    height: 768,
  });
  expect(app.shows("text:Toolbar version")).toBe(false);
  expect(app.layout("label:Toolbar version")?.height).toBe(32);
  await app.press("label:Toolbar version");
  await app.waitFor("label:Beta");
  await app.press("label:Beta");
  await app.waitFor("text:desktop:beta");
});
