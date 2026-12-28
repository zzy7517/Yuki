import { expect, open } from "nsh/test";
import { test } from "./async-test";
import { testThemes, themeStorage } from "./theme-storage";

// A skin changes how computer use looks, never what it says (docs/DESIGN.md §3). Every theme in
// `testThemes` is opened on the Settings page and on an approval card, and what each shows is
// compared with the first: the same words, the same controls, in the same order.

/** Every button a page shows, by its label and whether it can be pressed. */
function buttonsOf(app: Awaited<ReturnType<typeof open>>): string[] {
  const controls: string[] = [];
  for (let at = 0; ; at++) {
    const node = app.accessibility(`role:button >> nth=${at}`);
    if (node === null) {
      break;
    }
    controls.push(`${node.label ?? node.name}:${node.disabled ? "off" : "on"}`);
  }
  return controls;
}

async function said(
  fixture: string,
  urlScheme: string,
  skin: (typeof testThemes)[number],
  ready: string,
): Promise<string[]> {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 900,
    locale: "en-US",
    storage: themeStorage(skin),
    urlScheme,
  });
  await app.waitFor(ready);
  const texts = app.texts();
  const controls = buttonsOf(app);
  app.dispose();
  return [...texts, ...controls];
}

for (const [name, fixture, urlScheme, ready] of [
  [
    "the Settings page",
    "./fixtures/computer-use-settings.tsx",
    "yuki://fixture/on",
    "id:computer-use-apps",
  ],
  [
    "an approval card",
    "./fixtures/computer-use-ask.tsx",
    "yuki://fixture/card",
    "id:question-q-cu",
  ],
] as const) {
  test(`every theme says the same on ${name}`, async () => {
    const shown: Record<string, string[]> = {};
    for (const skin of testThemes) {
      shown[skin] = await said(fixture, urlScheme, skin, ready);
    }
    const first = shown[testThemes[0]] ?? [];
    expect(first.length).toBeGreaterThan(5);
    for (const skin of testThemes) {
      expect(shown[skin]).toEqual(first);
    }
  });
}
