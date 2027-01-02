import { expect, it } from "vitest";
import { diffRemaining } from "@yuki/native";
import { readDiffOutput, splitMultiDiff } from "../src/workspace-diff-output";

it("preserves raw sections while decoding quoted paths, rename targets and symmetric binary headers", () => {
  const first =
    'diff --git "a/old" "b/ignored"\nrename to "a\\tb\\042🌳"\n--- "a/old\\t"\n+++ b/ignored\n@@ -1 +3,2 @@ note\n--- content\n+++ content\n+x\r\n';
  const second = "diff --git a/x b/ y  b/x b/ y \nBinary files differ\n";
  const third = 'diff --git "a/q\\\"q" "b/q\\\"q"\nold mode 100644\n';
  const sections = splitMultiDiff([first, second, third].join(""));
  expect([...sections]).toEqual([
    ['a\tb"🌳', first],
    ["x b/ y ", second],
    ['q"q', third],
  ]);
  expect(readDiffOutput('a\tb"🌳', first)).toMatchObject({
    from: "old\t",
    change: "renamed",
    plus: 2,
    minus: 1,
    hunks: [
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 3,
        newLines: 2,
        heading: "note",
        lines: [
          { kind: "del", text: "-- content" },
          { kind: "add", text: "++ content" },
          { kind: "add", text: "x" },
        ],
      },
    ],
  });
  expect(readDiffOutput("x b/ y ", second)).toMatchObject({
    binary: true,
    plus: -1,
    minus: -1,
  });
});

it("accepts headerless provider hunks and counts only complete lines within both caps", () => {
  const patch = `@@ -0,0 +1,2501 @@\n${"+🌳\n".repeat(2501)}`;
  expect(readDiffOutput("p", patch)).toBeUndefined();
  const diff = readDiffOutput("p", patch, "patch");
  expect(diff).toMatchObject({ plus: 2500, minus: 0, truncated: true });
  expect(diff?.hunks[0]?.lines).toHaveLength(2500);
  const large = readDiffOutput(
    "p",
    [
      "@@ -0,0 +1,500 @@",
      `${"+\u0001".padEnd(2001, "\u0001")}\n`.repeat(500),
    ].join("\n"),
    "patch",
  );
  expect(large).toMatchObject({ truncated: true, plus: 152 });
  expect(large?.hunks[0]?.lines).toHaveLength(152);
  expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(
    1792 * 1024,
  );
});

it("charges escaped batch keys, UTF-8 and delimiters even on the first item", () => {
  const key = JSON.stringify(['\u0001"\t🌳', null]);
  const entry = { text: "\uD800雪" };
  const cost = Buffer.byteLength(JSON.stringify({ [key]: entry })) - 1;
  expect(diffRemaining(cost, entry, key)).toBe(0);
  expect(diffRemaining(cost - 1, entry, key)).toBe(-1);
});

it("keeps an exactly full wire reply and clips one extra byte after UTF-16 truncation", () => {
  // The first hunk ends on half a surrogate pair. A second hunk exercises
  // both array separators and all the different JSON text widths.
  const prefix = [
    "@@ -0,0 +1 @@ 🌳",
    `+${"x".repeat(1999)}🌳`,
    '@@ -1 +2,1001 @@ "more"',
    ' \0\b\t\v\f\r"\\\u007F\u0080\u07FF\u0800雪🌳\uD800',
  ].join("\n");
  const path = '🌳"\t';
  const patch = (width: number, extra: number): string =>
    [
      prefix,
      ...Array.from(
        { length: 1000 },
        (_, i) => `+${"a".repeat(width + Number(i < extra))}`,
      ),
    ].join("\n");
  const sample = readDiffOutput(path, patch(0, 0), "patch");
  const room = 1792 * 1024 - Buffer.byteLength(JSON.stringify(sample));
  const width = Math.floor(room / 1000);
  const exact = readDiffOutput(path, patch(width, room % 1000), "patch");
  expect(Buffer.byteLength(JSON.stringify(exact))).toBe(1792 * 1024);
  expect(exact?.plus).toBe(1001);
  const over = readDiffOutput(path, patch(width, (room % 1000) + 1), "patch");
  expect(over?.plus).toBe(1000);
  expect(over?.hunks[0]?.lines[0]?.text.at(-1)).toBe("\uD83C");
});

it("decodes Git UTF-8 octal escapes and mixed-quote binary/mode-only headers", () => {
  // Git emits octal-escaped UTF-8 bytes by default (core.quotePath=true):
  // é = \303\251, 中 = \344\270\255, 🌳 = \360\237\214\263
  const utf8Section = [
    String.raw`diff --git "a/\303\251.txt" "b/\344\270\255/\360\237\214\263.txt"`,
    String.raw`rename from "\303\251.txt"`,
    String.raw`rename to "\344\270\255/\360\237\214\263.txt"`,
    String.raw`--- "a/\303\251.txt"`,
    String.raw`+++ "b/\344\270\255/\360\237\214\263.txt"`,
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "",
  ].join("\n");
  const quotedToPlain =
    'diff --git "a/\\303\\251 \\"old\\".png" b/new.png\nBinary files differ\n';
  const plainToQuoted =
    'diff --git a/old.png "b/\\344\\270\\255 \\"new\\".png"\nold mode 100644\nnew mode 100755\n';
  const bothQuotedWithSpaceAndQuote =
    'diff --git "a/dir \\"b/x\\"" "b/dir \\"b/x\\""\nBinary files differ\n';
  const badOctalSection =
    'diff --git a/ok.txt "b/\\344\\270x\\400.txt"\nold mode 100644\nnew mode 100755\n';

  const sections = splitMultiDiff(
    [
      utf8Section,
      quotedToPlain,
      plainToQuoted,
      bothQuotedWithSpaceAndQuote,
      badOctalSection,
    ].join(""),
  );
  expect([...sections]).toEqual([
    ["中/🌳.txt", utf8Section],
    ["new.png", quotedToPlain],
    ['中 "new".png', plainToQuoted],
    ['dir "b/x"', bothQuotedWithSpaceAndQuote],
    ["\uFFFDx\\400.txt", badOctalSection],
  ]);

  expect(readDiffOutput("中/🌳.txt", utf8Section)).toMatchObject({
    from: "é.txt",
    change: "renamed",
    plus: 1,
    minus: 1,
  });
});
