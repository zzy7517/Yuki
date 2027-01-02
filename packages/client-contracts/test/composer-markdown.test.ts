import { expectPresent } from "../../../test/expect-present";
import { type DocNode, draftToDoc, serializeDoc } from "../src/composer-doc";
import { describe, expect, it } from "vitest";

import {
  docToMarkdown,
  markdownSource,
  restoreDoc,
  sameDoc,
  TOKEN_BASE,
} from "../src/composer-markdown";
import { isEditorCode, looksLikeMarkdown } from "../src/composer-paste";
import { samples } from "./fixtures/clipboard";

const text = (value: string, marks?: string[]): DocNode =>
  ({
    type: "text",
    text: value,
    ...(marks ? { marks: marks.map((type) => ({ type })) } : {}),
  }) as DocNode;
const p = (...content: DocNode[]): DocNode =>
  content.length ? { type: "paragraph", content } : { type: "paragraph" };
const doc = (...content: DocNode[]): DocNode => ({ type: "doc", content });
const mention = (id: string, label: string): DocNode => ({
  type: "mention",
  attrs: { id, label },
});
const paste = (value: string): DocNode => ({
  type: "pasteBlock",
  attrs: { id: "x", text: value },
});
const file = (id: string): DocNode => ({
  type: "attachment",
  attrs: { id, name: "a.png", contentType: "image/png", size: 3 },
});

describe("docToMarkdown", () => {
  it("writes plain lines as they were typed, the same text a plain draft sent", () => {
    const plain = doc(
      p(text("fix src/a_b.ts, 2*3*4 and C++ ")),
      p(),
      p(text("issue #786 <b>")),
    );
    expect(docToMarkdown(plain).text).toBe(
      "fix src/a_b.ts, 2*3*4 and C++ \n\nissue #786 <b>",
    );
    expect(docToMarkdown(plain).text).toBe(serializeDoc(plain).text);
  });

  it("keeps the wire format of mentions, pastes and files", () => {
    const value = doc(
      p(
        text("hi "),
        mention("m1", "Ada"),
        text(" see "),
        paste("l1\nl2\nl3\nl4"),
      ),
      p(file("f1"), text("end "), mention("m1", "Ada")),
    );
    const out = docToMarkdown(value);
    expect(out).toEqual(serializeDoc(value));
    expect(out.text).toBe("hi @Ada see l1\nl2\nl3\nl4\nend @Ada");
    expect(out.text.slice(...expectPresent(out.blocks[0]))).toBe(
      "l1\nl2\nl3\nl4",
    );
    expect(out.mentions).toEqual(["m1"]);
    expect(out.files).toEqual(["f1"]);
  });

  it("writes formatting as Markdown", () => {
    const value = doc(
      { type: "heading", attrs: { level: 2 }, content: [text("Plan")] },
      p(
        text("Keep the "),
        text("hover band", ["bold"]),
        text(" and "),
        text("Row", ["code"]),
        text(" "),
        text("gone", ["strike"]),
        text(" "),
        text("soft", ["italic"]),
      ),
      {
        type: "bulletList",
        content: [
          { type: "listItem", content: [p(text("one"))] },
          {
            type: "listItem",
            content: [
              p(text("two")),
              {
                type: "orderedList",
                attrs: { start: 3 },
                content: [{ type: "listItem", content: [p(text("deep"))] }],
              },
            ],
          },
        ],
      },
      {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: true },
            content: [p(text("done"))],
          },
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [p(text("todo"))],
          },
        ],
      },
      { type: "blockquote", content: [p(text("quoted")), p(text("twice"))] },
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [text("const a = `x`;\n```\nend")],
      },
      { type: "horizontalRule" },
      p({
        type: "text",
        text: "the PR",
        marks: [{ type: "link", attrs: { href: "https://x.y/1" } }],
      } as DocNode),
    );
    expect(docToMarkdown(value).text).toBe(
      [
        "## Plan",
        "",
        "Keep the **hover band** and `Row` ~~gone~~ *soft*",
        "",
        "- one",
        "- two",
        // A list starting past 1 may not interrupt a line: without the blank line it reads as
        // "two 3. deep".
        "",
        "  3. deep",
        "",
        "- [x] done",
        "- [ ] todo",
        "",
        "> quoted",
        "> twice",
        "",
        "````ts",
        "const a = `x`;",
        "```",
        "end",
        "````",
        "",
        "---",
        "",
        "[the PR](https://x.y/1)",
      ].join("\n"),
    );
  });

  it("escapes a block when asked", () => {
    const value = doc(p(text("- not a list *really*")));
    expect(docToMarkdown(value, () => "escaped").text).toBe(
      String.raw`\- not a list \*really\*`,
    );
  });

  it("keeps spaces outside emphasis", () => {
    const value = doc(p(text("a"), text(" bold ", ["bold"]), text("b")));
    expect(docToMarkdown(value).text).toBe("a **bold** b");
  });
});

describe("markdownSource and restoreDoc", () => {
  it("stands in for pastes and mentions, so the parser reads neither", () => {
    const sent = "ask @Ada about **this**: *a*\n*b*";
    const { source, stands } = markdownSource({
      text: sent,
      blocks: [[25, 32]],
      mentions: [{ id: "m1", label: "Ada" }],
    });
    expect(source).toBe("ask \uE000 about **this**: \uE001");
    expect(stands).toEqual([
      { type: "mention", attrs: { id: "m1", label: "Ada" } },
      { type: "pasteBlock", attrs: { id: "paste-25", text: "*a*\n*b*" } },
    ]);
    // What nsh's parser makes of the source, put back.
    const parsed = doc({
      type: "paragraph",
      attrs: { textAlign: null },
      content: [
        text("ask \uE000 about "),
        text("this", ["bold"]),
        text(": \uE001"),
      ],
    } as DocNode);
    expect(restoreDoc(parsed, stands)).toEqual(
      doc(
        p(
          text("ask "),
          mention("m1", "Ada"),
          text(" about "),
          text("this", ["bold"]),
          text(": "),
          { type: "pasteBlock", attrs: { id: "paste-25", text: "*a*\n*b*" } },
        ),
      ),
    );
  });

  it("makes each line of a paragraph a paragraph, and caps headings at three", () => {
    const parsed = doc(
      { type: "paragraph", content: [text("one\ntwo")] },
      { type: "heading", attrs: { level: 5 }, content: [text("deep")] },
    );
    expect(restoreDoc(parsed, [])).toEqual(
      doc(p(text("one")), p(text("two")), {
        type: "heading",
        attrs: { level: 3 },
        content: [text("deep")],
      }),
    );
  });

  it("keeps characters of the private use area the text already had", () => {
    const { source, stands } = markdownSource({ text: "icon \uE0A0 here" });
    const parsed = doc(p(text(source)));
    expect(restoreDoc(parsed, stands)).toEqual(
      doc(p(text("icon \uE0A0 here"))),
    );
  });
});

describe("sameDoc", () => {
  it("ignores what Markdown does not keep: files, empty lines, mention ids", () => {
    expect(
      sameDoc(
        doc(p(text("a "), file("f")), p(), p(mention("m", "Ada"))),
        doc(p(text("a")), p(text("@Ada"))),
      ),
    ).toBe(true);
    expect(sameDoc(doc(p(text("a"))), doc(p(text("a", ["bold"]))))).toBe(false);
  });
});

describe("paste kinds", () => {
  it("tells Markdown from prose and logs", () => {
    expect(looksLikeMarkdown("## Rollout\n- week 1")).toBe(true);
    expect(looksLikeMarkdown("- one\n- two")).toBe(true);
    expect(looksLikeMarkdown("Use **this** one")).toBe(true);
    expect(looksLikeMarkdown("call `run()` first")).toBe(true);
    expect(looksLikeMarkdown("Dear team,\nthe draft is attached.")).toBe(false);
    expect(looksLikeMarkdown(samples.terminal.text)).toBe(false);
    expect(looksLikeMarkdown("- just one dash")).toBe(false);
  });

  it("knows code copied from an editor by its HTML", () => {
    expect(isEditorCode(samples.vscode.html)).toBe(true);
    expect(
      isEditorCode(
        "<pre style=\"background-color:#2b2b2b;font-family:'JetBrains Mono',monospace;\">x</pre>",
      ),
    ).toBe(true);
    expect(isEditorCode(samples.webPage.html)).toBe(false);
    expect(isEditorCode(samples.word.html)).toBe(false);
    expect(isEditorCode(undefined)).toBe(false);
  });
});

it("writes a plain draft from before the rich editor as it was sent", () => {
  const old = draftToDoc([
    { type: "text", text: "see\n" },
    { type: "paste", id: "p", text: "a\nb\nc\nd" },
    { type: "text", text: "\nthanks" },
  ]);
  expect(docToMarkdown(old)).toEqual(serializeDoc(old));
});

describe("classifyClipboard in a rich editor", () => {
  const rich = { files: true, rich: true };
  it("makes code from an editor a code block, and a single line text", async () => {
    const { classifyClipboard } = await import("../src/composer-doc");
    expect(classifyClipboard(samples.vscode, rich)).toEqual({
      kind: "code",
      text: samples.vscode.text,
    });
    expect(classifyClipboard(samples.vscodeLine, rich).kind).toBe("text");
  });

  it("reads Markdown as Markdown, and still folds a long log", async () => {
    const { classifyClipboard } = await import("../src/composer-doc");
    const markdown = "## Rollout\n- week 1: **team only**\n- week 2: 10%";
    expect(classifyClipboard({ text: markdown }, rich)).toEqual({
      kind: "markdown",
      text: markdown,
    });
    expect(classifyClipboard(samples.terminal, rich).kind).toBe("block");
    expect(classifyClipboard({ text: markdown }, { files: true }).kind).toBe(
      "text",
    );
  });
});

describe("what the editor has no block for", () => {
  const literal = (source: string, stands: DocNode[]) =>
    Array.from(source, (char) => {
      const at = (char.codePointAt(0) ?? 0) - TOKEN_BASE;
      return at >= 0 && at < stands.length
        ? `«${expectPresent(stands[at]).text}»`
        : char;
    }).join("");

  it("keeps a table's rows and an image as their own text", () => {
    const { source, stands } = markdownSource({
      text: "Intro\n\n| a | b \\| c |\n| --- | :-: |\n| `x` | y |\n\nAfter ![shot](s.png) here",
    });
    expect(literal(source, stands)).toBe(
      "Intro\n\n«| a | b \\| c |»\n«| --- | :-: |»\n«| `x` | y |»\n\nAfter «![shot](s.png)» here",
    );
  });

  it("writes a table's rows, kept as lines, with a blank line around them", () => {
    const line = (text: string): DocNode => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    });
    const doc: DocNode = {
      type: "doc",
      content: [
        "Intro",
        "| a | b |",
        "| --- | --- |",
        "| c | d |",
        "after",
        "more",
      ].map(line),
    };
    expect(docToMarkdown(doc).text).toBe(
      "Intro\n\n| a | b |\n| --- | --- |\n| c | d |\n\nafter\nmore",
    );
  });

  it("leaves code, a setext heading and a lone pipe as they are", () => {
    const text =
      "```\n| a | b |\n| - | - |\n![x](y)\n```\n\nTitle | x\n---\n\na | b";
    const { source, stands } = markdownSource({ text });
    expect(source).toBe(text);
    expect(stands).toEqual([]);
  });
});

describe("markdownSource / restoreDoc / docToMarkdown fast-path parity", () => {
  it("matches exact ASCII and Unicode mention prefix rules", () => {
    const prefixRe = /[\s,.!?;:，。！？、；：（(]/u;
    const mentions = [{ id: "m1", label: "Ada" }];
    for (let code = 0; code < 128; code += 1) {
      const ch = String.fromCodePoint(code);
      const { source, stands } = markdownSource({
        text: `${ch}@Ada`,
        mentions,
      });
      const expected = prefixRe.test(ch);
      expect(stands.length === 1).toBe(expected);
      expect(source).toBe(expected ? `${ch}\uE000` : `${ch}@Ada`);
    }
    for (const [sample, matched] of [
      ["，@Ada", true],
      ["（@Ada", true],
      ["😀@Ada", false],
      ["\uE0A0@Ada", false],
      ["\uE0A0 @Ada", true],
    ] as const) {
      const { stands } = markdownSource({ text: sample, mentions });
      expect(stands.some((s) => s.type === "mention")).toBe(matched);
    }
  });

  it("handles longest-prefix ties, mentions with @ or PUA, and PUA overflow", () => {
    const { source, stands } = markdownSource({
      text: "hi @Ada Lovelace and @Ada and @a@b and @x\uE005y \uE0A0",
      mentions: [
        { id: "short", label: "Ada" },
        { id: "long", label: "Ada Lovelace" },
        { id: "dup", label: "Ada" },
        { id: "at", label: "a@b" },
        { id: "pua", label: "x\uE005y" },
      ],
    });
    expect(source).toBe("hi \uE000 and \uE001 and \uE002 and \uE003 \uE004");
    expect(stands).toEqual([
      { type: "mention", attrs: { id: "long", label: "Ada Lovelace" } },
      { type: "mention", attrs: { id: "short", label: "Ada" } },
      { type: "mention", attrs: { id: "at", label: "a@b" } },
      { type: "mention", attrs: { id: "pua", label: "x\uE005y" } },
      { type: "text", text: "\uE0A0" },
    ]);

    // Exhaust all 6400 PUA stand-in slots: additional PUA/mentions remain literal.
    const filler = "\uE0A0".repeat(6400);
    const overflow = markdownSource({
      text: `${filler}\uE0B0 @Ada`,
      mentions: [{ id: "m1", label: "Ada" }],
    });
    expect(overflow.stands).toHaveLength(6400);
    expect(overflow.source.endsWith("\uE0B0 @Ada")).toBe(true);
  });

  it("restores inline code, code blocks, and stray out-of-range PUA tokens intact", () => {
    const stands: DocNode[] = [
      { type: "mention", attrs: { id: "m1", label: "Ada" } },
      { type: "pasteBlock", attrs: { id: "p1", text: "raw*paste" } },
    ];
    const parsed = doc(
      p(text("a \uE000 \uF8FF "), text("code \uE000 \uE001 \uF8FF", ["code"])),
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [text("let x = '\uE000 \uE001 \uF8FF';")],
      },
    );
    const restored = restoreDoc(parsed, stands);
    const restoredPara = p(
      text("a "),
      mention("m1", "Ada"),
      text(" \uF8FF "),
      text("code @Ada raw*paste \uF8FF", ["code"]),
    );
    const restoredCode: DocNode = {
      type: "codeBlock",
      attrs: { language: "ts" },
      content: [text("let x = '@Ada raw*paste \uF8FF';")],
    };
    expect(restored).toEqual(doc(restoredPara, restoredCode));

    const pastePara = p(text("icon \uE0A0 "), paste("p1\np2"), text(" end"));
    const serialized = docToMarkdown(doc(pastePara));
    expect(serialized.text).toBe("icon \uE0A0 p1\np2 end");
    expect(serialized.blocks).toEqual([[7, 12]]);
  });

  it("deep-clones stand nodes so mutating restored attrs, marks, and content does not mutate stands", () => {
    interface MarkedStand extends DocNode {
      marks?: { type: string; attrs?: Record<string, unknown> }[];
    }
    const nestedMeta = { tags: ["a", "b"] };
    const standNode: MarkedStand = {
      type: "mention",
      attrs: { id: "m1", label: "Ada", meta: nestedMeta },
      marks: [{ type: "link", attrs: { href: "https://example.com" } }],
      content: [{ type: "text", text: "child", attrs: { k: "v" } }],
    };
    const stands: DocNode[] = [standNode];
    const inputDoc = doc(p(text("\uE000")));
    const restored = restoreDoc(inputDoc, stands);
    const restoredPara = expectPresent(restored.content?.[0]);
    const restoredNode: MarkedStand = expectPresent(restoredPara.content?.[0]);
    expect(restoredNode).not.toBe(standNode);
    expect(restoredNode.attrs).not.toBe(standNode.attrs);
    expect(restoredNode.attrs?.meta).not.toBe(nestedMeta);
    expect(restoredNode.marks).not.toBe(standNode.marks);
    expect(restoredNode.marks?.[0]).not.toBe(standNode.marks?.[0]);
    expect(restoredNode.content).not.toBe(standNode.content);
    expect(restoredNode.content?.[0]).not.toBe(standNode.content?.[0]);

    if (restoredNode.attrs !== undefined) {
      restoredNode.attrs.label = "Changed";
    }
    const clonedMeta = restoredNode.attrs?.meta;
    if (
      typeof clonedMeta === "object" &&
      clonedMeta !== null &&
      "tags" in clonedMeta &&
      Array.isArray(clonedMeta.tags)
    ) {
      clonedMeta.tags.push("mutated");
    }
    const clonedMark = restoredNode.marks?.[0];
    if (clonedMark?.attrs !== undefined) {
      clonedMark.attrs.href = "https://mutated.invalid";
    }
    const clonedChild = restoredNode.content?.[0];
    if (clonedChild !== undefined) {
      clonedChild.text = "mutated-child";
    }

    expect(standNode.attrs?.label).toBe("Ada");
    expect(nestedMeta.tags).toEqual(["a", "b"]);
    expect(standNode.marks?.[0]?.attrs?.href).toBe("https://example.com");
    expect(standNode.content?.[0]?.text).toBe("child");
  });
});
