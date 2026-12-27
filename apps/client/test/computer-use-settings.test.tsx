import { type App, expect, open, type Platform } from "nsh/test";
import { test } from "./async-test";
import { control } from "../src/components/tokens";

// Settings › Computer use, on hosts that say what they have of it (the fixture's scenarios). The
// client draws only what the host declares, whichever device it runs on; loosening the rules asks
// for the code that counts and tightening asks for nothing.

const fixture = "./fixtures/computer-use-settings.tsx";

interface Options {
  width?: number;
  platform?: Platform;
  locale?: string;
  /** Open on the directory, as a phone does before a section is picked. */
  directory?: boolean;
}

async function openAt(scenario: string, options: Options = {}): Promise<App> {
  return open(fixture, {
    width: options.width ?? 1280,
    height: 900,
    locale: options.locale ?? "en-US",
    platform: options.platform ?? "macos",
    urlScheme: `yuki://fixture/${scenario}${options.directory === true ? "-directory" : ""}`,
  });
}

/** Everything the host was asked, as the fixture lists the calls. */
function callsOf(app: App): string {
  return app.texts().find((line) => line.startsWith("Calls:")) ?? "";
}

function requireLayout(
  app: App,
  selector: string,
): { x: number; y: number; width: number; height: number; clipped: boolean } {
  const box = app.layout(selector);
  expect(box).not.toBeNull();
  return box ?? { x: -1, y: -1, width: -1, height: -1, clipped: true };
}

test("the entry sits in Agents and tools right after Plugins when the host declares computer use", async () => {
  const app = await openAt("ready", { width: 1440 });
  await app.waitFor("label:Computer use");
  const names = ["Agents and tools", "Plugins", "Computer use", "Workflow"];
  const order = app.texts().filter((text) => names.includes(text));
  // The directory's own words come before the breadcrumb, which repeats the group's name.
  expect(order.slice(0, 4)).toEqual(names);
  // The page itself opens on the section it was opened at.
  await app.waitFor("id:computer-use-settings");
  app.dispose();
});

test("a host that declares nothing of computer use has no entry, on a Mac client too", async () => {
  const app = await openAt("none", { width: 1440 });
  await app.waitFor("label:Appearance");
  expect(app.count("label:Computer use")).toBe(0);
  expect(app.count("text:Computer use")).toBe(0);
  app.dispose();
});

for (const [scenario, word] of [
  ["ready", "Off"],
  ["on", "On"],
  ["paused-user", "Paused"],
] as const) {
  test(`the phone's directory says ${word} beside the entry (${scenario})`, async () => {
    const app = await openAt(scenario, { width: 390, directory: true });
    await app.waitFor("label:Computer use");
    const texts = app.texts();
    const at = texts.indexOf("Computer use");
    expect(at).toBeGreaterThan(0);
    expect(texts.slice(at, at + 3)).toContain(word);
    app.dispose();
  });
}

const banners = {
  "helper-missing": [
    "This version of Yuki has no computer use helper",
    "Update the Yuki app to use computer use",
  ],
  "helper-mismatch": [
    "The computer use helper doesn't match this host",
    "Update the Yuki app to use computer use",
  ],
  "accessibility-missing": [
    "Accessibility isn't allowed yet",
    "Use the Accessibility button above to allow it",
  ],
  "screen-recording-missing": [
    "Screen Recording isn't allowed yet",
    "Use the Screen Recording button above to allow it",
  ],
  "screen-recording-expired": [
    "macOS wants Screen Recording confirmed again",
    "macOS asks about once a month. Allow it again and computer use goes on",
  ],
  // Said by the host's code, as every other one is: the helper's state alone words nothing.
  "helper-error": [
    "The computer use helper failed to start. Opening this page tries again",
  ],
} as const;

for (const [scenario, lines] of Object.entries(banners)) {
  test(`${scenario} has its banner over the page`, async () => {
    const app = await openAt(scenario);
    await app.waitFor(`text:${lines[0]}`);
    for (const line of lines) {
      expect(app.shows(`text:${line}`)).toBe(true);
    }
    app.dispose();
  });
}

/** No banner, checked once the page under where it would stand is drawn. */
async function expectNoBanner(app: App): Promise<void> {
  await app.waitFor("id:computer-use-general");
  for (const lines of Object.values(banners)) {
    expect(app.shows(`text:${lines[0]}`)).toBe(false);
  }
}

test("nothing in the way means no banner", async () => {
  const app = await openAt("on");
  await expectNoBanner(app);
  app.dispose();
});

test("a helper that failed with no problem code is not worded here: the banner follows the code", async () => {
  const app = await openAt("helper-uncoded");
  await expectNoBanner(app);
  // The controls are drawn as the host declares them, all the same.
  expect(app.count("id:computer-use-enable")).toBe(1);
  expect(app.count("id:computer-use-switch")).toBe(1);
  app.dispose();
});

test("a problem code no client knows yet is not worded here", async () => {
  const app = await openAt("problem-unknown");
  await expectNoBanner(app);
  expect(app.count("id:computer-use-enable")).toBe(1);
  app.dispose();
});

test("a helper that is there and not started yet is no problem: no banner, and the page is drawn to wait for it", async () => {
  const app = await openAt("idle");
  await expectNoBanner(app);
  expect(app.count("id:computer-use-switch")).toBe(1);
  await app.waitFor("id:computer-use-permissions");
  // Not talked to yet, so neither permission is known.
  await app.waitFor("text:Not checked yet");
  expect(app.count("text:Not checked yet")).toBe(2);
  expect(app.count("text:Not allowed yet")).toBe(0);
  // Asking for the status on opening is what makes the host start the helper: once, no more.
  expect(callsOf(app)).toBe("Calls: computerUse.status {}");
  app.dispose();
});

test("a host with only computerUse.status shows the description and the banner, and draws no control", async () => {
  const app = await openAt("status-only");
  await app.waitFor("text:This version of Yuki has no computer use helper");
  expect(
    app.shows(
      "text:Let agents operate the apps on this Mac. Available only on the Mac the host runs on; the agent never brings a window to the front",
    ),
  ).toBe(true);
  for (const id of [
    "computer-use-general",
    "computer-use-enable",
    "computer-use-permissions",
    "computer-use-approval",
    "computer-use-apps",
  ]) {
    expect(app.count(`id:${id}`)).toBe(0);
  }
  expect(app.count("label:Four-digit code")).toBe(0);
  // Opening the page is the host's one more try at its helper: asked once, and for nothing else.
  expect(callsOf(app)).toBe("Calls: computerUse.status {}");
  app.dispose();
});

test("the page shows the code the host published, not the one the status operation answers; turning on sends it, turning off sends none", async () => {
  const app = await openAt("ready");
  await app.waitFor("id:computer-use-proof");
  // The published status says 1111, and so does the page: what the status operation answered
  // (9999) is not used, for the code does not change while the host runs.
  await app.waitFor("text:1111");
  expect(app.count("text:9999")).toBe(0);

  await app.press("id:computer-use-switch");
  await app.waitFor("role:dialog");
  // The dialog covers the page, so it shows the code itself.
  expect(app.count("text:1111")).toBe(2);
  expect(app.enabled("label:Turn on computer use")).toBe(false);
  await app.type("label:Four-digit code", "1111");
  await app.press("label:Turn on computer use");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(callsOf(app)).toContain(
    'computerUse.setEnabled {"enabled":true,"proof":"1111"}',
  );
  // The switch follows the status the host published.
  await app.waitUntil(
    () => app.accessibility("id:computer-use-switch")?.checked === "true",
  );
  await app.waitUntil(
    () =>
      app.count("text:While off, agents are offered no computer use tools") ===
      0,
  );
  // ... and the code after the write is the one from before it.
  await app.waitFor("id:computer-use-proof");
  expect(app.count("text:1111")).toBe(1);
  // Asked for once, on opening: a status the host publishes is not a reason to ask again.
  expect(callsOf(app).split("computerUse.status").length - 1).toBe(1);

  await app.press("id:computer-use-switch");
  await app.waitUntil(
    () => app.accessibility("id:computer-use-switch")?.checked === "false",
  );
  expect(callsOf(app)).toContain('computerUse.setEnabled {"enabled":false}');
  expect(callsOf(app)).not.toContain('{"enabled":false,"proof"');
  expect(app.count("role:dialog")).toBe(0);
  app.dispose();
});

test("a code that is not the one shown is refused on the page, before the host is asked", async () => {
  const app = await openAt("ready");
  await app.waitFor("text:1111");
  await app.press("id:computer-use-switch");
  await app.waitFor("role:dialog");
  await app.type("label:Four-digit code", "0000");
  await app.press("label:Turn on computer use");
  await app.waitFor(
    "text:That is not the code shown. Read it again and type it",
  );
  expect(callsOf(app)).not.toContain("setEnabled");
  expect(app.value("label:Four-digit code")).toBe("");
  expect(app.enabled("label:Turn on computer use")).toBe(false);
  await app.type("label:Four-digit code", "1111");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    callsOf(app).includes(
      'computerUse.setEnabled {"enabled":true,"proof":"1111"}',
    ),
  );
  app.dispose();
});

test("a loosening the host refuses for the code is said in the client's words, and the dialog stays", async () => {
  // The page was shown 1111, and the host has replaced it since: the code matches the page,
  // so it is sent, and the host refuses it.
  const app = await openAt("stale-code", { locale: "zh-CN" });
  await app.waitFor("text:1111");
  await app.press("id:computer-use-switch");
  await app.waitFor("role:dialog");
  await app.type("label:四位码", "1111");
  await app.press("label:打开电脑操作");
  await app.waitFor("text:和显示的码不一样，请照着重新输入");
  expect(callsOf(app)).toContain(
    'computerUse.setEnabled {"enabled":true,"proof":"1111"}',
  );
  expect(app.count("role:dialog")).toBe(1);
  // The host's own sentence is not what the person reads.
  expect(
    app.shows(
      "text:That is not the code shown on the Computer Use page. Read it again and retry.",
    ),
  ).toBe(false);
  app.dispose();
});

test("a loosening the host refuses for any other reason is said in the host's own sentence", async () => {
  const app = await openAt("other-refusal");
  await app.waitFor("text:1111");
  await app.press("id:computer-use-switch");
  await app.waitFor("role:dialog");
  await app.type("label:Four-digit code", "1111");
  await app.press("label:Turn on computer use");
  await app.waitFor("text:The helper is not running.");
  expect(app.count("role:dialog")).toBe(1);
  // The code's two sentences are not said, for the code was right.
  expect(
    app.count("text:That is not the code shown. Read it again and type it"),
  ).toBe(0);
  expect(app.count("text:Type the four-digit code shown here")).toBe(0);
  app.dispose();
});

test("switching to Don't ask asks for the code, and back to Ask first does not", async () => {
  const app = await openAt("on");
  await app.waitFor("id:computer-use-approval-auto");
  await app.waitFor("text:1111");
  await app.press("id:computer-use-approval-auto >> label:Don't ask");
  await app.waitFor("role:dialog");
  await app.type("label:Four-digit code", "1111");
  await app.press("label:Switch to don't ask");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(callsOf(app)).toContain(
    'computerUse.setApproval {"approval":"auto","proof":"1111"}',
  );
  await app.press("id:computer-use-approval-ask >> label:Ask first");
  await app.waitUntil(() =>
    callsOf(app).includes('computerUse.setApproval {"approval":"ask"}'),
  );
  expect(app.count("role:dialog")).toBe(0);
  app.dispose();
});

test("pausing asks for nothing; resuming asks for the code and says that the person paused", async () => {
  const app = await openAt("on");
  await app.waitFor("text:1111");
  await app.press("id:computer-use-pause >> label:Pause");
  await app.waitFor("text:Paused");
  await app.waitFor("text:You paused it");
  expect(callsOf(app)).toContain("computerUse.pause {}");
  expect(app.count("role:dialog")).toBe(0);

  await app.press("id:computer-use-pause >> label:Resume");
  await app.waitFor("role:dialog");
  await app.type("label:Four-digit code", "1111");
  await app.press("label:Resume computer use");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  expect(callsOf(app)).toContain('computerUse.resume {"proof":"1111"}');
  await app.waitUntil(() => !app.shows("text:Paused"));
  app.dispose();
});

test("a pause is always said as the person's, in Chinese too", async () => {
  const app = await openAt("paused-user", { locale: "zh-CN" });
  await app.waitFor("text:你按了暂停");
  expect(app.shows("text:已暂停")).toBe(true);
  expect(app.shows("text:电脑操作")).toBe(true);
  await app.press("id:computer-use-pause >> label:继续");
  await app.waitFor("role:dialog");
  await app.waitFor("text:确认是你本人在操作：请输入这四位码");
  app.dispose();
});

test("a pause is always said as the person's, whatever reason a host gives", async () => {
  const app = await openAt("paused-other");
  await app.waitFor("text:You paused it");
  // Only a person pauses it: the client has no words for any other reason.
  expect(app.count("text:Its session stopped, so it paused")).toBe(0);
  expect(app.shows("text:Paused")).toBe(true);
  expect(app.count("id:computer-use-pause >> label:Resume")).toBe(1);
  app.dispose();
});

test("each permission says whether it is allowed and asks the host for the one that is not", async () => {
  const app = await openAt("permissions");
  await app.waitFor("id:computer-use-permissions");
  expect(app.count("text:Not allowed yet")).toBe(2);
  await app.press("id:computer-use-accessibility >> label:Ask to allow");
  await app.waitUntil(() =>
    callsOf(app).includes(
      'computerUse.requestPermission {"kind":"accessibility"}',
    ),
  );
  // Accessibility allowed: nothing left to ask for there; Screen Recording still waits.
  await app.waitFor(
    "id:computer-use-screenRecording >> label:Open System Settings",
  );
  expect(app.count("label:Ask to allow")).toBe(0);
  expect(app.count("text:Allowed")).toBe(1);
  expect(app.count("text:Not allowed yet")).toBe(1);
  await app.press(
    "id:computer-use-screenRecording >> label:Open System Settings",
  );
  await app.waitUntil(() =>
    callsOf(app).includes(
      'computerUse.requestPermission {"kind":"screenRecording"}',
    ),
  );
  await app.waitUntil(() => app.count("text:Allowed") === 2);
  expect(app.count("label:Open System Settings")).toBe(0);
  expect(app.count("text:Not allowed yet")).toBe(0);
  app.dispose();
});

test("the permissions are only read where the host cannot be asked for them", async () => {
  const app = await openAt("on");
  await app.waitFor("id:computer-use-accessibility");
  expect(app.count("text:Allowed")).toBe(2);
  expect(app.count("label:Ask to allow")).toBe(0);
  expect(app.count("label:Open System Settings")).toBe(0);
  app.dispose();
});

test("allowed apps are listed with what an approval is bound to, and each can be revoked", async () => {
  const app = await openAt("on");
  await app.waitFor("id:computer-use-apps");
  for (const text of [
    "Notes",
    "com.apple.Notes · Signed by Software Signing · Last used 1h",
    "Terminal",
    "com.apple.Terminal · Not used yet",
  ]) {
    expect(app.shows(`text:${text}`)).toBe(true);
  }
  // The list is at the page's foot: bring it into view.
  await app.scroll("id:computer-use-settings", 2000);
  await app.press("id:computer-use-app-0 >> label:Revoke access to Notes");
  await app.waitUntil(() =>
    callsOf(app).includes(
      'computerUse.revokeApp {"bundleId":"com.apple.Notes"}',
    ),
  );
  await app.waitUntil(() => !app.shows("text:Notes"));
  expect(app.shows("text:Terminal")).toBe(true);
  app.dispose();
});

test("an empty allow list says what fills it", async () => {
  const app = await openAt("no-apps");
  await app.waitFor("id:computer-use-apps-empty");
  expect(app.shows("text:Apps you chose “Always allow” for appear here")).toBe(
    true,
  );
  expect(app.count("text:Revoke")).toBe(0);
  app.dispose();
});

for (const [place, options] of [
  ["the web build", { platform: "web" }],
  ["the phone layout", { width: 390 }],
] as const) {
  test(`${place} offers no loosening and says where to do it`, async () => {
    const app = await openAt("ready", { ...options });
    await app.waitFor("id:computer-use-settings");
    await app.waitFor("text:Off");
    expect(app.count("id:computer-use-switch")).toBe(0);
    expect(app.count("id:computer-use-proof")).toBe(0);
    expect(app.count("id:computer-use-approval-auto")).toBe(0);
    expect(app.shows("text:Turn it on from the Yuki app on this Mac")).toBe(
      true,
    );
    expect(
      app.shows("text:Switch to “Don't ask” from the Yuki app on this Mac"),
    ).toBe(true);
    // Tightening is anyone's, anywhere: asking first stays, and so does the allow list.
    expect(app.count("id:computer-use-approval-ask")).toBe(1);
    expect(app.count("id:computer-use-apps")).toBe(1);
    app.dispose();
  });
}

test("the web build can still turn off, ask again and pause; a pause there says where to resume", async () => {
  const off = await openAt("on", { platform: "web" });
  await off.waitFor("id:computer-use-switch");
  await off.press("id:computer-use-switch");
  await off.waitUntil(() =>
    callsOf(off).includes('computerUse.setEnabled {"enabled":false}'),
  );
  expect(off.count("role:dialog")).toBe(0);
  off.dispose();

  const paused = await openAt("paused-user", { platform: "web" });
  await paused.waitFor(
    "text:You paused it · Resume it from the Yuki app on this Mac",
  );
  expect(paused.count("label:Resume")).toBe(0);
  expect(paused.count("text:Paused")).toBeGreaterThan(0);
  paused.dispose();
});

test("rows sized by what they hold are not collapsed", async () => {
  const app = await openAt("on");
  await app.waitFor("id:computer-use-apps");
  await app.waitFor("text:1111");
  for (const id of [
    "computer-use-enable",
    "computer-use-proof",
    "computer-use-pause",
    "computer-use-accessibility",
    "computer-use-screenRecording",
    "computer-use-approval-ask",
    "computer-use-approval-auto",
    "computer-use-app-0",
  ]) {
    const box = requireLayout(app, `id:${id}`);
    expect(box.height).toBeGreaterThanOrEqual(control.sm);
    expect(box.width).toBeGreaterThan(control.sm);
    expect(box.clipped).toBe(false);
  }
  // What stands inside a row, and the words under a radio, have a height of their own and
  // stay inside it: a row's children take the row's middle, and a block with no height of its
  // own reads as nothing there.
  const inside = (row: string, inner: string): void => {
    const outer = requireLayout(app, `id:${row}`);
    const box = requireLayout(app, `id:${row} >> ${inner}`);
    expect(box.height).toBeGreaterThan(0);
    expect(box.y).toBeGreaterThanOrEqual(outer.y - 1);
    expect(box.y + box.height).toBeLessThanOrEqual(outer.y + outer.height + 1);
  };
  inside("computer-use-proof", "text:1111");
  inside(
    "computer-use-approval-ask",
    "text:The agent asks before it operates an app for the first time",
  );
  inside(
    "computer-use-app-0",
    "text:com.apple.Notes · Signed by Software Signing · Last used 1h",
  );
  inside("computer-use-accessibility", "text:Allowed");
  const revoke = requireLayout(
    app,
    "id:computer-use-app-0 >> label:Revoke access to Notes",
  );
  expect(revoke.height).toBeGreaterThanOrEqual(control.sm);
  app.dispose();
});

for (const [layout, width] of [
  ["desktop", 1440],
  ["tablet", 1024],
  ["phone", 390],
] as const) {
  test(`the page reads the same on a ${layout}`, async () => {
    const app = await openAt("on", { width });
    await app.waitFor("id:computer-use-settings");
    await app.waitFor("id:computer-use-general");
    // A phone offers no loosening, so no code there; the rest reads the same.
    await app.waitFor(
      layout === "phone" ? "id:computer-use-switch" : "text:1111",
    );
    const rows =
      layout === "phone"
        ? ["computer-use-enable"]
        : ["computer-use-enable", "computer-use-proof"];
    for (const id of rows) {
      const box = requireLayout(app, `id:${id}`);
      expect(box.clipped).toBe(false);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    expect(app.shows("text:Computer use")).toBe(true);
    // Nothing asks for a code until a loosening control is used (a phone's page is a dialog).
    expect(app.count("label:Four-digit code")).toBe(0);
    app.dispose();
  });
}
