import { expect, test } from "nsh/test";
import {
  fontFamily,
  monoFontFamily,
  monospaceFont,
  systemFont,
} from "../src/components/theme";
import { createLanguagePreference, useText } from "../src/i18n";

const language = createLanguagePreference();
const text = useText();

test("running text has proportional faces and code keeps its own monospace stack", () => {
  const ui = systemFont.split(", ");
  const mono = monospaceFont.split(", ");
  expect(ui[0]).toBe("Inter Variable");
  expect(ui).not.toContain("IBM Plex Mono");
  expect(ui.at(-1)).toBe("sans-serif");
  expect(mono[0]).toBe("IBM Plex Mono");
  expect(mono).not.toContain("Inter Variable");
  expect(mono.at(-1)).toBe("monospace");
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

test("Appearance names each shipped face, in both languages, as what an empty field means", () => {
  language.set("en");
  expect(text("shippedFont")).toBe(systemFont.split(",")[0]);
  expect(text("shippedMonoFont")).toBe(monospaceFont.split(",")[0]);
  language.set("zh");
  expect(text("shippedFont")).toBe(systemFont.split(",")[0]);
  expect(text("shippedMonoFont")).toBe(monospaceFont.split(",")[0]);
});
