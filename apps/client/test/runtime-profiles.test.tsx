import { expect, open, test } from "nsh/test";

test("Settings › Runtimes hides isolated profiles on legacy hosts without runtimeProfiles capability", async () => {
  const app = await open("./fixtures/runtime-profiles.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/legacy",
  });
  await app.press("label:Claude Code, Available");
  await app.waitUntil(() =>
    app.texts().includes("default@example.invalid · pro"),
  );
  expect(app.shows("testID:runtime-profiles-section-claude")).toBe(false);
});

test("Settings › Runtimes shows ToS notice for restricted runtimes and supports creating/logging into isolated profiles with Copy sign-in link", async () => {
  const app = await open("./fixtures/runtime-profiles.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Antigravity, Available");
  await app.waitUntil(() =>
    app.shows("testID:runtime-profiles-restricted-antigravity"),
  );
  expect(app.texts().join("\n")).toContain("Terms of Service");

  await app.press("label:Claude Code, Available");
  await app.waitUntil(() =>
    app.shows("testID:runtime-profiles-section-claude"),
  );

  // Expand existing Work profile and confirm isolated account & quota display.
  await app.press("label:Work");
  await app.waitUntil(() =>
    app.texts().join("\n").includes("work@example.invalid"),
  );
  expect(app.texts().join("\n")).toContain("75%");

  // Start sign-in on Work profile and confirm Copy sign-in link action is rendered.
  await app.press("label:Sign in again");
  await app.press("label:Confirm");
  await app.waitUntil(() =>
    app.shows(
      "testID:runtime-profile-copy-link-11111111-1111-4111-8111-111111111111",
    ),
  );
  expect(app.texts().join("\n")).toContain("Copy sign-in link");
});

test("AgentEditor offers isolated account profiles and passes profileId to agents.resolveRuntime", async () => {
  const app = await open("./fixtures/runtime-profiles.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/editor",
  });
  await app.waitUntil(() => app.shows("label:Account"));
  await app.press("label:Account");
  await app.press("label:Work");
  await app.press("label:Apply");
  await app.waitUntil(() =>
    app
      .texts()[0]!
      .includes('"profileId":"11111111-1111-4111-8111-111111111111"'),
  );
});

test("SubscriptionBar renders per-profile readings with profile labels and sends profileId on refresh", async () => {
  const app = await open("./fixtures/runtime-profiles.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/bar",
  });
  await app.waitUntil(() => app.texts().join("\n").includes("75%"));
  expect(app.texts().join("\n")).toContain("Work");
  await app.press("label:Claude Code · Work · 5 hours · 75%");
  await app.waitUntil(() =>
    app.texts().join("\n").includes("Claude Code · Work"),
  );
  await app.press("label:Refresh");
  await app.waitUntil(() =>
    app
      .texts()[0]!
      .includes(
        'subscription.refresh {"machineId":"m-primary","source":"claude","profileId":"11111111-1111-4111-8111-111111111111","force":true}',
      ),
  );
});
