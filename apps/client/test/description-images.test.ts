import { expect, test } from "nsh/test";
import { attachmentIdOfSrc } from "../src/services/pictures";
import { attachmentIdsInMarkdown } from "../src/pages/tasks/description-images";

test("attachmentIdsInMarkdown reads Multica-style inline images", () => {
  expect(attachmentIdsInMarkdown("plain text")).toEqual([]);
  expect(
    attachmentIdsInMarkdown(
      "See ![shot.png](/attachments/a1) and ![again](/attachments/a1) plus ![other](/attachments/b%2Fc).",
    ),
  ).toEqual(["a1", "b/c"]);
});

test("attachmentIdOfSrc recognises host attachment paths", () => {
  expect(attachmentIdOfSrc("/attachments/a1")).toBe("a1");
  expect(attachmentIdOfSrc("https://host.example/attachments/a%2Fb")).toBe(
    "a/b",
  );
  expect(attachmentIdOfSrc("https://cdn.example/x.png")).toBeUndefined();
  expect(attachmentIdOfSrc("/other/a1")).toBeUndefined();
});

test("malformed attachment escapes leave the other images readable", () => {
  expect(attachmentIdOfSrc("/attachments/%zz")).toBeUndefined();
  expect(
    attachmentIdsInMarkdown("![bad](/attachments/%zz) ![ok](/attachments/a1)"),
  ).toEqual(["a1"]);
});
