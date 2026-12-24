import { expect, open, test } from "nsh/test";
import { isFlatpakRuntime } from "../src/services/flatpak";

const fixture = "./fixtures/flatpak-client.tsx";

test("detects Flatpak from FLATPAK_ID or /app bundle URL only on Linux", () => {
  expect(isFlatpakRuntime("linux", { FLATPAK_ID: "dev.yuki.client" })).toBe(
    true,
  );
  expect(
    isFlatpakRuntime(
      "linux",
      {},
      "file:///app/lib/dev.yuki.client/nsh/bundle.nshc",
    ),
  ).toBe(true);
  expect(
    isFlatpakRuntime("linux", {}, "file:///opt/Yuki/nsh/bundle.nshc"),
  ).toBe(false);
  expect(
    isFlatpakRuntime(
      "macos",
      { FLATPAK_ID: "dev.yuki.client" },
      "file:///app/lib/dev.yuki.client/nsh/bundle.nshc",
    ),
  ).toBe(false);
});

test("disables Run on this computer and pre-selects connecting to an existing host in Flatpak", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "linux",
    storage: { page: "connection" },
  });
  await app.waitFor("text:Where should the host run?");
  expect(app.accessibility("role:dialog")?.label).toBe(
    "Where should the host run?",
  );
  expect(app.enabled("label:Run on this computer")).toBe(false);
  expect(app.shows("text:/Unavailable inside Flatpak/")).toBe(true);
  expect(app.shows("text:/Start the Yuki host on your host OS/")).toBe(true);
  expect(app.shows("label:Connect")).toBe(true);
});
