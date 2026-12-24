import { expect, test } from "nsh/test";
import { isFlatpakRuntime } from "../src/services/flatpak";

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
