import {
  fontFamily,
  monoFontFamily,
  monospaceFont,
  systemFont,
} from "../src/ui";
import { expect, open, test } from "nsh/test";

import { createLanguagePreference, useText } from "../src/i18n";

const language = createLanguagePreference();
const text = useText();

test("running text has proportional faces and code keeps its own monospace stack", () => {
  const ui = systemFont.split(", ");
  const mono = monospaceFont.split(", ");
  expect(ui).toContain("Inter Variable");
  expect(ui).not.toContain("IBM Plex Mono");
  expect(ui.at(-1)).toBe("sans-serif");
  expect(mono[0]).toBe("IBM Plex Mono");
  expect(mono).not.toContain("Inter Variable");
  expect(mono.at(-1)).toBe("monospace");
});

test("Apple clients and browsers request Apple faces first, other native clients keep Inter", async () => {
  for (const platform of [
    "macos",
    "ios",
    "web",
    "linux",
    "windows",
    "android",
  ] as const) {
    const app = await open("./fixtures/reading.tsx", {
      platform,
      width: 400,
      height: 600,
    });
    await app.waitFor("text:Reading");
    const fonts = app.spanStyle("text:Reading").fontFamily?.split(", ") ?? [];
    if (platform === "macos" || platform === "ios" || platform === "web") {
      expect(fonts.slice(0, 3)).toEqual([
        "-apple-system",
        "BlinkMacSystemFont",
        "Inter Variable",
      ]);
    } else {
      expect(fonts[0]).toBe("Inter Variable");
    }
    if (platform === "macos") {
      for (const word of ["正文", "说明"]) {
        const stack =
          app.spanStyle(`text:${word}`).fontFamily?.split(", ") ?? [];
        expect(stack.slice(0, 2)).toEqual([
          "-apple-system",
          "BlinkMacSystemFont",
        ]);
        expect(stack.find((name) => name.includes(" SC"))).toBe(
          '"PingFang SC"',
        );
      }
    }
    app.dispose();
  }
});

test("Chinese faces precede generic fallback in both stacks", () => {
  for (const [stack, generic] of [
    [systemFont, "system-ui"],
    [monospaceFont, "monospace"],
  ] as const) {
    const faces = stack.split(", ");
    for (const cjk of [
      '"PingFang SC"',
      '"Microsoft YaHei"',
      '"Noto Sans CJK SC"',
      '"Noto Sans SC"',
    ]) {
      expect(faces.indexOf(cjk)).toBeGreaterThan(0);
      expect(faces.indexOf(cjk)).toBeLessThan(faces.indexOf(generic));
    }
  }
});

test("Appearance prepends each local family only to its own defaults", () => {
  const prefs = { interface: "  Local UI ", mono: "Local Mono" };
  expect(fontFamily(prefs.interface)).toBe(`"Local UI", ${systemFont}`);
  expect(monoFontFamily(prefs)).toBe(`"Local Mono", ${monospaceFont}`);
  expect(fontFamily(" ")).toBe(systemFont);
  expect(monoFontFamily({ mono: "" })).toBe(monospaceFont);
});

test("Appearance describes automatic interface font selection without exposing CSS aliases", () => {
  language.set("en");
  expect(text("shippedFont")).toBe("Automatic");
  expect(text("shippedMonoFont")).toBe(monospaceFont.split(",")[0]);
  language.set("zh");
  expect(text("shippedFont")).toBe("自动");
  expect(text("shippedMonoFont")).toBe(monospaceFont.split(",")[0]);
});
