import {
  type DocNode,
  docText,
  textToNodes,
} from "@yuki/client-contracts/composer-doc";
import { Storage } from "nsh";
import { expect, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";
import { openDocDraft } from "../src/components/editor/doc-draft";

const doc = (text: string): DocNode => ({
  type: "doc",
  content: textToNodes(text),
});

test("an insert draft stays protected across a failed read and restores the saved words on retry", async () => {
  const key = "test.insert.read";
  const saved = JSON.stringify(doc("Already saved"));
  await Storage.setItem(key, saved);
  const read = Storage.getItem.bind(Storage);
  Storage.getItem = async (id) => {
    if (id === key) {
      throw new Error("Cannot read");
    }
    const raw = await read(id);
    return raw;
  };
  try {
    const draft = openDocDraft(key);
    await draft.loaded;
    Storage.getItem = read;
    draft.save(doc("New typing"));
    await draft.flushed;
    expect(await read(key)).toBe(saved);
    expect(draft.ready()).toBe(false);
    expect(draft.readFailed()).toBe(true);
    await draft.retryLoad();
    expect(draft.ready()).toBe(true);
    const restored = expectPresent(draft.doc());
    expect(docText(restored)).toBe("Already saved");
  } finally {
    Storage.getItem = read;
    await Storage.removeItem(key);
  }
});

test("corrupt insert drafts block saves until the stored document can be recovered", async () => {
  const key = "test.insert.malformed";
  try {
    await Storage.setItem(key, "{");
    const draft = openDocDraft(key);
    await draft.loaded;
    for (const raw of [
      "{",
      "",
      "null",
      '{"type":"paragraph"}',
      '{"type":"doc","content":[null]}',
      '{"type":"doc","content":[{"type":"text","text":42}]}',
    ]) {
      await Storage.setItem(key, raw);
      await draft.retryLoad();
      expect(draft.ready()).toBe(false);
      draft.save(doc(""));
      await draft.flushed;
      expect(await Storage.getItem(key)).toBe(raw);
    }
    await Storage.setItem(key, JSON.stringify(doc("Recovered")));
    await draft.retryLoad();
    const restored = expectPresent(draft.doc());
    expect(docText(restored)).toBe("Recovered");
    draft.save(doc("Next"));
    draft.save(doc("Last"));
    await draft.flushed;
    expect(await Storage.getItem(key)).toBe(JSON.stringify(doc("Last")));
  } finally {
    await Storage.removeItem(key);
  }
});

test("an insert draft retries the latest failed save without reloading the editor", async () => {
  const key = "test.insert.retry-save";
  const write = Storage.setItem.bind(Storage);
  await Storage.removeItem(key);
  const draft = openDocDraft(key);
  await draft.loaded;
  expect(draft.ready()).toBe(true);
  expect(draft.doc()).toBeNull();
  Storage.setItem = async (id, body) => {
    if (id === key) {
      throw new Error("Cannot save");
    }
    await write(id, body);
  };
  try {
    draft.save(doc("Unsaved"));
    draft.save(doc("Latest"));
    await draft.flushed;
    expect(draft.failedWrite()).toBe(true);
    expect(draft.ready()).toBe(true);
    Storage.setItem = write;
    draft.retrySave();
    await draft.flushed;
    expect(draft.failedWrite()).toBe(false);
    expect(await Storage.getItem(key)).toBe(JSON.stringify(doc("Latest")));
    draft.save(doc(""));
    await draft.flushed;
    expect(await Storage.getItem(key)).toBeNull();
  } finally {
    Storage.setItem = write;
    await Storage.removeItem(key);
  }
});
