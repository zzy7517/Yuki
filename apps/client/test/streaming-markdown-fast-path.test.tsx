import { inlineCodeLink } from "./inline-code-link";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import {
  readsDirectly,
  viewSource,
} from "../src/components/editor/view-source";
import { replyFiles } from "../src/pages/chat/workspace-links";

test("multi-line Markdown with filenames, code blocks and lists stays on the direct fast path while streaming", () => {
  const markdown = [
    "Check foo.ts right away",
    "and inspect src/app.ts:42 on the next line.",
    "",
    "- item one",
    "- item two",
    "",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");

  const source = viewSource({ text: markdown });
  expect(source.markdown).toBe(markdown);
  expect(source.stands).toEqual([]);
  expect(readsDirectly(source.markdown, source.stands)).toBe(true);

  const plugin = replyFiles(() => () => {});
  let isStreaming = true;
  const shown = expectPresent(plugin.view?.shown);
  const part = shown({
    theme: {} as never,
    parts: {},
    variant: "body",
    get streaming() {
      return isStreaming;
    },
  });
  expect(part.touches?.(source)).toBe(false);

  isStreaming = false;
  expect(part.touches?.(source)).toBe(true);
});

test("streaming replies avoid TextView.parse until settled, and mounting many Message rows keeps looks cache constant", async () => {
  const app = await open("./fixtures/streaming-markdown-fast-path.tsx", {
    platform: "macos",
    width: 1200,
    height: 1600,
    locale: "en-US",
  });
  await app.waitFor("label:Streamed reply");
  // Single line break inside a paragraph is preserved natively by TextView preserveLineBreaks.
  expect(app.texts()).toContain(
    "First line mentions foo.ts\nSecond line in same paragraph",
  );

  // Record parse calls & cache size right after initial render (settled Messages below may parse
  // once for their workspace links; the streaming TextView itself must NOT call TextView.parse).
  const readCount = (prefix: string) => {
    const entry = app.texts().find((text) => text.startsWith(prefix));
    return Number(entry?.slice(prefix.length) ?? -1);
  };
  await app.press("label:Read cache");
  await app.waitUntil(() => readCount("cache:") > 0);
  const initialParses = readCount("parse:");
  const initialCacheSize = readCount("cache:");

  // While streamingMessage is active, open-in-center button is suppressed (no regex scan).
  expect(
    app.shows("id:streaming-message >> label:Open src/live.ts in center tab"),
  ).toBe(false);

  // Appending a multi-line chunk with `src/app.ts:42`, `Dockerfile`, list & code block while
  // streaming must stay on direct() and trigger ZERO TextView.parse calls.
  await app.press("label:Next chunk");
  await app.waitFor("text:export const ok = true;");
  await app.wait(50);
  expect(readCount("parse:")).toBe(initialParses);

  // Settling the stream flips streaming -> false, running replyFiles linking so files are clickable.
  await app.press("label:Finish stream");
  await app.waitUntil(() => readCount("parse:") > initialParses);
  await app.press(`label:Streamed reply >> ${inlineCodeLink("src/app.ts:42")}`);
  await app.waitFor("text:files:stream:src/app.ts:42");

  // Settling the streaming Message activates open-in-center computed file refs.
  await app.press("label:Finish message");
  await app.hover("id:streaming-message");
  await app.waitFor(
    "id:streaming-message >> label:Open src/live.ts in center tab",
  );
  await app.press(
    "id:streaming-message >> label:Open src/live.ts in center tab",
  );
  await app.waitFor("text:center:src/live.ts");

  // Remounting 20 fresh Message rows across 5 cycles must keep looks cache size strictly constant.
  for (let cycle = 0; cycle < 5; cycle++) {
    await app.press("label:Cycle messages");
  }
  await app.waitFor(inlineCodeLink("src/b5-m0.ts"));
  await app.press("label:Read cache");
  expect(readCount("cache:")).toBe(initialCacheSize);

  // Shared stable plugins still route mention & file callbacks to each row's own handlers.
  await app.press(`id:message-batch >> ${inlineCodeLink("src/b5-m0.ts")}`);
  await app.waitFor("text:files:stream:src/app.ts:42,b5-m0:src/b5-m0.ts");
  await app.press("id:message-batch >> label:Open Ada >> nth=0");
  await app.waitFor("text:members:b5-m0:ada");
});
