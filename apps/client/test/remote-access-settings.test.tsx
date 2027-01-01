import { expect, open } from "nsh/test";
import { manualClock, test } from "./async-test";

const fixture = "./fixtures/remote-access-settings.tsx";

type App = Awaited<ReturnType<typeof open>>;

const calls = (app: App) => app.texts().flatMap((line) => line.split("\n"));

async function openSettings(options: {
  mode: string;
  initial?: string;
  standalone?: boolean;
  width?: number;
  height?: number;
  locale?: "en-US" | "zh-CN";
}) {
  const params = new URLSearchParams();
  if (options.initial !== undefined && options.initial !== "") {
    params.set("initial", options.initial);
  }
  if (options.standalone === true) {
    params.set("standalone", "1");
  }
  const query = params.size ? `?${params.toString()}` : "";
  const app = await open(fixture, {
    platform: "linux",
    width: options.width ?? 1280,
    height: options.height ?? 900,
    locale: options.locale ?? "en-US",
    urlScheme: `yuki://fixture/${options.mode}${query}`,
  });
  return app;
}

for (const [layout, width, height] of [
  ["desktop", 1280, 900],
  ["tablet", 900, 900],
  ["phone", 390, 844],
] as const) {
  test(`Remote access is a top-level Settings page and works across ${layout} layout`, async () => {
    const app = await openSettings({
      mode: "connected",
      width,
      height,
    });
    await app.waitFor("label:Remote access");
    if (layout === "phone") {
      // Phone settings directory displays the current Relay status summary.
      expect(app.texts()).toContain("Connected");
    }
    await app.press("label:Remote access");
    await app.waitFor("id:remote-access-settings");
    expect(app.shows("id:relay-status-row")).toBe(true);
    expect(app.texts()).toContain("ws://192.168.1.10:8799 · 1 active");
    expect(app.shows("label:New pairing QR")).toBe(true);
    expect(app.shows("text:iPhone 16")).toBe(true);
    expect(app.shows("text:iPad mini")).toBe(true);
    // Revoked devices are filtered out of the active list.
    expect(app.shows("text:Old Android")).toBe(false);
    if (layout === "phone") {
      await app.press("label:Back");
      await app.waitFor("label:Remote access");
    }
    app.dispose();
  });
}

test("the old expiration timer leaves a replacement QR alone and the new one removes the link", async () => {
  const app = await open(fixture, {
    platform: "linux",
    width: 1280,
    height: 900,
    locale: "en-US",
    clock: {},
    urlScheme: "yuki://fixture/connected?initial=Remote%20access",
  });
  const clock = manualClock(app);
  await app.waitFor("label:New pairing QR");
  await app.press("label:New pairing QR");
  await app.waitFor("id:relay-pairing-qr");
  await clock.runFor(400_000);
  await app.press("label:New pairing QR");
  await clock.runFor(210_000);
  expect(app.shows("label:Copy link")).toBe(true);
  await clock.runFor(400_000);
  expect(app.shows("id:relay-pairing-qr")).toBe(false);
  expect(app.shows("label:Copy link")).toBe(false);
  expect(app.enabled("label:New pairing QR")).toBe(true);
  app.dispose();
});

test("connects a Relay address, generates QR in both modes, copies link, and disconnects", async () => {
  const app = await openSettings({
    mode: "disabled",
    initial: "Remote access",
  });
  await app.waitFor("id:remote-access-settings");
  expect(app.shows("label:Connect relay")).toBe(true);
  expect(app.shows("id:relay-devices-empty")).toBe(true);
  expect(app.enabled("label:Connect relay")).toBe(false);

  // Enter Relay URL and connect.
  await app.type("label:Relay address", "ws://192.168.1.20:8799");
  expect(app.enabled("label:Connect relay")).toBe(true);
  await app.press("label:Connect relay");
  await app.waitFor("label:New pairing QR");
  expect(
    calls(app).some((line) =>
      line.includes('relay.configure {"url":"ws://192.168.1.20:8799"}'),
    ),
  ).toBe(true);
  expect(app.shows("label:Disconnect")).toBe(true);

  // Default mode is force relay ("relay-only").
  await app.press("label:New pairing QR");
  await app.waitFor("id:relay-pairing-qr");
  expect(
    calls(app).some((line) =>
      line.includes('relay.createPairingCode {"mode":"relay-only"}'),
    ),
  ).toBe(true);
  expect(app.shows("label:Copy link")).toBe(true);
  await app.press("label:Copy link");
  await app.waitFor("label:Copied");

  // Opt in to direct LAN first for the next pairing.
  await app.press("label:Prefer a direct LAN connection");
  await app.press("label:New pairing QR");
  await app.waitUntil(() =>
    calls(app).some((line) =>
      line.includes('relay.createPairingCode {"mode":"auto"}'),
    ),
  );

  // Disconnect clears configuration and hides pairing controls.
  await app.press("label:Disconnect");
  await app.waitFor("label:Connect relay");
  expect(
    calls(app).some((line) => line.includes('relay.configure {"url":null}')),
  ).toBe(true);
  expect(app.shows("id:relay-pairing-qr")).toBe(false);
  expect(app.shows("label:Disconnect")).toBe(false);
  app.dispose();
});

test("revoking a paired device asks for confirmation and removes it", async () => {
  const app = await openSettings({
    mode: "connected",
    initial: "Remote access",
  });
  await app.waitFor("id:relay-device-dev-iphone");
  await app.press("label:Revoke iPhone 16");
  await app.waitFor("text:Revoke iPhone 16?");
  await app.press("label:Revoke device");
  await app.waitUntil(() => !app.shows("id:relay-device-dev-iphone"));
  expect(
    calls(app).some((line) =>
      line.includes('relay.revokeDevice {"deviceId":"dev-iphone"}'),
    ),
  ).toBe(true);
  expect(app.shows("id:relay-device-dev-ipad")).toBe(true);
  app.dispose();
});

test("displays host Relay errors, configure failures, and oversized QR fallback", async () => {
  const errored = await openSettings({
    mode: "error",
    initial: "Remote access",
  });
  await errored.waitFor("id:relay-error");
  expect(errored.shows("text:Relay server refused connection")).toBe(true);
  expect(errored.shows("label:Reconnect")).toBe(true);
  errored.dispose();

  const failedConfigure = await openSettings({
    mode: "configure-fail",
    initial: "Remote access",
  });
  await failedConfigure.waitFor("id:remote-access-settings");
  await failedConfigure.type("label:Relay address", "ftp://bad-scheme");
  await failedConfigure.press("label:Connect relay");
  await failedConfigure.waitFor("id:relay-error");
  expect(
    failedConfigure.shows(
      "text:Relay URL must use ws://, wss://, http://, or https://",
    ),
  ).toBe(true);
  failedConfigure.dispose();

  const failedRevoke = await openSettings({
    mode: "revoke-fail",
    initial: "Remote access",
  });
  await failedRevoke.waitFor("id:relay-device-dev-iphone");
  await failedRevoke.press("label:Revoke iPhone 16");
  await failedRevoke.waitFor("text:Revoke iPhone 16?");
  await failedRevoke.press("label:Revoke device");
  await failedRevoke.waitFor("text:Could not revoke device");
  expect(failedRevoke.shows("id:relay-device-dev-iphone")).toBe(true);
  failedRevoke.dispose();

  const oversized = await openSettings({
    mode: "oversized-qr",
    initial: "Remote access",
  });
  await oversized.waitFor("label:New pairing QR");
  await oversized.press("label:New pairing QR");
  await oversized.waitFor("id:relay-pairing-code");
  expect(oversized.shows("id:relay-pairing-qr")).toBe(false);
  expect(
    oversized.shows(
      "text:This pairing link is too long for a QR code. Use Copy link instead",
    ),
  ).toBe(true);
  expect(oversized.shows("label:Copy link")).toBe(true);
  oversized.dispose();
});

test("capability gating hides Remote access, falls back to first section in Settings, and clears draft on external disconnect", async () => {
  const nav = await openSettings({ mode: "unsupported", initial: "Agents" });
  await nav.waitFor("label:Machines");
  expect(nav.shows("label:Remote access")).toBe(false);
  nav.dispose();

  // Opening Settings on an unsupported section automatically falls back to the first available section.
  const fallback = await openSettings({
    mode: "unsupported",
    initial: "Remote access",
  });
  await fallback.waitFor("text:No agents yet");
  expect(fallback.shows("label:Remote access")).toBe(false);
  expect(fallback.shows("label:Connect relay")).toBe(false);
  expect(fallback.shows("label:New pairing QR")).toBe(false);
  fallback.dispose();

  // Standalone RemoteAccessSettings still renders its unavailable empty state defensively.
  const direct = await openSettings({
    mode: "unsupported",
    standalone: true,
  });
  await direct.waitFor("text:This host does not support remote access yet");
  expect(direct.shows("label:Connect relay")).toBe(false);
  expect(direct.shows("label:New pairing QR")).toBe(false);
  direct.dispose();

  // External disconnect (host pushes status.url = null) clears urlDraft so Connect disables cleanly.
  const externalDrop = await openSettings({
    mode: "connected",
    initial: "Remote access",
  });
  await externalDrop.waitFor("label:New pairing QR");
  expect(externalDrop.shows("label:Relay address")).toBe(false);
  await externalDrop.keyboard.press("x");
  await externalDrop.waitFor("label:Connect relay");
  expect(externalDrop.enabled("label:Connect relay")).toBe(false);
  externalDrop.dispose();

  // Partial capability: host supports pairing but not configure/revoke.
  const pairOnly = await openSettings({
    mode: "pair-only",
    initial: "Remote access",
  });
  await pairOnly.waitFor("label:New pairing QR");
  expect(pairOnly.shows("label:Connect relay")).toBe(false);
  expect(pairOnly.shows("label:Revoke iPhone 16")).toBe(false);
  pairOnly.dispose();
});

test("MachineDetail no longer renders a duplicate Relay panel", async () => {
  const app = await openSettings({ mode: "connected", initial: "Machines" });
  await app.waitFor("label:studio");
  await app.press("label:studio");
  await app.waitFor("text:Running on this machine");
  expect(app.shows("label:Relay address")).toBe(false);
  expect(app.shows("label:New pairing QR")).toBe(false);
  expect(app.shows("label:Connect relay")).toBe(false);
  app.dispose();
});

test("renders complete Chinese copy on desktop and phone", async () => {
  const desktop = await openSettings({
    mode: "connected",
    width: 1280,
    height: 900,
    locale: "zh-CN",
  });
  await desktop.waitFor("label:手机远程连接");
  await desktop.press("label:手机远程连接");
  await desktop.waitFor("id:remote-access-settings");
  for (const label of [
    "手机配对",
    "连接状态",
    "更换地址",
    "优先局域网直连",
    "生成配对二维码",
    "已配对设备",
  ]) {
    expect(desktop.texts().some((line) => line.includes(label))).toBe(true);
  }
  desktop.dispose();

  const phone = await openSettings({
    mode: "connected",
    width: 390,
    height: 844,
    locale: "zh-CN",
  });
  await phone.waitFor("label:手机远程连接");
  expect(phone.texts()).toContain("已连接");
  phone.dispose();
});

test("one-click built-in local relay starts and renders pairing QR directly from Settings", async () => {
  const app = await openSettings({
    mode: "local-disabled",
    initial: "Remote access",
  });
  await app.waitFor("label:Start & show pairing QR");
  expect(app.enabled("label:Start & show pairing QR")).toBe(true);
  expect(app.shows("label:Connect relay")).toBe(false);

  expect(app.shows("label:Relay address")).toBe(false);
  await app.press("role:tab[Public relay]");
  await app.waitFor("label:Relay address");
  expect(app.shows("label:Start & show pairing QR")).toBe(false);
  expect(calls(app).some((line) => line.includes("relay.configure"))).toBe(
    false,
  );
  await app.press("role:tab[Same Wi-Fi]");
  await app.press("label:Start & show pairing QR");
  await app.waitFor("id:relay-pairing-qr");
  expect(calls(app).some((line) => line.includes("relay.startLocal {}"))).toBe(
    true,
  );
  expect(
    calls(app).some((line) =>
      line.includes('relay.createPairingCode {"mode":"relay-only"}'),
    ),
  ).toBe(true);
  expect(app.texts()).toContain("Local Wi-Fi · ws://192.168.1.42:8799");
  expect(app.shows("label:Disconnect")).toBe(true);

  await app.press("label:Disconnect");
  await app.waitFor("label:Start & show pairing QR");
  expect(app.shows("id:relay-pairing-qr")).toBe(false);
  app.dispose();

  // Chinese copy for built-in local relay start.
  const zh = await openSettings({
    mode: "local-disabled",
    initial: "Remote access",
    locale: "zh-CN",
  });
  await zh.waitFor("role:tab[同一 Wi-Fi]");
  expect(zh.shows("label:中转地址")).toBe(false);
  await zh.waitFor("label:开启并生成二维码");
  await zh.press("label:开启并生成二维码");
  await zh.waitFor("id:relay-pairing-qr");
  expect(zh.texts()).toContain("本机局域网 · ws://192.168.1.42:8799");
  zh.dispose();

  // Error surface when no LAN network is available.
  const failed = await openSettings({
    mode: "local-fail",
    initial: "Remote access",
  });
  await failed.waitFor("label:Start & show pairing QR");
  await failed.press("label:Start & show pairing QR");
  await failed.waitFor("id:relay-error");
  expect(failed.shows("text:/Connect this computer to Wi-Fi/")).toBe(true);
  failed.dispose();

  // Switching from custom external relay back to built-in local Wi-Fi relay.
  const switcher = await openSettings({
    mode: "local-switch",
    initial: "Remote access",
  });
  await switcher.waitFor("label:New pairing QR");
  await switcher.press("role:tab[Same Wi-Fi]");
  expect(switcher.shows("label:New pairing QR")).toBe(false);
  await switcher.press("label:Start & show pairing QR");
  await switcher.waitUntil(() =>
    switcher.texts().includes("Local Wi-Fi · ws://192.168.1.42:8799"),
  );
  switcher.dispose();
});

test("Settings uses the connection form's pairing link validation", async () => {
  const app = await openSettings({
    mode: "connected",
    initial: "Remote access",
  });
  await app.waitFor("label:Paste pairing link");
  await app.press("label:Paste pairing link");
  await app.type("label:Pairing link", "oops");
  await app.press("label:Connect");
  await app.waitFor("text:That isn't a Yuki connect code.");
});

test("a connected phone can scan another host from Remote access without disconnecting", async () => {
  const app = await open(fixture, {
    platform: "android",
    width: 390,
    height: 850,
    locale: "en-US",
    urlScheme: "yuki://fixture/connected?initial=Remote%20access",
  });
  await app.waitFor("label:Scan the code on your computer");
  await app.press("label:Scan the code on your computer");
  await app.waitFor("id:pairing-scanner");
  expect(
    calls(app).some((line) => line.includes("relay.createPairingCode")),
  ).toBe(false);
  app.dispose();
});

test("the local QR survives a late status snapshot on a narrow screen", async () => {
  const app = await openSettings({
    mode: "local-delayed",
    standalone: true,
    width: 390,
    height: 844,
    locale: "zh-CN",
  });
  await app.waitFor("label:开启并生成二维码");
  expect(app.layout("role:tab[公网中转]")?.clipped).toBe(false);
  await app.press("label:开启并生成二维码");
  await app.waitFor("id:relay-pairing-qr");
  expect(app.shows("label:复制链接")).toBe(true);
  await app.keyboard.press("x");
  await app.waitUntil(() => !app.shows("id:relay-pairing-qr"));
  app.dispose();
});
