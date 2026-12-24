import type { ShownText } from "../src/components/editor/view-source";
import { DOC_NODES } from "@yuki/client-contracts/composer-doc";
import { TextView } from "nsh/base";
import { expect, test } from "nsh/test";
import { selectedText } from "../src/components/editor/selected-text";
import { readSelectionFrom } from "../src/components/editor/text-system";
import {
  standIn,
  swapInline,
  viewDocument,
  viewSource,
} from "../src/components/editor/view-source";

// What Quote takes from a reply: the selection a platform reports (the strings below are what the
// web and Linux desktop builds reported for these selections), read back in the reply as written.

const reply: ShownText = {
  text: [
    "There are three places where we can cut that down, and @Ada already looked at the `sessionUser` helper:",
    "",
    "- Track conversion on the trial button and on the contact form separately.",
    "- Keep the old page reachable at /pricing/classic for anyone who bookmarked it.",
    "",
    "```ts",
    "const hit = cache.get(id);",
    "  if (hit) return hit.user;",
    "```",
  ].join("\n"),
  mentions: [{ id: "ada", label: "Ada" }],
};

function quoted(selected: string, text: ShownText = reply) {
  const { markdown, stands } = viewSource(text);
  const document = viewDocument(
    TextView.parse(markdown, { html: false, preserveLineBreaks: true }, [
      standIn(DOC_NODES.mention),
    ]),
    stands,
  );
  return selectedText(selected, document);
}

test("a mention the selection left out is quoted by its name", () => {
  expect(
    quoted(
      "There are three places where we can cut that down, and  already looked at the sessionUser helper",
    ),
  ).toBe(
    "There are three places where we can cut that down, and @Ada already looked at the sessionUser helper",
  );
});

test("a selection that starts after a mention does not take it in", () => {
  expect(quoted("already looked at")).toBe("already looked at");
  expect(quoted("@Ada already")).toBe("@Ada already");
});

test("list markers go, and lines are the reply's own, not where the screen wrapped them", () => {
  expect(
    quoted(
      "Track conversion on the trial button and on the contact form separately.\t•\nKeep the old page reachable at /pricing/classic for anyone who bookmarked\nit.",
    ),
  ).toBe(
    "Track conversion on the trial button and on the contact form separately.\nKeep the old page reachable at /pricing/classic for anyone who bookmarked it.",
  );
});

test("code keeps its lines and indent", () => {
  expect(quoted("const hit = cache.get(id);  if (hit) return hit.user;")).toBe(
    "const hit = cache.get(id);\n  if (hit) return hit.user;",
  );
});

test("a selection that is not in the text is not read into it", () => {
  expect(quoted("Nothing like this")).toBeUndefined();
});

test("web space-separated bullet and ordered list markers are stripped", () => {
  expect(
    quoted(
      "• Track conversion on the trial button and on the contact form separately.\n• Keep the old page reachable at /pricing/classic for anyone who bookmarked it.",
    ),
  ).toBe(
    "Track conversion on the trial button and on the contact form separately.\nKeep the old page reachable at /pricing/classic for anyone who bookmarked it.",
  );
  const ordered: ShownText = {
    text: "1. First step\n2. Second step",
  };
  expect(quoted("1. First step\n2. Second step", ordered)).toBe(
    "First step\nSecond step",
  );
});

test("repeated phrase with copyText mention matches the mention occurrence", () => {
  const repeated: ShownText = {
    text: "See error here.\n\nSee @Ada error here.",
    mentions: [{ id: "ada", label: "Ada" }],
  };
  expect(quoted("See @Ada error here.", repeated)).toBe("See @Ada error here.");
  expect(quoted("@Ada error", repeated)).toBe("@Ada error");
});

test("readSelectionFrom uses the rendered document so stripped images do not leak alt text and unfolded pastes match", () => {
  const rawImage = TextView.parse(
    "Look at ![hidden-alt](https://example.com/a.png) right now.",
    { html: false },
  );
  const withoutImages = swapInline(rawImage, (node) =>
    node.type === "image" ? [] : undefined,
  );
  expect(
    readSelectionFrom(
      "Look at right now.",
      false,
      withoutImages,
      () => rawImage,
    ),
  ).toBe("Look at  right now.");

  const pasteBody = "alpha line\nbeta line\ngamma line";
  const pasteShown: ShownText = {
    text: `Before ${pasteBody}`,
    blocks: [[7, 7 + pasteBody.length]],
  };
  const { markdown, stands } = viewSource(pasteShown);
  const preUnfold = viewDocument(
    TextView.parse(markdown, { html: false, preserveLineBreaks: true }, [
      standIn(DOC_NODES.paste),
    ]),
    stands,
  );
  const unfolded = swapInline(preUnfold, (node) =>
    node.type === "custom" && node.name === DOC_NODES.paste
      ? [
          { type: "text", text: "alpha line" },
          { type: "break" },
          { type: "text", text: "beta line" },
          { type: "break" },
          { type: "text", text: "gamma line" },
        ]
      : undefined,
  );
  // Wrapped on screen ("alpha\nline beta line") restores the paste's real line break.
  expect(
    readSelectionFrom(
      "alpha\nline beta line",
      false,
      unfolded,
      () => preUnfold,
    ),
  ).toBe("alpha line\nbeta line");
});
