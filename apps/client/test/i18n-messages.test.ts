import { expect, test } from "nsh/test";
import {
  clientMessages,
  mergeMessages,
  messageGroups,
} from "../src/i18n/messages";

test("a key two message objects define is an error, not the last one winning", () => {
  const one = { saving: ["Saving…", "正在保存…"] };
  const other = { saving: ["saves", "保存"] };
  // The second one's text would be what `uiText` reads, with nothing to say about the first.
  expect(() => mergeMessages([one, other])).toThrow(
    "two message objects define saving",
  );
});

test("every key of the client's words has one definition", () => {
  const keys = new Set<string>();
  const twice: string[] = [];
  for (const group of messageGroups)
    for (const key of Object.keys(group)) {
      if (keys.has(key)) twice.push(key);
      keys.add(key);
    }
  expect(twice).toEqual([]);
  // The table `uiText` reads is exactly those keys: nothing dropped on the way in.
  expect(Object.keys(clientMessages).sort()).toEqual([...keys].sort());
});
