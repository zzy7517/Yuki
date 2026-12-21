import { expect, open, test } from "nsh/test";

test("a conversation whose project is on an SSH machine says the same over its transcript, while its agents go on there", async () => {
  const app = await open("./fixtures/conversation-layout.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/machine-link",
  });
  await app.waitFor(
    "text:The connection to relay dropped; getting it back. Its agents go on working there; what they say arrives once it is back.",
  );
  // The host brings the link back itself: there is nothing to press, and the transcript stays.
  expect(app.shows("label:Connect")).toBe(false);
  expect(app.texts()).toContain("Pong.");
});
