import { parseJson } from "@yuki/json";
import { expectPresent } from "../../../test/expect-present";
import { mount, Storage, View } from "nsh";
import { expect, test } from "nsh/test";
import { docText, textToNodes } from "@yuki/client-contracts/composer-doc";
import { openComposerDraft } from "../src/pages/chat/composer-draft";

const origin = "https://saved-draft.invalid";
const keyOf = (id: string, version = "v2") =>
  `yuki.composer.${version}.${JSON.stringify([origin, id])}`;
const doc = (text: string) => ({ type: "doc", content: textToNodes(text) });
const outgoing = [{ id: "first", text: "Not delivered", attachments: [] }];

function openDraft(id: string) {
  let draft!: ReturnType<typeof openComposerDraft>;
  const dispose = mount(() => {
    draft = openComposerDraft(origin, id);
    return <View />;
  });
  return { draft, dispose };
}

test("a failed draft read cannot replace saved words and pending sends with an empty outbox", async () => {
  const key = keyOf("read");
  const saved = JSON.stringify({
    doc: doc("Already saved"),
    uploads: {},
    outgoing,
  });
  await Storage.setItem(key, saved);
  const read = Storage.getItem.bind(Storage);
  Storage.getItem = async (id) => {
    if (id === key) {
      throw new Error("Cannot read");
    }
    return read(id);
  };
  const { draft, dispose } = openDraft("read");
  try {
    await draft.loaded;
    Storage.getItem = read;
    await draft.edit({ doc: doc("New typing") });
    await draft.flushed();
    expect(await read(key)).toBe(saved);
    expect(draft.ready()).toBe(false);
    expect(draft.safeToRestart()).toBe(false);
    await draft.retryLoad();
    expect(draft.ready()).toBe(true);
    const restored = expectPresent(draft.doc());
    expect(docText(restored)).toBe("Already saved");
    expect(draft.outgoing()).toEqual(outgoing);
    await draft.edit({ outgoing: [] });
  } finally {
    Storage.getItem = read;
    dispose();
    await Storage.removeItem(key);
  }
});

test("malformed draft data is preserved until storage can be read again", async () => {
  const key = keyOf("malformed");
  await Storage.setItem(key, "{");
  const { draft, dispose } = openDraft("malformed");
  try {
    await draft.loaded;
    expect(draft.ready()).toBe(false);
    expect(await Storage.getItem(key)).toBe("{");
    await Storage.setItem(key, JSON.stringify({ outgoing: {} }));
    await draft.retryLoad();
    expect(draft.ready()).toBe(false);
    await Storage.setItem(
      key,
      JSON.stringify({ doc: { type: "doc", content: [null] } }),
    );
    await draft.retryLoad();
    expect(draft.ready()).toBe(false);
    const malformed = JSON.stringify({
      doc: doc("Keep my text"),
      outgoing: [{ ...outgoing[0], mentions: [null] }],
    });
    await Storage.setItem(key, malformed);
    await draft.retryLoad();
    expect(draft.ready()).toBe(false);
    await draft.edit({ doc: doc("Cannot replace unreadable outbox") });
    await draft.flushed();
    expect(await Storage.getItem(key)).toBe(malformed);
    await Storage.setItem(key, JSON.stringify({ doc: doc("Repaired") }));
    await draft.retryLoad();
    const restored = expectPresent(draft.doc());
    expect(docText(restored)).toBe("Repaired");
  } finally {
    dispose();
    await Storage.removeItem(key);
  }
});

test("v1 survives a failed migration and retires only after the draft and outbox are durable", async () => {
  const legacy = keyOf("migrate", "v1");
  const key = keyOf("migrate");
  const old = JSON.stringify({
    text: "Earlier draft",
    attachments: [],
    outgoing,
  });
  await Storage.setItem(legacy, old);
  const write = Storage.setItem.bind(Storage);
  Storage.setItem = async (id, value) => {
    if (id === key) {
      throw new Error("Storage full");
    }
    await write(id, value);
  };
  const { draft, dispose } = openDraft("migrate");
  try {
    await draft.loaded;
    expect(await Storage.getItem(legacy)).toBe(old);
    expect(await Storage.getItem(key)).toBe(null);
    expect(draft.safeToRestart()).toBe(false);
    Storage.setItem = write;
    await draft.retrySave();
    expect(await Storage.getItem(legacy)).toBe(null);
    const saved = parseJson(expectPresent(await Storage.getItem(key)));
    expect(saved).toMatchObject({ doc: doc("Earlier draft"), outgoing });
    expect(draft.safeToRestart()).toBe(true);
    await draft.edit({ outgoing: [] });
  } finally {
    Storage.setItem = write;
    dispose();
    await Storage.removeItem(key);
    await Storage.removeItem(legacy);
  }
});

test("a damaged v1 outbox keeps the original record until its recipients can be migrated", async () => {
  const legacy = keyOf("recipients", "v1");
  const key = keyOf("recipients");
  const file = {
    id: "report",
    name: "draft.txt",
    contentType: "text/plain",
    size: 12,
  };
  const queued = {
    id: "next",
    text: "Review this",
    mode: "queue",
    mentions: ["ada"],
    attachments: [file],
    blocks: [[0, 6]],
    artifactRefs: [{ artifactId: "design", version: 2 }],
  };
  const earlier = {
    text: "draft",
    prefix: [{ type: "paste", id: "intro", text: "Saved " }],
    attachments: [file],
    sticky: ["ada"],
  };
  const broken = JSON.stringify({
    ...earlier,
    outgoing: [{ ...queued, mentions: [null] }],
  });
  await Storage.setItem(legacy, broken);
  const { draft, dispose } = openDraft("recipients");
  try {
    await draft.loaded;
    expect(draft.ready()).toBe(false);
    expect(await Storage.getItem(legacy)).toBe(broken);
    expect(await Storage.getItem(key)).toBe(null);
    await Storage.setItem(
      legacy,
      JSON.stringify({ ...earlier, outgoing: [queued] }),
    );
    await draft.retryLoad();
    expect(draft.ready()).toBe(true);
    const restored = expectPresent(draft.doc());
    expect(docText(restored)).toBe("Saved draft");
    expect(draft.outgoing()).toEqual([queued]);
    const saved = expectPresent(await Storage.getItem(key));
    expect(parseJson(saved)).toMatchObject({
      uploads: { report: file },
      outgoing: [queued],
      sticky: ["ada"],
    });
    expect(await Storage.getItem(legacy)).toBe(null);
    await draft.edit({ outgoing: [] });
  } finally {
    dispose();
    await Storage.removeItem(key);
    await Storage.removeItem(legacy);
  }
});
