import { expect, open, test } from "nsh/test";
import { avatar } from "../src/components/tokens";
import { lastObservedAt } from "../../../test/fixtures/member-context";

const fixture = "./fixtures/member-context.tsx";
const ada = "Context 50% · 64,000 / 128,000 tokens";
const bo = "Context 25% · 32,000 / 128,000 tokens";

for (const width of [1440, 834] as const) {
  test(`a member row reads its context as a percentage, with no ring around the face, at ${width}px`, async () => {
    const app = await open(fixture, { width, height: 900, locale: "en-US" });
    if (width === 834) await app.press("label:Panel");
    expect(app.shows(`label:${ada}`)).toBe(true);
    expect(app.shows(`label:${bo}`)).toBe(true);
    expect(app.texts()).toContain("50%");
    expect(app.texts()).toContain("25%");
    // The face sits in a plain slot the face's own height: no ring's box around it.
    const face = app.layout("id:member-face >> nth=0")!;
    expect(face.height).toBe(avatar.lg);
    // Each of the three members has its face in such a slot, the one without a session too.
    expect(app.count("id:member-face")).toBe(3);
    // A member with no session has nothing to measure; the composer also surfaces the active member's context.
    expect(app.texts()).toContain("no conversation with it yet");
    expect(app.shows("id:participant-ada >> text:50%")).toBe(true);
    expect(app.shows("id:participant-bo >> text:25%")).toBe(true);
    expect(
      app.shows("id:participant-cy >> text:no conversation with it yet"),
    ).toBe(true);
    expect(app.shows("id:composer-metric-context >> text:50%")).toBe(true);
    expect(app.texts().filter((text) => /^\d+%$/.test(text))).toHaveLength(3);
  });
}

test("the phone sheet puts the percentage beside each member's status", async () => {
  const app = await open(fixture, { width: 390, height: 844, locale: "en-US" });
  await app.press("label:Conversation info");
  expect(app.texts()).toContain("Idle · 50%");
  expect(app.texts()).toContain("Idle · 25%");
  expect(app.texts()).toContain("Cyrus");
});

test("root readings change independently of billed tokens and of the other member", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  expect(app.texts().join(" ")).toContain("in — · out — · cache —");
  expect(app.texts().join(" ")).toContain(
    "in 240.0k · out 0 · cache 1.0k (partial)",
  );
  for (const detail of [
    "25% · 32,000 / 128,000 tokens",
    "N/A · No context reading reported",
    "N/A · No reliable last-call reading and window",
    "N/A · No valid context window",
    "N/A · Awaiting a reading after compaction",
    "N/A · Context reading is out of range",
    "0% · 0 / 128,000 tokens",
    "100% · 128,000 / 128,000 tokens",
    "N/A · Awaiting a reading for the new model",
    "≈13% · 16,000 / 128,000 tokens",
    `15% · 19,010 / 128,000 tokens · Last checked ${new Date(lastObservedAt).toLocaleString("en-US")}`,
  ]) {
    await app.press("label:Next reading");
    expect(app.shows(`label:Context ${detail}`)).toBe(true);
    expect(app.shows(`label:${bo}`)).toBe(true);
  }
  await app.press("label:Replace session");
  await app.press("label:Next reading"); // Late update for the old main session.
  expect(app.shows("label:Context N/A · No context reading reported")).toBe(
    true,
  );
  expect(app.shows(`label:${ada}`)).toBe(false);
  expect(app.shows(`label:${bo}`)).toBe(true);
});
