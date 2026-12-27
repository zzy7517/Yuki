import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const commit = "b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4ef";
const receipt = JSON.stringify({
  origin: "http://fixture.invalid",
  version: "1.2.0",
  commit,
});
const sent = `manifest | download | check | start ${commit} false | check`;

async function launch(mac: string, pending = false) {
  let state = "idle";
  const app = await open("./fixtures/update-settings.tsx", {
    platform: "macos",
    locale: "en-US",
    width: 1280,
    height: 900,
    clock: {},
    storage: {
      page: "connected",
      mac,
      ...(pending ? { "yuki.mac.install": receipt } : {}),
    },
    network: {
      "*/upgrade/verification": () => ({
        body: { id: mac === "proof-stale" ? "previous" : "u1", commit },
        delay: 500,
      }),
      "*/upgrade/status": () =>
        state === "idle"
          ? { status: 204 }
          : {
              body: {
                id: "u1",
                state,
                phase: "verifying",
                from: "a1b2c3d",
                to: commit,
                startedAt: 1,
                log: [],
              },
            },
    },
  });
  if (!pending) {
    await app.waitFor("label:Update app and host");
    await app.press("label:Update app and host");
    if (
      mac.startsWith("proof-") ||
      ["both", "broken", "wrong", "late-draft", "rolled-back", "stop"].includes(
        mac,
      )
    ) {
      state = "running";
    }
    await app.press("label:Update both");
  }
  return {
    app,
    end: () => {
      state = mac === "rolled-back" || mac === "broken" ? mac : "done";
    },
  };
}

test("download before starting the pinned host, restart once after reconnect and verification", async () => {
  const { app, end } = await launch("both");
  await app.waitFor("text:Updating the host");
  await app.press("label:Drop");
  end();
  await expectPresent(app.clock).runFor(1200);
  expect(app.texts().join(" ")).not.toContain("| restart");
  await expectPresent(app.clock).runFor(3500);
  await app.waitFor("text:Reopening Yuki 1.2.0…");
  await expectPresent(app.clock).runFor(24_000);
  expect(app.texts()).toContain(`${sent} | restart`);
});

for (const mac of ["proof-match", "proof-stale", "proof-draft"]) {
  test(`an update that changes the wire protocol requires a fresh proof and a clean editor (${mac})`, async () => {
    const { app, end } = await launch(mac);
    await app.waitFor("text:Updating the host");
    await app.press("label:Drop");
    end();
    await expectPresent(app.clock).runFor(12_000);
    const before = `manifest | download | check | start ${commit} false`;
    if (mac === "proof-match") {
      expect(app.texts()).toContain(`${before} | restart`);
    } else {
      expect(app.texts()).toContain(before);
      expect(app.storage()["yuki.mac.install"]).toBe(undefined);
      expect(app.texts().join(" ")).toContain(
        mac === "proof-draft"
          ? "Save workspace files"
          : "Host version unconfirmed",
      );
    }
  });
}

for (const mac of ["wrong", "late-draft", "rolled-back", "stop"]) {
  test(`do not restart after ${mac}`, async () => {
    const { app, end } = await launch(mac);
    await app.waitFor("text:Updating the host");
    if (mac === "stop") {
      await app.press("label:Drop");
    }
    end();
    await expectPresent(app.clock).runFor(1200);
    if (mac === "stop") {
      await app.press("label:Keep this app open");
      await app.press("label:Greet");
    } else if (mac === "rolled-back") {
      await app.waitFor("text:/Yuki went back to a1b2c3d/");
    } else {
      await app.waitFor("text:/Host version unconfirmed/");
    }
    await expectPresent(app.clock).runFor(24_000);
    expect(app.texts()).toContain(sent);
  });
}

for (const [mac, text, actions] of [
  ["dirty", "Save workspace files", ""],
  ["modified", "Host version unconfirmed", "manifest | download | check"],
  ["current", "both running", "manifest | check"],
  ["readonly", "writable copy", "manifest"],
  ["bad-tag", "Check the release", "manifest"],
  ["signature", "Invalid signature", "manifest"],
  ["corrupt", "Wrong hash", "manifest | download"],
  ["app-only", "Reopening Yuki", "manifest | download | check | restart"],
  ["install", "Install refused", "manifest | download | check | restart"],
] as const) {
  test(`no host restart for ${mac}`, async () => {
    const { app } = await launch(mac);
    await app.waitFor(`text:/${text}/`);
    expect(app.texts()).toContain(actions);
  });
}

for (const mac of ["reopened", "old"]) {
  test(`after reopening verify both versions without installing again (${mac})`, async () => {
    const { app } = await launch(mac, true);
    await app.waitFor(
      mac === "reopened"
        ? "text:/both running b2c3d4e/"
        : "text:/Could not confirm both/",
    );
    expect(app.texts()).toContain(mac === "reopened" ? "check" : "");
  });
}

test("a dismissed manifest check cannot overlap another download", async () => {
  const { app } = await launch("slow");
  await app.waitFor("label:Keep this app open");
  await app.press("label:Keep this app open");
  await expectPresent(app.clock).runFor(100);
  expect(app.shows("label:Update both")).toBe(false);
  await expectPresent(app.clock).runFor(5000);
  expect(app.texts()).toContain("manifest");
  await app.press("label:Update app and host");
  await app.press("label:Update both");
  await app.waitFor("label:Keep this app open");
  expect(app.texts()).toContain("manifest | manifest");
});

test("show recovery instructions if the host never reconnects after a failed rollback", async () => {
  const { app, end } = await launch("broken");
  await app.waitFor("text:Updating the host");
  await app.press("label:Drop");
  end();
  await expectPresent(app.clock).runFor(1200);
  expect(app.shows("text:The host needs a hand")).toBe(true);
  expect(app.shows("text:/Check the host terminal/")).toBe(true);
  expect(app.texts()).toContain(
    `manifest | download | check | start ${commit} false`,
  );
});

test("a download finishing after cancellation cannot touch the host", async () => {
  const { app } = await launch("slow-download");
  await app.waitFor("text:/Downloading and verifying/");
  await app.press("label:Keep this app open");
  await expectPresent(app.clock).runFor(5000);
  expect(app.texts()).toContain("manifest | download");
});

test("cancelling a joint update lets the user choose just the host", async () => {
  const app = await open("./fixtures/update-settings.tsx", {
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { page: "connected", mac: "both" },
    network: { "*/upgrade/status": { status: 204 } },
  });
  await app.waitFor("label:Update app and host");
  await app.press("label:Update app and host");
  await app.press("label:Cancel");
  await app.press("label:Update and restart host");
  await app.waitFor("label:Wait for them, then restart");
  expect(app.shows("label:Update both")).toBe(false);
  await app.press("label:Wait for them, then restart");
  await app.waitUntil(() => app.texts().includes("start undefined false"));
});
