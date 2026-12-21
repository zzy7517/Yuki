import type { DocNode } from "@yuki/client-contracts/composer-doc";
import { expect, test } from "nsh/test";
import { addressedIn } from "../src/pages/chat/addressing";

// Who a draft addresses on the Leader version's host, read from its document (`docs/project-leader.md`):
// the mention blocks and the `@names` typed where the person speaks. Not what is code, quoted or
// pasted: an `@Ada` there is text about Ada, not to her. An `@name` that names nobody is said
// rather than dropped, so that it cannot fall back to the Leader unseen.

const members = [
  { id: "ada", name: "Ada" },
  { id: "bo", name: "Bo" },
  { id: "sam-3f9a1c2e", name: "Sam" },
  { id: "sam-c0ffee12", name: "Sam" },
];
const text = (value: string, marks?: { type: string }[]): DocNode => ({
  type: "text",
  text: value,
  ...(marks ? { marks } : {}),
});
const paragraph = (...content: DocNode[]): DocNode => ({
  type: "paragraph",
  content,
});
const mention = (id: string, label: string): DocNode => ({
  type: "mention",
  attrs: { id, label },
});
const doc = (...content: DocNode[]): DocNode => ({ type: "doc", content });

test("a mention block names its agent; `@name` typed by hand names the agent it reads as", () => {
  expect(
    addressedIn(doc(paragraph(mention("bo", "Bo"), text(" check"))), members),
  ).toEqual({
    ids: ["bo"],
    nameless: [],
  });
  expect(addressedIn(doc(paragraph(text("@Bo check this"))), members)).toEqual({
    ids: ["bo"],
    nameless: [],
  });
  // In the order written, each once.
  expect(
    addressedIn(
      doc(
        paragraph(text("hey @Bo, and ")),
        paragraph(text("@Ada too. @Bo again")),
      ),
      members,
    ),
  ).toEqual({ ids: ["bo", "ada"], nameless: [] });
  // After a space or a punctuation mark, as a mention is written; never in the middle of a word.
  expect(
    addressedIn(doc(paragraph(text("write to @Ada: yes"))), members).ids,
  ).toEqual(["ada"]);
  expect(
    addressedIn(doc(paragraph(text("an email like me@ada.org"))), members).ids,
  ).toEqual([]);
});

test("two agents of one name are told apart by the start of their id, as the picker writes them", () => {
  // `@Sam` by hand names neither: nothing is left to guess.
  expect(addressedIn(doc(paragraph(text("@Sam hi"))), members)).toEqual({
    ids: [],
    nameless: [{ label: "Sam" }],
  });
  expect(
    addressedIn(doc(paragraph(text("@Sam·sam-c0 hi"))), members).ids,
  ).toEqual(["sam-c0ffee12"]);
  expect(
    addressedIn(doc(paragraph(mention("sam-3f9a1c2e", "Sam·sam-3f"))), members)
      .ids,
  ).toEqual(["sam-3f9a1c2e"]);
});

test("an `@name` in a code block, in inline code, in a quote or in a folded paste names nobody", () => {
  const code: DocNode = {
    type: "codeBlock",
    attrs: { language: "js" },
    content: [text("// @Ada please review\nconst x = 1;")],
  };
  expect(
    addressedIn(
      doc(paragraph(text("look")), code, paragraph(text("ok"))),
      members,
    ),
  ).toEqual({
    ids: [],
    nameless: [],
  });
  // Inline code: the words carry the code mark.
  expect(
    addressedIn(
      doc(
        paragraph(
          text("see "),
          text("@Ada here", [{ type: "code" }]),
          text(" ok"),
        ),
      ),
      members,
    ),
  ).toEqual({ ids: [], nameless: [] });
  // A quote block: typed words and a mention block put in it.
  const quote: DocNode = {
    type: "blockquote",
    content: [paragraph(text("@Bo said "), mention("ada", "Ada"))],
  };
  expect(addressedIn(doc(paragraph(text("and")), quote), members)).toEqual({
    ids: [],
    nameless: [],
  });
  // A quote as plain lines (`> …`).
  expect(
    addressedIn(
      doc(
        paragraph(text("> @Ada what do you think")),
        paragraph(text("well?")),
      ),
      members,
    ),
  ).toEqual({
    ids: [],
    nameless: [],
  });
  // A folded paste.
  const paste: DocNode = {
    type: "pasteBlock",
    attrs: { id: "p1", text: "@Ada @Bo\n" },
  };
  expect(
    addressedIn(doc(paragraph(mention("bo", "Bo"), paste)), members).ids,
  ).toEqual(["bo"]);
  // What the person writes around them still names.
  expect(
    addressedIn(doc(code, paragraph(text("@Bo, your view?"))), members).ids,
  ).toEqual(["bo"]);
});

test("an `@name` that names nobody is said; `@@`, `@-` and a bare `@` are not names", () => {
  expect(addressedIn(doc(paragraph(text("@Nobody hello"))), members)).toEqual({
    ids: [],
    nameless: [{ label: "Nobody" }],
  });
  // A name the picker cannot match any more either: a possessive is not a mention.
  expect(addressedIn(doc(paragraph(text("@Ada's PR"))), members)).toEqual({
    ids: [],
    nameless: [{ label: "Ada's" }],
  });
  // Named beside a good one: both are reported, each in its place.
  expect(addressedIn(doc(paragraph(text("@Bo and @Zed"))), members)).toEqual({
    ids: ["bo"],
    nameless: [{ label: "Zed" }],
  });
  expect(
    addressedIn(
      doc(paragraph(text("at 5 @home, @@ and @-flags and @"))),
      members,
    ),
  ).toEqual({
    ids: [],
    nameless: [{ label: "home" }],
  });
});

test("a mention block whose agent cannot work in the project any more is said, with its id", () => {
  expect(
    addressedIn(doc(paragraph(mention("zed", "Zed"), text(" hi"))), members),
  ).toEqual({
    ids: [],
    nameless: [{ label: "Zed", id: "zed" }],
  });
  // Nobody to name at all (the agents list has not arrived): the block waits, it does not go to the Leader.
  expect(addressedIn(doc(paragraph(mention("bo", "Bo"))), []).nameless).toEqual(
    [{ label: "Bo", id: "bo" }],
  );
});

test("a full name wins over a shorter prefix and structured mentions in quoted lines do not address anyone", () => {
  expect(
    addressedIn(doc(paragraph(text("@Ada Lovelace check"))), [
      ...members,
      { id: "full", name: "Ada Lovelace" },
    ]).ids,
  ).toEqual(["full"]);
  expect(
    addressedIn(
      doc(
        paragraph(text("> "), mention("ada", "Ada")),
        paragraph(text("@Bo check")),
      ),
      members,
    ),
  ).toEqual({ ids: ["bo"], nameless: [] });
});
