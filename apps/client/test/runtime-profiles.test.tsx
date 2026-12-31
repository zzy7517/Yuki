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
    app.texts().join("\n").includes("default@example.invalid · pro"),
  );
  expect(app.texts().join("\n")).not.toContain("Isolated accounts");
});

test("Settings › Runtimes shows ToS notice for restricted runtimes and supports creating/logging into isolated profiles with Copy sign-in link", async () => {
  const app = await open("./fixtures/runtime-profiles.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.press("label:Antigravity, Available");
  await app.waitUntil(() =>
    app.texts().join("\n").includes("Terms of Service"),
  );
  await app.press("label:Close >> nth=0");

  await app.press("label:Claude Code, Available");
  await app.waitUntil(() => app.shows("label:Add account"));

  // Expand existing Work profile and confirm isolated account & quota display.
  await app.press("label:Work");
  await app.waitUntil(() =>
    app.texts().join("\n").includes("work@example.invalid"),
  );
  expect(app.texts().join("\n")).toContain("75%");

  // Start sign-in on Work profile (1-click, no extra Confirm) and confirm Copy link is rendered.
  await app.press("label:Sign in again >> nth=1");
  await app.waitUntil(() => app.shows("label:Copy link"));
  expect(app.shows("label:Open sign-in page")).toBe(true);

  // Create a brand-new profile and confirm it auto-expands and loads account status.
  await app.press("label:Add account");
  await app.type("label:Account name", "Personal");
  await app.press("label:Create account");
  await app.waitUntil(() =>
    app
      .texts()
      .join("\n")
      .includes("Isolated account quota is not supported by this runtime yet"),
  );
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
  await app.waitUntil(() => {
    const line = app
      .texts()[0]
      ?.split("\n")
      .find((entry) => entry.startsWith("agents.resolveRuntime "));
    if (line === undefined || line === "") {
      return false;
    }
    const args = JSON.parse(line.slice("agents.resolveRuntime ".length));
    return args.profileId === "11111111-1111-4111-8111-111111111111";
  });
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
  await app.press("label:Claude Code · Work · 5h · 75%");
  await app.waitUntil(() =>
    app.texts().join("\n").includes("Claude Code · Work"),
  );
  await app.press("label:Refresh subscription usage");
  await app.waitUntil(() => {
    const line = app
      .texts()[0]
      ?.split("\n")
      .find(
        (entry) =>
          entry.startsWith("subscription.refresh ") &&
          entry.includes('"force":true'),
      );
    if (line === undefined || line === "") {
      return false;
    }
    const args = JSON.parse(line.slice("subscription.refresh ".length));
    return (
      args.machineId === "m-primary" &&
      args.source === "claude" &&
      args.profileId === "11111111-1111-4111-8111-111111111111" &&
      args.force === true
    );
  });
});
