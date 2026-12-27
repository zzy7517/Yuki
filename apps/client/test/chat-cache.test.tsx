import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/chat-cache.tsx";
const start = (scenario: string, storage: Record<string, string> = {}) =>
  open(fixture, { storage, urlScheme: `yuki://cache/${scenario}` });

test("recent messages, reading position and summaries survive restart only for the same machine", async () => {
  const first = await start("write");
  await first.waitFor("text:Saved");
  const saved = first.storage();
  const next = await start("read", saved);
  await next.waitFor("text:Release / Text room / 55");
  const other = await start("different", saved);
  await other.waitFor("text:No preview");
  const key = expectPresent(
    Object.keys(saved).find((name) => name.startsWith("yuki.chat-preview.")),
  );
  expect(expectPresent(saved[key]).includes("pending")).toBe(false);
  const broken = await start("read", { [key]: "{" });
  await broken.waitFor("text:No preview");
});

test("paired clients keep previews separate and do not store the bearer in the key", async () => {
  const first = await start("paired-write");
  await first.waitFor("text:Saved");
  const saved = first.storage();
  expect(JSON.stringify(saved).includes("device-one")).toBe(false);
  const next = await start("paired-read", saved);
  await next.waitFor("text:Release / Text room / 55");
  const other = await start("other", saved);
  await other.waitFor("text:No preview");
});

test("a page over budget keeps only its reading position", async () => {
  const first = await start("oversized");
  await first.waitFor("text:Saved");
  const saved = first.storage();
  expect(JSON.stringify(saved).length < 1_000_000).toBe(true);
  const next = await start("read", saved);
  await next.waitFor("text:Release /  / 55");
});
