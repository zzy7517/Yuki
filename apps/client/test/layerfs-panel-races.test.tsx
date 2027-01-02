import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/layerfs-races.tsx";

function callsOf(app: Awaited<ReturnType<typeof open>>): string {
  return app.texts().find((line) => line.startsWith("Calls:")) ?? "";
}

test("LayerPanel disables LayerFS actions while saveLimit is in flight so Disable cannot race setLimit", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("id:layerfs-slots-local");
  await app.waitFor("text:0 / 16");
  await app.waitFor("label:Disable LayerFS");

  // Select 32 and start saving the mount limit; keep layerfs.setLimit suspended.
  await app.press("label:32");
  await app.press("label:Save limit");
  await app.waitUntil(() =>
    callsOf(app).includes("http://host-a.invalid layerfs.setLimit 32"),
  );

  // While setLimit is in flight, Disable LayerFS must be disabled and cannot fire layerfs.disable.
  expect(app.accessibility("label:Disable LayerFS")?.disabled).toBe(true);
  await app.press("label:Disable LayerFS").catch(() => undefined);
  expect(callsOf(app)).not.toContain("layerfs.disable");
  expect(app.shows("id:layerfs-slots-local")).toBe(true);

  await app.press("id:release-limit");
  await app.waitFor("text:0 / 32");
  expect(app.accessibility("label:Disable LayerFS")?.disabled).not.toBe(true);
  app.dispose();
});

test("LayerPanel resets and re-probes on host switch even when machineId remains local", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:0 / 16");
  await app.waitFor("label:Disable LayerFS");

  // Switch from host-a to host-b while machineId ("local") and online (true) are unchanged.
  await app.press("id:switch-host-b");
  await app.waitUntil(() =>
    callsOf(app).includes("http://host-b.invalid layerfs.guide"),
  );
  await app.waitFor("label:Install and enable");
  expect(app.shows("label:Disable LayerFS")).toBe(false);
  expect(app.shows("text:0 / 16")).toBe(false);
  app.dispose();
});
