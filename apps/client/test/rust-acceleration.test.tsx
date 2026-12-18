import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/rust-acceleration.tsx";

const callsOf = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((text) => text.startsWith("Calls:")) ?? "";

test("host panel shows honest status, cache usage, install, rollback, uninstall, PATH shadow warning, and offline SSH state", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 1100,
    locale: "en-US",
  });

  // Before install: local host is not installed, cache usage shown, project enabled does NOT misreport active!
  await app.waitFor("text:Not installed");
  await app.waitFor(
    "text:120.0 MiB (shared deps 80.0 MiB · 2 projects 40.0 MiB)",
  );
  await app.waitFor(
    "text:Not active: huacnlee/cargo is not installed on this host yet.",
  );
  // Offline SSH host shows honest offline state
  await app.waitFor(
    "text:Connect this SSH host first to detect, install, or manage huacnlee/cargo.",
  );

  // Install -> shows active version, rollback button, PATH shadow warning, and project becomes honestly active
  await app.press("label:Install");
  await app.waitFor("text:Active");
  await app.waitFor("text:Login shell reorders PATH");
  await app.waitFor(
    "text:Active for Worker sessions (huacnlee/cargo v0.103.0-3)",
  );

  // Rollback -> switches to v0.103.0-2
  await app.press("label:Roll back to v0.103.0-2");
  await app.waitUntil(() => callsOf(app).includes("rustAcceleration.rollback"));
  await app.waitFor(
    "text:Active for Worker sessions (huacnlee/cargo v0.103.0-2)",
  );

  // Uninstall asks for confirmation first
  await app.press("label:Uninstall");
  await app.waitFor("text:Uninstall huacnlee/cargo from Local Box?");
  await app.press("label:Uninstall >> nth=1");
  await app.waitUntil(() =>
    callsOf(app).includes("rustAcceleration.uninstall"),
  );
  await app.waitFor(
    "text:Not active: huacnlee/cargo is not installed on this host yet.",
  );
});
