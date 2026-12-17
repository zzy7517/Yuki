import { expect, test } from "nsh/test";
import { monospaceFont, systemFont } from "../src/components/theme";
import { createLanguagePreference, useText } from "../src/i18n";

// Interface and monospace surfaces both use JetBrains Mono (`theme.ts`) by default, followed by
// system monospace and system CJK fallbacks. Appearance says the same of its two empty font fields.
const language = createLanguagePreference();
const text = useText();

test("interface stack uses JetBrains Mono, then system monospace and Chinese fallbacks", () => {
  const faces = systemFont.split(", ");
  expect(faces[0]).toBe("JetBrains Mono");
  expect(faces[1]).toBe("ui-monospace");
  expect(faces.at(-1)).toBe("sans-serif");
  expect(faces).toContain('"PingFang SC"');
  expect(systemFont).toBe(monospaceFont);
});

test("what machines name is the shipped monospace face, then the system's monospace ones", () => {
  const faces = monospaceFont.split(", ");
  expect(faces[0]).toBe("JetBrains Mono");
  expect(faces[1]).toBe("ui-monospace");
  expect(faces.at(-1)).toBe("sans-serif");
  expect(faces).toContain('"PingFang SC"');
});

test("Appearance names each shipped face, in both languages, as what an empty field means", () => {
  language.set("en");
  expect(text("shippedFont")).toBe(systemFont.split(",")[0]);
  expect(text("shippedMonoFont")).toBe(monospaceFont.split(",")[0]);
  language.set("zh");
  expect(text("shippedFont")).toBe(systemFont.split(",")[0]);
  expect(text("shippedMonoFont")).toBe(monospaceFont.split(",")[0]);
});
