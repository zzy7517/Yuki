import { control, space } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";

const rgba = (hex: string) => `${hex.toLowerCase()}ff`;
function workspace(width: number, offline = false) {
  return open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    locale: "en-US",
    width,
    height: 820,
    urlScheme: `yuki://fixture/leader/quota${offline ? "-offline" : ""}/?conversation=main-site`,
  });
}
test("the bottom strip separates both pools from independent accounts and refreshes", async () => {
  const app = await workspace(1440);
  await app.waitFor("id:subscription-bar");
  expect(app.texts()).toContain("Gemini wk");
  expect(app.texts()).toContain("42%");
  expect(app.texts()).not.toContain("Claude/GPT");
  expect(app.texts()).toContain("Cursor Models Billing cycle");
  expect(app.texts()).toContain("17%");
  expect(app.texts()).not.toContain("--");
  expect(app.shows("label:Refresh subscription usage")).toBe(false);
  expect(app.texts()).toContain("28%");
  await app.press("text:42%");
  await app.press("label:Refresh subscription usage");
  await app.waitFor("text:45%");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Subscription usage"));
  await app.press("text:17%");
  await app.waitFor("text:Other Models");
  expect(app.texts()).toContain("3%");
});
test("Mistral Vibe shows the plan cycle and refreshes only its own budget", async () => {
  const app = await workspace(1440);
  await app.waitFor("text:Vibe Billing cycle");
  await app.press("text:36%");
  await app.waitFor("text:Mistral Vibe");
  await app.press("label:Refresh subscription usage");
  await app.waitFor("text:39%");
  expect(app.texts()).toContain("42%");
  expect(app.texts()).not.toContain("45%");
});
test("switching chats and tasks on one machine keeps the same subscription", async () => {
  const app = await open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1440,
    height: 820,
    urlScheme:
      "yuki://fixture/quota-log-direct-project-single-leader/?conversation=main-site",
  });
  await app.waitFor("text:42%");
  const sidebar = "id:desktop-sidebar >> label:";
  // The open main chat reveals its project's folder on its own; the rows are there to switch to.
  await app.waitFor(`${sidebar}#480 Ship the header`);
  for (const target of [
    "Pricing page",
    "#480 Ship the header",
    "#481 Price the page",
    "Pricing page",
  ]) {
    await app.press(sidebar + target);
    expect(app.texts()).toContain("42%");
    expect(app.texts()).toContain("refreshes:1");
  }
  await app.press("text:42%");
  await app.press("label:Refresh subscription usage");
  await app.waitFor("text:45%");
  expect(app.texts()).toContain("refreshes:2");
});
test("compact readings open actual reset times and keep the composer available", async () => {
  const app = await workspace(390);
  await app.waitFor("text:42%");
  expect(app.shows("id:editor")).toBe(true);
  await app.press("text:42%");
  await app.waitFor("text:Subscription usage");
  expect(app.texts()).toContain("Claude/GPT");
  expect(app.texts()).toContain("Resets");
  await app.press("text:5h >> nth=0");
  expect(app.texts().some((t) => t.startsWith("Resets "))).toBe(true);
  expect(app.texts()).toContain("0%");
});
test("offline the strip keeps its last sample and marks it offline", async () => {
  const app = await workspace(390, true);
  await app.waitFor("text:Offline");
  expect(app.texts()).toContain("42%");
});

test("the usage settings switch reflects the host's Magpie preference", async () => {
  const app = await workspace(1440);
  await app.waitFor("id:subscription-bar");
  await app.press("text:42%");
  await app.waitFor("text:Subscription usage");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:Subscription usage"));
  await app.press("label:Settings");
  await app.waitFor("label:Usage");
  await app.press("label:Usage");
  await app.waitFor("label:Use Magpie");
  await app.press("label:Add custom price");
  await app.waitFor("text:Custom model price");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:Custom model price"));
  await app.press("label:Use Magpie");
  await app.waitUntil(
    () => app.accessibility("label:Use Magpie")?.checked === "true",
  );
});

test("saved Magpie quotas that could not be read are said so under the switch, which cannot be turned on until they can be", async () => {
  const app = await open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1440,
    height: 820,
    urlScheme: "yuki://fixture/leader/quota-unread/?conversation=main-site",
  });
  await app.press("label:Settings");
  await app.waitFor("label:Usage");
  await app.press("label:Usage");
  await app.waitFor("label:Use Magpie");
  const texts = app.texts();
  expect(
    texts.some((text) =>
      /^Could not read the saved quotas on .+\. Try again later$/u.test(text),
    ),
  ).toBe(true);
  expect(app.enabled("label:Use Magpie")).toBe(false);
});

test("a delayed refresh stays with its machine and login, including expired and full windows", async () => {
  const app = await open("./fixtures/subscription-switch.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1200,
    height: 820,
  });
  await app.waitFor("text:42%");
  await app.press("text:42%");
  await app.press("label:Refresh subscription usage");
  await app.press("label:Close");
  await app.press("label:Switch machine");
  await app.waitFor("text:100%");
  expect(app.texts()).not.toContain("42%");
  await app.press("label:Reject old");
  await app.press("text:100%");
  await app.waitFor("text:Expired");
  expect(app.texts().some((t) => t.includes("Last reading"))).toBe(true);
  expect(app.texts()).toContain("0%");
  expect(app.texts()).not.toContain("45%");
  await app.press("label:Refresh subscription usage");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Expired"));
  await app.press("label:Switch login");
  await app.press("label:Reject old");
  await app.waitFor("text:requests:5");
  expect(app.texts()).not.toContain("100%");
  expect(app.texts()).not.toContain("Could not refresh usage");
  await app.press("label:Switch machine");
  await app.waitFor("text:42%");
  await app.press("text:42%");
  await app.press("label:Refresh subscription usage");
  await app.press("label:Close");
  await app.press("label:Reject old");
  await app.press("text:42%");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Could not refresh usage")),
  );
  expect(app.texts()).toContain("42%");
});

test("empty and failed strips keep polling on the ten-minute clock and preserve the sample time", async () => {
  const app = await open("./fixtures/subscription-switch.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1200,
    height: 820,
    urlScheme: "yuki://fixture/polling",
    clock: {},
  });
  const clock = app.clock;
  if (!clock) {
    throw new Error("Expected a manual clock");
  }
  const step = (minutes: number) => clock.fastForward(minutes * 60_000);
  await app.waitFor("text:requests:1");
  expect(app.shows("id:subscription-bar")).toBe(false);
  await step(5);
  expect(app.texts()).toContain("requests:1");
  await step(5);
  expect(app.texts()).toContain("requests:2");
  await app.press("text:0%");
  const stamp = app.texts().find((t) => t.startsWith("Read "));
  expect(stamp).toBeTruthy();
  await step(10);
  expect(app.texts()).toContain("Request timed out");
  expect(app.texts()).toContain(`Last reading · ${stamp}`);
  await step(5);
  expect(app.texts()).toContain("requests:3");
  await step(5);
  expect(app.texts()).toContain("requests:4");
  expect(app.texts()).toContain(`Last reading · ${stamp}`);
  expect(app.texts()).toContain("0%");
  await step(10);
  expect(app.texts()).toContain("45%");
  expect(app.texts()).not.toContain("Request timed out");
  await step(10);
  expect(app.texts()).toContain("requests:6");
  expect(app.shows("id:subscription-bar")).toBe(false);
  expect(app.shows("text:Subscription usage")).toBe(false);
});

test("Git projects, tasks, local projects, free chats, and Global Leader all show SubscriptionBar aligned to their execution host", async () => {
  const app = await open("./fixtures/subscription-multi-host.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1200,
    height: 820,
    urlScheme: "yuki://fixture/git-project",
  });
  // Cross-machine Git project (`machineId: null`): never disappears, aligns to most-recently-used online checkout (GpuNode).
  await app.waitFor("id:subscription-bar");
  expect(app.shows("id:subscription-host-trigger")).toBe(false);
  expect(app.texts()).not.toContain("Quota");
  expect(app.texts()).not.toContain("Most used");
  expect(app.texts()).not.toContain("GpuNode");
  expect(app.texts()).not.toContain("1/3");
  expect(app.texts()).toContain("73%");

  // Task inside Git project with explicit execution machine (`dev`) aligns to DevBox.
  await app.press("label:Git task");
  await app.waitFor("text:88%");
  expect(app.texts()).not.toContain("DevBox");
  expect(app.texts()).toContain("88%");

  // Git project whose only checkout is offline still keeps the bar visible using an eligible host.
  await app.press("label:Git offline checkout");
  await app.waitFor("text:42%");
  expect(app.shows("id:subscription-bar")).toBe(true);
  expect(app.texts()).not.toContain("Home");
  expect(app.texts()).toContain("42%");

  // Free chat with an agent pinned to GpuNode aligns to GpuNode.
  await app.press("label:Free chat");
  await app.waitFor("text:73%");
  expect(app.texts()).toContain("73%");

  // Local project pinned to DevBox aligns to DevBox.
  await app.press("label:Local project");
  await app.waitFor("text:88%");
  expect(app.texts()).toContain("88%");

  // Global Leader aligns to primary host (Home).
  await app.press("label:Global leader");
  await app.waitFor("text:42%");
  expect(app.texts()).toContain("42%");
});

test("multi-host carousel rotates every 30s and pauses on hover, open overview, or open detail modal", async () => {
  const app = await open("./fixtures/subscription-multi-host.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1200,
    height: 820,
    urlScheme: "yuki://fixture/global-leader",
    clock: {},
  });
  const clock = app.clock;
  if (!clock) {
    throw new Error("Expected a manual clock");
  }
  await app.waitFor("id:subscription-bar");
  expect(app.shows("id:subscription-host-trigger")).toBe(false);
  expect(app.texts()).not.toContain("Quota");
  expect(app.texts()).not.toContain("Home");
  expect(app.texts()).not.toContain("1/3");
  expect(app.texts()).toContain("42%");

  // Does not rotate at the old 9s mark or before 30s; rotates smoothly after 30s.
  await clock.fastForward(10_000);
  expect(app.texts()).toContain("42%");
  expect(app.texts()).not.toContain("88%");
  await clock.fastForward(19_000);
  expect(app.texts()).toContain("42%");
  expect(app.texts()).not.toContain("88%");
  await clock.fastForward(1500);
  expect(app.texts()).toContain("88%");

  // Continues rotating through all eligible hosts every 30s and wraps around.
  await clock.fastForward(30_000);
  expect(app.texts()).toContain("73%");
  await clock.fastForward(30_000);
  expect(app.texts()).toContain("42%");

  // Hovering the bottom bar immediately pauses rotation.
  await app.hover("id:subscription-bar");
  await clock.fastForward(40_000);
  expect(app.texts()).toContain("42%");
  expect(app.texts()).not.toContain("88%");
  await app.hover("label:Elsewhere");
  await clock.fastForward(30_500);
  expect(app.texts()).toContain("88%");

  // Opening the single-source detail modal immediately pauses rotation.
  await app.press("text:88%");
  await app.waitFor("text:Subscription usage");
  await clock.fastForward(40_000);
  expect(app.texts()).toContain("88%");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Subscription usage"));
  await clock.fastForward(30_500);
  expect(app.texts()).toContain("73%");

  // Opening the all-hosts overview popover by hovering a segment pauses rotation even after leaving the bar into the card.
  await app.hover("text:73%");
  await app.waitFor("id:subscription-overview");
  await app.hover("id:subscription-overview-host-gpu");
  await clock.fastForward(40_000);
  expect(app.texts()).toContain("73%");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:subscription-overview"));
  await app.hover("label:Elsewhere");
  await clock.fastForward(30_500);
  expect(app.texts()).toContain("42%");
});

test("single eligible host stays stationary and never rotates", async () => {
  const app = await open("./fixtures/subscription-multi-host.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1200,
    height: 820,
    urlScheme: "yuki://fixture/single-valid",
    clock: {},
  });
  const clock = app.clock;
  if (!clock) {
    throw new Error("Expected a manual clock");
  }
  await app.waitFor("id:subscription-bar");
  expect(app.shows("id:subscription-host-trigger")).toBe(false);
  expect(app.texts()).not.toContain("Quota");
  expect(app.texts()).not.toContain("Home");
  expect(app.texts()).toContain("42%");
  await clock.fastForward(65_000);
  expect(app.texts()).toContain("42%");
});

test("hovering any CLI segment opens all-hosts overview without flickering across segments or triggering on empty bar space, and clicking opens source details", async () => {
  const app = await open("./fixtures/subscription-multi-host.tsx", {
    platform: "macos",
    locale: "en-US",
    width: 1200,
    height: 820,
    urlScheme: "yuki://fixture/global-leader",
  });
  await app.waitFor("id:subscription-bar");
  expect(app.shows("id:subscription-host-trigger")).toBe(false);
  expect(app.texts()).not.toContain("Quota");
  expect(app.texts()).not.toContain("Most used");
  expect(app.texts()).not.toContain("Home");
  expect(app.texts()).not.toContain("1/3");

  // HoverCard trigger wraps only the natural width of the CLI segments, leaving trailing empty space outside.
  const bar = expectPresent(app.layout("id:subscription-bar"));
  const segments = expectPresent(app.layout("id:subscription-bar-segments"));
  expect(bar.x + bar.width - (segments.x + segments.width)).toBeGreaterThan(
    400,
  );

  // Hovering the empty right-hand space of the bar (center of the 1200px bar) does not open the overview.
  await app.hover("id:subscription-bar");
  await app.wait(350);
  expect(app.shows("id:subscription-overview")).toBe(false);

  // Hovering the first CLI segment opens the all-hosts overview showing online & offline hosts.
  await app.hover("text:42%");
  await app.waitFor("id:subscription-overview");
  const overviewTexts = app.texts();
  expect(overviewTexts).toContain("All hosts subscription usage");
  expect(overviewTexts).toContain("Home");
  expect(overviewTexts).toContain("DevBox");
  expect(overviewTexts).toContain("GpuNode");
  expect(overviewTexts).toContain("OfflineBox");
  expect(overviewTexts).toContain("Offline");
  expect(overviewTexts).toContain("88%");
  expect(overviewTexts).toContain("73%");

  // Moving directly to an adjacent CLI segment keeps the overview open without closing or flickering.
  await app.hover("id:subscription-bar-segments >> text:17%");
  await app.wait(350);
  expect(app.shows("id:subscription-overview")).toBe(true);

  // Moving pointer smoothly into the overview card keeps it open.
  await app.hover("id:subscription-overview-host-gpu");
  await app.wait(300);
  expect(app.shows("id:subscription-overview")).toBe(true);

  // Moving pointer away from both segments and overview closes it.
  await app.hover("label:Elsewhere");
  await app.waitUntil(() => !app.shows("id:subscription-overview"));

  // Hovering the second segment also opens the overview, and clicking GpuNode switches host and closes overview.
  await app.hover("id:subscription-bar-segments >> text:17%");
  await app.waitFor("id:subscription-overview");
  await app.hover("id:subscription-overview-host-gpu");
  await app.press("id:subscription-overview-host-gpu");
  await app.waitUntil(() => !app.shows("id:subscription-overview"));
  expect(app.texts()).toContain("73%");
  expect(app.texts()).not.toContain("GpuNode");
  // Outgoing host segments finish their vertical cross-transition and unmount cleanly.
  await app.waitUntil(() => !app.texts().includes("42%"));

  // Hovering a segment then clicking it automatically dismisses the overview and opens the single-source detail modal.
  await app.hover("id:subscription-bar-segments >> text:73%");
  await app.waitFor("id:subscription-overview");
  await app.press("id:subscription-bar-segments >> text:73%");
  await app.waitFor("text:Subscription usage");
  expect(app.shows("id:subscription-overview")).toBe(false);
  await app.press("label:Refresh subscription usage");
  await app.waitFor("text:79%");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Subscription usage"));
  expect(app.shows("id:subscription-overview")).toBe(false);
  expect(app.texts()).toContain("79%");
});

test("Chinese locale omits the Quota button and reducedMotion swaps immediately on 30s tick", async () => {
  const app = await open("./fixtures/subscription-multi-host.tsx", {
    platform: "web",
    locale: "zh-CN",
    width: 1200,
    height: 820,
    urlScheme: "yuki://fixture/global-leader",
    reducedMotion: true,
    clock: {},
  });
  const clock = app.clock;
  if (!clock) {
    throw new Error("Expected a manual clock");
  }
  await app.waitFor("id:subscription-bar");
  expect(app.shows("id:subscription-host-trigger")).toBe(false);
  expect(app.texts()).not.toContain("额度");
  expect(app.texts()).not.toContain("最高已用");
  expect(app.texts()).not.toContain("Home");
  expect(app.texts()).not.toContain("1/3");
  expect(app.texts()).toContain("42%");

  await clock.fastForward(30_500);
  expect(app.texts()).toContain("88%");
  expect(app.texts()).not.toContain("42%");
});

test("non-hover touch layout omits the Quota trigger and opens single-source details on segment press", async () => {
  const app = await open("./fixtures/subscription-multi-host.tsx", {
    platform: "ios",
    locale: "en-US",
    width: 390,
    height: 844,
    urlScheme: "yuki://fixture/global-leader/phone",
  });
  await app.waitFor("id:subscription-bar");
  expect(app.shows("id:subscription-host-trigger")).toBe(false);
  expect(app.texts()).not.toContain("Quota");
  expect(app.texts()).not.toContain("Home");
  await app.press("text:42%");
  await app.waitFor("text:Subscription usage");
  expect(app.shows("id:subscription-overview")).toBe(false);
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Subscription usage"));
});

test("desktop removes the sidebar Settings footer and places an icon-only Settings button at the leading edge of SubscriptionBar", async () => {
  const app = await workspace(1440);
  await app.waitFor("id:subscription-bar");

  // Neither expanded nor collapsed desktop sidebar renders a footer Settings entry.
  expect(app.shows("id:desktop-sidebar >> label:Settings")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-settings")).toBe(false);
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.shows("id:desktop-sidebar >> label:Settings")).toBe(false);
  await app.press("label:Expand sidebar");
  await app.waitFor("label:Collapse sidebar");

  // The bottom bar places a single icon-only Settings button on the far left, followed by CLI segments (and no Quota button).
  const bar = expectPresent(app.layout("id:subscription-bar"));
  const settingsWrap = expectPresent(
    app.layout("id:subscription-bar-settings"),
  );
  const settingsBtn = expectPresent(
    app.layout("id:subscription-bar >> label:Settings"),
  );
  const segments = expectPresent(app.layout("id:subscription-bar-segments"));
  expect(app.shows("id:subscription-host-trigger")).toBe(false);
  expect(app.shows("id:subscription-bar-settings-icon")).toBe(true);
  expect(app.shows("id:subscription-bar >> text:Settings")).toBe(false);
  expect(app.shows("id:subscription-bar-settings-dot")).toBe(false);
  expect(settingsBtn.clipped).toBe(false);
  expect(settingsBtn.width).toBe(control.sm);
  expect(settingsBtn.height).toBe(control.sm);
  expect(Math.abs(settingsWrap.x - (bar.x + space[8]))).toBeLessThanOrEqual(1);
  expect(segments.x).toBeGreaterThanOrEqual(
    settingsWrap.x + settingsWrap.width,
  );
  expect(bar.x + bar.width - (segments.x + segments.width)).toBeGreaterThan(
    400,
  );
  expect(
    app.accessibility("id:subscription-bar >> label:Settings")?.selected,
  ).toBe(false);

  // Hovering the leading Settings button does not trigger the subscription overview HoverCard.
  await app.hover("id:subscription-bar-settings");
  await app.wait(350);
  expect(app.shows("id:subscription-overview")).toBe(false);

  // Clicking opens Settings while keeping SubscriptionBar fixed in place and highlighting the button.
  await app.press("id:subscription-bar >> label:Settings");
  await app.waitFor("id:settings-page");
  const barInSettings = expectPresent(app.layout("id:subscription-bar"));
  expect(barInSettings.y).toBe(bar.y);
  expect(barInSettings.height).toBe(bar.height);
  expect(barInSettings.clipped).toBe(false);
  expect(
    app.accessibility("id:subscription-bar >> label:Settings")?.selected,
  ).toBe(true);
  const selectedStyle = app.viewStyle("id:subscription-bar >> label:Settings");
  expect(selectedStyle?.backgroundColor).toBe(rgba(palette("light").selected));

  // Closing Settings returns to the workspace and clears the selected highlight without shifting the bar.
  await app.press("id:settings-page >> label:Back");
  await app.waitUntil(() => !app.shows("id:settings-page"));
  expect(expectPresent(app.layout("id:subscription-bar")).y).toBe(bar.y);
  expect(
    app.accessibility("id:subscription-bar >> label:Settings")?.selected,
  ).toBe(false);
  app.dispose();
});

test("desktop and tablet keep the leading Settings icon button visible even when no host has subscription readings", async () => {
  for (const [width, scheme] of [
    [1440, "yuki://fixture/leader/quota-empty/?conversation=main-site"],
    [1440, "yuki://fixture/leader/?conversation=main-site"],
    [900, "yuki://fixture/leader/quota-empty/?conversation=main-site"],
  ] as const) {
    const app = await open("./fixtures/leader-workspace.tsx", {
      platform: "web",
      locale: "zh-CN",
      width,
      height: 820,
      urlScheme: scheme,
    });
    await app.waitFor("id:subscription-bar");
    expect(app.shows("id:subscription-host-trigger")).toBe(false);
    expect(app.shows("id:subscription-bar-segments")).toBe(false);
    expect(app.shows("id:subscription-bar >> text:设置")).toBe(false);
    expect(app.shows("id:subscription-bar >> label:设置")).toBe(true);
    expect(app.count("label:设置")).toBe(1);
    const bar = expectPresent(app.layout("id:subscription-bar"));
    const settingsBtn = expectPresent(
      app.layout("id:subscription-bar >> label:设置"),
    );
    expect(settingsBtn.clipped).toBe(false);
    expect(Math.abs(settingsBtn.x - (bar.x + space[8]))).toBeLessThanOrEqual(1);
    await app.press("id:subscription-bar >> label:设置");
    await app.waitFor("id:settings-page");
    expect(
      app.accessibility("id:subscription-bar >> label:设置")?.selected,
    ).toBe(true);
    app.dispose();
  }
});

test("SubscriptionBar settings icon shows the update corner mark and accessible update label when an update is available", async () => {
  const app = await open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1440,
    height: 820,
    urlScheme:
      "yuki://fixture/leader/quota-empty-update-available/?conversation=main-site",
  });
  await app.waitFor("id:subscription-bar");
  expect(app.shows("id:subscription-bar-settings-dot")).toBe(true);
  const btn = "id:subscription-bar >> label:Settings, Host update available";
  expect(app.shows(btn)).toBe(true);
  await app.press(btn);
  await app.waitFor("id:settings-page");
  expect(app.shows("id:subscription-bar-settings-dot")).toBe(true);
  expect(app.accessibility(btn)?.selected).toBe(true);
  app.dispose();
});

test("phone keeps Settings in More tab and omits the leading Settings icon from SubscriptionBar", async () => {
  const withReadings = await workspace(390);
  await withReadings.waitFor("id:subscription-bar");
  expect(withReadings.shows("id:subscription-bar-settings")).toBe(false);
  expect(withReadings.shows("id:subscription-bar >> label:Settings")).toBe(
    false,
  );
  withReadings.dispose();

  const emptyReadings = await open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    locale: "en-US",
    width: 390,
    height: 820,
    urlScheme: "yuki://fixture/leader/quota-empty/?conversation=main-site",
  });
  await emptyReadings.waitFor("label:More");
  expect(emptyReadings.shows("id:subscription-bar")).toBe(false);
  await emptyReadings.press("label:More");
  await emptyReadings.waitFor("label:Settings");
  // Without optional destinations, Settings is the very first row below the header.
  const capsule = "id:island-capsule";
  await emptyReadings.waitFor(capsule);
  expect(emptyReadings.count(capsule)).toBe(1);
  const unread = expectPresent(emptyReadings.layout(capsule));
  expect(unread.y + unread.height).toBeLessThanOrEqual(
    expectPresent(emptyReadings.layout("label:Settings")).y,
  );
  await emptyReadings.press("label:Settings");
  await emptyReadings.waitFor("label:Appearance");
  expect(emptyReadings.count(capsule)).toBe(1);
  await emptyReadings.press(capsule);
  await emptyReadings.waitFor("id:island-card");
  emptyReadings.dispose();
});

test("a Magpie-only machine shows independent accounts and refreshes the selected one", async () => {
  const app = await open("./fixtures/leader-workspace.tsx", {
    platform: "web",
    locale: "en-US",
    width: 1440,
    height: 820,
    urlScheme: "yuki://fixture/leader/quota-magpie/?conversation=main-site",
  });
  await app.waitFor("text:51%");
  expect(app.shows("id:subscription-logo-DeepSeek")).toBe(true);
  expect(app.shows("id:subscription-logo-Zhipu")).toBe(true);
  expect(app.shows("id:subscription-logo-generic")).toBe(true);
  await app.press("text:62%");
  await app.waitFor("text:Magpie · 智谱 GLM · 2");
  expect(app.texts()).toContain("9%");
  await app.press("label:Refresh subscription usage");
  await app.waitFor("text:77%");
  expect(app.texts()).toContain("51%");
});
