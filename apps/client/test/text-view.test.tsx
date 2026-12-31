import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";

// A text shown (`TextSystem.View`, nsh TextView) with the view half of its plugins: the blocks the
// editor makes come back as the same blocks, and a plugin's two halves both take effect.

test("a shown text has its mentions, folded pastes and files as blocks, as the editor has", async () => {
  const app = await open("./fixtures/text-compare.tsx", {
    width: 1280,
    height: 1400,
    locale: "en-US",
  });
  await app.waitFor("label:View");
  // Once in the editor, once where it is shown.
  await app.waitUntil(() => app.count("label:Mention Ada") === 2);
  expect(app.count("label:Unfold pasted text (24 lines)")).toBe(2);
  // In the editor a file is its name; shown, a press saves it.
  expect(app.count("label:File notes.pdf")).toBe(1);
  expect(app.count("label:Save notes.pdf · 47.1 KB")).toBe(1);
  expect(app.count("label:Copy code")).toBe(1);
  // Each line of a paragraph is a line where it is shown too, in a quote as well.
  expect(app.texts()).toContain("Keep the old flag\nuntil week 3.");
});

test("a plugin's editor half and view half both take effect", async () => {
  const app = await open("./fixtures/text-view.tsx", {
    width: 600,
    height: 400,
    locale: "en-US",
  });
  await app.waitFor("label:Ticket 12");
  await app.waitUntil(() => app.shows("text:editors: 1"));
  expect(app.shows("text:editor-looks: 1")).toBe(true);
  expect(app.shows("text:view-looks: 2")).toBe(true);
});

test("controls, headings and both prose paths use their dark reading roles", async () => {
  const app = await open("./fixtures/reading.tsx", {
    width: 800,
    height: 1100,
    locale: "en-US",
    colorScheme: "dark",
  });
  const c = palette("dark");
  await app.waitFor("text:Heading");
  expect(app.spanStyle("text:Reading").color).toBe(`${c.foreground}ff`);
  expect(app.spanStyle("text:Heading").color).toBe(`${c.strongInk}ff`);
  for (const word of ["正文", "说明"]) {
    const style = app.spanStyle(`text:${word}`);
    expect([style.fontSize, style.lineHeight, style.fontWeight]).toEqual([
      14, 24, 400,
    ]);
    expect(style.color).toBe(`${c.ink}ff`);
  }
  for (const word of ["强调", "重点"]) {
    const style = app.spanStyle(`text:${word}`);
    expect(style.color).toBe(`${c.strongInk}ff`);
    expect(style.fontWeight).toBe(600);
  }
  for (const [title, size] of [
    ["一级", 18],
    ["二级", 16],
    ["三级", 14],
    ["过程标题", 18],
  ] as const) {
    const style = app.spanStyle(`text:${title}`);
    expect([style.fontSize, style.lineHeight, style.fontWeight]).toEqual([
      size,
      24,
      600,
    ]);
  }
  expect(app.spanStyle("text:Heading").fontSize).toBe(20);
  for (const code of ["inline", "example"]) {
    const style = app.spanStyle(`text:${code}`);
    expect(style.color).toBe(`${c.ink}ff`);
    expect(style.backgroundColor).toBe(`${c.ink}0f`);
    expect(style.fontFamily?.split(", ")[0]).toBe("JetBrains Mono");
    expect(style.fontSize).toBe(12);
  }
  const block = app.spanStyle("text:sampleCode");
  expect(block.fontFamily?.split(", ")[0]).toBe("IBM Plex Mono");
  expect([block.fontSize, block.lineHeight]).toEqual([13, 18]);
  expect(app.spanStyle("text:引用段落").color).toBe(`${c.muted}ff`);
  expect(app.shows("label:Pull request")).toBe(true);
  expect(app.shows("label:Issue")).toBe(true);
  app.dispose();
});

test("inline code leaves the text intact, inherits emphasis and honors custom fonts", async () => {
  const app = await open("./fixtures/reading.tsx", {
    platform: "macos",
    width: 780,
    height: 1200,
    locale: "zh-CN",
  });
  await app.waitFor("label:Mixed");
  expect(app.texts()).toContain("运行pnpm和git。");
  expect(app.layout("label:Mixed")?.height).toBe(24);
  const plain = app.spanStyle("text:pnpm");
  expect(plain.fontFamily?.split(", ")[0]).toBe("JetBrains Mono");
  expect(plain.fontWeight).toBe(400);
  expect(app.spanStyle("text:git").fontWeight).toBe(600);
  for (const word of ["customCode", "customNote"]) {
    const stack = app.spanStyle(`text:${word}`).fontFamily?.split(", ");
    expect(stack?.slice(0, 2)).toEqual(['"Local Mono"', "JetBrains Mono"]);
  }
  app.dispose();
});

test("chat paragraphs have breathing room without padding single breaks or compact text", async () => {
  const app = await open("./fixtures/reading.tsx", {
    width: 600,
    height: 600,
    locale: "zh-CN",
  });
  await app.waitFor("label:List");
  const height = (label: string) =>
    expectPresent(app.layout(`label:${label}`)).height;
  expect(height("Lines")).toBe(48);
  expect(height("Paragraphs") - height("Lines")).toBe(12);
  expect(height("Streaming")).toBe(height("Paragraphs"));
  expect(height("Compact")).toBe(44);
  expect(height("List") - height("Lines")).toBe(2);
  app.dispose();
});

test("chat list levels preserve the reading gaps and indentation", async () => {
  const app = await open("./fixtures/reading.tsx", {
    width: 600,
    height: 1600,
    locale: "zh-CN",
  });
  await app.waitFor("text:无序项");
  const pos = (word: string) => expectPresent(app.layout(`text:${word}`));
  const step = (from: string, to: string) => {
    const a = pos(from);
    const b = pos(to);
    return [b.x - a.x, b.y - a.y];
  };
  // Streaming: enter a sublist, read its next item, return to the parent.
  expect(step("第一组", "详情一 main")).toEqual([24, 28]);
  expect(step("详情一 main", "详情二")).toEqual([0, 26]);
  expect(step("详情二", "第二组")).toEqual([-24, 28]);

  // Finished reply. Native flex margins accumulate on a two-level return.
  expect(step("引言", "主项")).toEqual([24, 36]);
  expect(step("主项", "子项")).toEqual([24, 28]);
  expect(step("子项", "同级")).toEqual([0, 26]);
  expect(step("同级", "末级")).toEqual([24, 28]);
  expect(step("末级", "回到上级")).toEqual([-48, 30]);
  // The native column keeps the paragraph gap on plain list transitions.
  // List margins here would also reduce heading-to-list spacing a second time.
  expect(step("回到上级", "结语")).toEqual([-24, 36]);
  expect(step("结语", "无序项")).toEqual([24, 36]);

  // The first heading has no top margin. A note uses the same reading rules.
  expect(pos("一级").y).toBe(expectPresent(app.layout("label:Sections")).y);
  expect(step("过程标题", "说明 重点 和 example")).toEqual([0, 32]);
  app.dispose();
});

test("a complete reply keeps headings close to their lists and separates sections", async () => {
  const app = await open("./fixtures/reading.tsx", {
    platform: "macos",
    width: 800,
    height: 2100,
    locale: "zh-CN",
  });
  await app.waitFor("text:检查入口");
  const y = (name: string) => expectPresent(app.layout(`text:${name}`)).y;
  expect(y("任务概述")).toBe(expectPresent(app.layout("label:Report")).y);
  expect(y("补充说明") - y("任务概述")).toBe(36);
  // A 1pt rule with 16pt on each side, plus the previous 24pt line.
  expect(y("问题同步") - y("补充说明")).toBe(57);
  expect(y("现象") - y("问题同步")).toBe(40);
  expect(y("影响范围") - y("现象")).toBe(32);
  expect(y("根因") - y("影响范围")).toBe(40);
  expect(y("修复方案") - y("根因")).toBe(32);
  expect(y("检查入口") - y("修复方案")).toBe(28);
  app.dispose();
});
