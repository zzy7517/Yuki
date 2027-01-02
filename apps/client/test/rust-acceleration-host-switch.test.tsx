import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/rust-acceleration-host-switch.tsx";

function callsOf(app: Awaited<ReturnType<typeof open>>): string {
  return app.texts().find((line) => line.startsWith("Calls:")) ?? "";
}

test("RustAccelerationPanel clears localView and re-probes on host switch even when machineId remains local", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:Active");
  expect(callsOf(app)).toContain(
    "http://host-a.invalid rustAcceleration.status",
  );

  // Switch from host-a to host-b while machineId ("local") and online (true) stay identical.
  await app.press("id:switch-host-b");
  await app.waitUntil(() =>
    callsOf(app).includes("http://host-b.invalid rustAcceleration.status"),
  );
  await app.waitFor("text:Not installed");
  expect(app.shows("text:Active")).toBe(false);
  app.dispose();
});
