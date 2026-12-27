import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/optimistic-updates.tsx";

async function openMode(mode: string) {
  return open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    platform: "web",
    storage: { mode },
    clock: {},
  });
}

function expectNoInlineStatus(app: Awaited<ReturnType<typeof open>>) {
  expect(app.shows("id:optimistic-status")).toBe(false);
  expect(app.texts()).not.toContain("Saving…");
  expect(app.texts()).not.toContain("Saved");
}

test("archive restore hides row optimistically with zero layout shift, brings it back on failure, and retries via toast", async () => {
  const app = await openMode("archive");
  await app.waitFor("text:Archived cleanup");

  const oldChat0 = expectPresent(app.layout("text:Old chat"));
  const checkArchiveStable = () => {
    expectNoInlineStatus(app);
    expect(expectPresent(app.layout("text:Old chat")).y).toBe(oldChat0.y);
  };

  await app.press("label:Mode: succeed"); // fail mode
  await app.press("label:Restore");
  // Immediately hidden optimistically without shifting the section above/around.
  expect(app.texts()).not.toContain("Archived cleanup");
  checkArchiveStable();
  await expectPresent(app.clock).runFor(350);
  checkArchiveStable();

  // Failure restores it and offers Retry via toast.
  await app.press("label:Reject");
  expect(app.texts()).toContain("Archived cleanup");
  expect(app.shows("id:toast")).toBe(true);
  expect(app.texts()).toContain("Couldn't save");
  expect(app.texts()).toContain("Host rejected");
  expect(app.shows("id:toast >> label:Retry")).toBe(true);
  checkArchiveStable();

  await app.press("label:Mode: fail");
  await app.press("id:toast >> label:Retry");
  expect(app.texts()).not.toContain("Archived cleanup");
  checkArchiveStable();
  await expectPresent(app.clock).runFor(350);
  checkArchiveStable();
  await app.press("label:Resolve");
  expect(app.texts()).not.toContain("Archived cleanup");
  checkArchiveStable();
});
