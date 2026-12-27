import { expect, open, test } from "nsh/test";

for (const [locale, count, untouched] of [
  ["en-US", "3 models", "{{count}} models"],
  ["zh-CN", "3 个模型", "{{count}} 个模型"],
] as const) {
  test(`a counted line is filled, and a placeholder nobody filled stays, in ${locale}`, async () => {
    const app = await open("./fixtures/i18n-placeholders.tsx", {
      locale,
      width: 600,
      height: 300,
    });
    // The line carries `{{count}}`: a value under another name fills nothing.
    expect(app.texts()).toEqual([count, untouched]);
  });
}
