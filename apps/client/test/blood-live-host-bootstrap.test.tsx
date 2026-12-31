import { expect, open, test } from "nsh/test";

// The host-side harness supplies the ephemeral port and isolated project directory.
export function registerBootstrap(
  origin: string,
  path: string,
  controller: string,
) {
  test("Blood connects directly to Workspace on an empty database", async () => {
    const app = await open("../../test/fixtures/blood-live-host.tsx", {
      width: 1440,
      height: 900,
      locale: "en-US",
      network: "live",
      urlScheme: `yuki://fixture/?origin=${encodeURIComponent(origin)}&path=${encodeURIComponent(path)}&controller=${encodeURIComponent(controller)}`,
    });
    await app.waitFor("text:Configure Leader");
    expect(app.shows("id:runtime-picker")).toBe(true);
    expect(app.shows("text:Welcome to Yuki")).toBe(false);
    await app.press("label:Exercise host");
    await app.waitFor("text:Checked in");
    await app.waitFor("id:desktop-sidebar >> label:Mounted project");
    await app.waitFor("text:echo:mounted");
    for (const next of [2, 3]) {
      await app.press("label:Restart");
      await app.waitFor(`text:Connected ${next}`);
      await app.waitFor("id:desktop-sidebar >> label:Mounted project");
      await app.waitFor("text:echo:mounted");
    }
  });
}
