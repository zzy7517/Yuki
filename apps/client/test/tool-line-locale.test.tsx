import { expect, open, test } from "nsh/test";

// The line says each call in the reader's language.
for (const [locale, line, one] of [
  [
    "en-US",
    "Read config.ts · Searched sameSite · Edited config.ts · Ran pnpm test · 1 more",
    "Read config.ts",
  ],
  [
    "zh-CN",
    "读取 config.ts · 搜索 sameSite · 编辑 config.ts · 运行 pnpm test · 还有 1 个",
    "读取 config.ts",
  ],
] as const) {
  test(`the folded line reads in ${locale}`, async () => {
    const app = await open("./fixtures/tool-line.tsx", {
      locale,
      width: 800,
      height: 400,
    });
    expect(app.texts()).toEqual([line, one]);
  });
}
