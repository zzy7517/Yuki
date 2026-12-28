import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/ssh-hosts.tsx";

type App = Awaited<ReturnType<typeof open>>;
const calls = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const args = (app: App, name: string) => {
  const line = calls(app).findLast((text) => text.startsWith(`${name} `)) ?? "";
  return JSON.parse(line.slice(name.length + 1));
};
const count = (app: App, name: string) =>
  calls(app).filter((line) => line.startsWith(`${name} `)).length;

async function openSettings(
  options: {
    width?: number;
    height?: number;
    locale?: "en-US" | "zh-CN";
    urlScheme?: string;
    ready?: string;
  } = {},
) {
  const app = await open(fixture, {
    width: options.width ?? 1440,
    height: options.height ?? 900,
    locale: options.locale ?? "en-US",
    urlScheme: options.urlScheme ?? "yuki://fixture/settings",
  });
  await app.waitFor(options.ready ?? "text:lab");
  return app;
}

async function openLogs(
  options: {
    width?: number;
    height?: number;
    locale?: "en-US" | "zh-CN";
    urlScheme?: string;
    ready?: string;
  } = {},
) {
  const width = options.width ?? 1440;
  const zh = options.locale === "zh-CN";
  const app = await openSettings(options);
  if (width < 600) {
    await app.press(zh ? "label:返回" : "label:Back");
    await app.waitFor(zh ? "label:SSH 日志" : "label:SSH logs");
  }
  await app.press(zh ? "label:SSH 日志" : "label:SSH logs");
  await app.waitFor(
    zh
      ? "text:主机为每台 SSH 主机保留的连接和远端程序日志"
      : "text:Connection and remote program logs kept by the host for each SSH host",
  );
  if (app.shows(zh ? "label:选择 SSH 主机" : "label:Choose SSH host")) {
    expect(app.accessibility("role:tab[lab]")?.selected).toBe(true);
    expect(app.shows("label:All hosts")).toBe(false);
  }
  return app;
}

test("tablet log tabs show connection status and auto-select the first host with full touch targets", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 834,
    height: 1194,
    locale: "en-US",
    urlScheme: "yuki://fixture/initial-logs",
  });
  await app.waitFor("role:tab[lab]");
  expect(
    expectPresent(app.layout("role:tab[lab]")).height,
  ).toBeGreaterThanOrEqual(44);
  expect(app.accessibility("role:tab[lab]")?.selected).toBe(true);
  expect(app.shows("role:tab[box] >> text:Disconnected")).toBe(true);
  expect(count(app, "sshHosts.details")).toBe(1);
  expect(count(app, "sshHosts.connect")).toBe(0);
  app.dispose();
});

test("Logs section follows host capability gating", async () => {
  const supported = await openSettings();
  expect(supported.shows("label:SSH logs")).toBe(true);
  supported.dispose();

  const phase2 = await openSettings({
    urlScheme: "yuki://fixture/phase2",
    ready: "text:Not tested",
  });
  expect(phase2.shows("label:SSH logs")).toBe(false);
  phase2.dispose();

  const plain = await openSettings({
    urlScheme: "yuki://fixture/plain",
    ready: "text:studio",
  });
  expect(plain.shows("label:SSH logs")).toBe(false);
  plain.dispose();

  // Settings opened on Logs against an unsupported host falls back to the first available section.
  const fallback = await openSettings({
    urlScheme: "yuki://fixture/plain-initial-logs",
    ready: "text:Agents",
  });
  expect(fallback.shows("label:SSH logs")).toBe(false);
  expect(fallback.shows("text:No SSH hosts yet")).toBe(false);
  fallback.dispose();

  // Standalone LogsSettings without sshHosts.details never falsely renders "No SSH hosts yet".
  const unsupportedDirect = await openSettings({
    urlScheme: "yuki://fixture/plain-standalone-logs",
    ready: "text:Log didn't load",
  });
  expect(unsupportedDirect.shows("text:No SSH hosts yet")).toBe(false);
  expect(unsupportedDirect.shows("label:Open Machines")).toBe(false);
  unsupportedDirect.dispose();
});

test("Logs displays, switches, refreshes, copies, and expands host logs without connecting", async () => {
  const app = await openLogs({ urlScheme: "yuki://fixture/long-log" });
  await app.waitFor("label:Copy log");
  expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-lab" });
  expect(count(app, "sshHosts.connect")).toBe(0);
  // Long log starts folded to the latest 20 lines and still copies the full 24 lines.
  expect(app.texts().join("\n")).toContain(
    "program 9f2c71e started (pid 4821)",
  );
  expect(app.texts().join("\n")).not.toContain(
    "connecting to lab (ssh -N -L …)",
  );
  await app.press("label:Copy log");
  expect(app.clipboard()?.split("\n").length).toBe(24);
  await app.press("label:Show all 24 lines");
  await app.waitFor("label:Show latest 20 lines");
  expect(app.texts().join("\n")).toContain("connecting to lab (ssh -N -L …)");
  await app.press("label:Show latest 20 lines");
  expect(app.texts().join("\n")).not.toContain(
    "connecting to lab (ssh -N -L …)",
  );

  // Manual refresh fetches fresh log lines for the active host.
  await app.press("label:Refresh log");
  await app.waitUntil(() => count(app, "sshHosts.details") === 2);
  await app.waitFor("text:/refreshed lab log/");

  // Switching host loads that host's log offline without connecting.
  await app.waitFor("label:vault");
  await app.press("role:tab[vault]");
  await app.waitUntil(() => count(app, "sshHosts.details") === 3);
  expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-vault" });
  await app.waitFor(String.raw`text:/ssh-keygen -R vault\.internal/`);
  expect(count(app, "sshHosts.connect")).toBe(0);
  app.dispose();
});

test("Logs discards stale responses when switching hosts mid-flight", async () => {
  const app = await openLogs({ urlScheme: "yuki://fixture/log-slow-first" });
  await app.waitFor("label:Choose SSH host");
  await app.waitFor("label:vault");
  await app.press("role:tab[vault]");
  await app.waitFor(String.raw`text:/ssh-keygen -R vault\.internal/`);
  // Wait past the 180ms slow response from lab and verify vault's log stays intact.
  await app.wait(260);
  const shown = app.texts().join("\n");
  expect(shown).toContain("ssh-keygen -R vault.internal");
  expect(shown).not.toContain("program 9f2c71e started (pid 4821)");
  app.dispose();
});

test("Logs shows empty states for an empty host log and when no SSH hosts exist", async () => {
  const app = await openLogs({ urlScheme: "yuki://fixture/log-blank-box" });
  await app.waitFor("label:Copy log");
  await app.waitFor("label:box");
  await app.press("role:tab[box]");
  await app.waitFor("text:Nothing is logged for this host yet");
  expect(app.shows("label:Copy log")).toBe(false);
  app.dispose();

  const empty = await openLogs({
    urlScheme: "yuki://fixture/empty",
    ready: "text:No SSH hosts yet",
  });
  await empty.waitFor("label:Open Machines");
  expect(empty.texts().join("\n")).toContain("No SSH hosts yet");
  expect(empty.shows("label:Refresh log")).toBe(false);
  await empty.press("label:Open Machines");
  await empty.waitFor("label:Add host");
  empty.dispose();
});

test("Logs handles initial load failure with Retry and preserves existing log on refresh failure", async () => {
  const initialFail = await openLogs({
    urlScheme: "yuki://fixture/log-fail-once",
  });
  await initialFail.waitFor("text:Log didn't load");
  expect(initialFail.shows("label:Retry")).toBe(true);
  expect(initialFail.shows("text:Nothing is logged for this host yet")).toBe(
    false,
  );
  await initialFail.press("label:Retry");
  await initialFail.waitFor("label:Copy log");
  expect(initialFail.texts().join("\n")).toContain(
    "program 9f2c71e started (pid 4821)",
  );
  initialFail.dispose();

  const refreshFail = await openLogs({
    urlScheme: "yuki://fixture/log-refresh-fail",
  });
  await refreshFail.waitFor("label:Copy log");
  await refreshFail.press("label:Refresh log");
  await refreshFail.waitFor("text:Log didn't load");
  // Existing log stays visible instead of blanking out on refresh error.
  expect(refreshFail.texts().join("\n")).toContain(
    "program 9f2c71e started (pid 4821)",
  );
  // Retrying via Refresh recovers and clears the error callout.
  await refreshFail.press("label:Refresh log");
  await refreshFail.waitFor("text:/refreshed lab log/");
  expect(refreshFail.shows("text:Log didn't load")).toBe(false);
  refreshFail.dispose();
});

for (const width of [1440, 834, 390]) {
  test(`Logs works across desktop, tablet, and phone layouts (${width})`, async () => {
    const app = await openLogs({ width, height: 844 });
    await app.waitFor("label:Copy log");
    expect(app.layout("label:Refresh log")?.clipped).toBe(false);
    expect(app.layout("label:Choose SSH host")?.clipped).toBe(false);
    expect(app.layout("label:Copy log")?.clipped).toBe(false);
    await app.waitFor("label:vault");
    await app.press("role:tab[vault]");
    await app.waitFor(String.raw`text:/ssh-keygen -R vault\.internal/`);
    if (width < 600) {
      await app.press("label:Back");
      await app.waitFor("label:SSH logs");
    }
    app.dispose();
  });
}

test("Logs renders complete Chinese copy", async () => {
  const app = await openLogs({ locale: "zh-CN", width: 390, height: 844 });
  await app.waitFor("label:复制日志");
  const shown = app.texts().join("\n");
  for (const text of [
    "SSH 日志",
    "主机为每台 SSH 主机保留的连接和远端程序日志",
    "刷新日志",
    "主机",
    "lab 日志",
  ]) {
    expect(shown).toContain(text);
  }
  await app.waitFor("label:vault");
  await app.press("role:tab[vault]");
  await app.waitFor("text:vault 日志");
  app.dispose();
});

test("a single SSH connection shows its log without a picker", async () => {
  const app = await openLogs({ urlScheme: "yuki://fixture/single" });
  await app.waitFor("label:Copy log");
  expect(app.shows("label:Choose SSH host")).toBe(false);
  expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-lab" });
  app.dispose();
});

test("same-name logs use the SSH connection ID, independent of the last machine filter", async () => {
  const app = await openSettings({
    urlScheme: "yuki://fixture/combined-same-name",
  });
  await app.press("label:Usage");
  await app.press("role:tab[studio]");
  await app.press("label:SSH logs");
  await app.waitUntil(() => count(app, "sshHosts.details") === 1);
  expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-lab" });
  expect(app.shows("text:/lab · .*vault/")).toBe(true);
  await app.press("role:tab[lab] >> nth=1");
  await app.waitFor("text:/ssh-keygen -R vault/");
  expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-vault" });
  await app.press("label:Usage");
  expect(app.accessibility("role:tab[studio]")?.selected).toBe(true);
  await app.press("label:SSH logs");
  await app.waitUntil(() => count(app, "sshHosts.details") === 3);
  expect(args(app, "sshHosts.details")).toEqual({ hostId: "s-vault" });
  expect(count(app, "sshHosts.connect")).toBe(0);
  app.dispose();
});
