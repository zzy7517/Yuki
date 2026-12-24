import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/beta-settings.tsx";

const callsOf = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((line) => line.startsWith("Calls:")) ?? "";

test("Machines page omits LayerFS and Cargo panels for both local and SSH hosts", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 840,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi-initial-machines",
  });
  await app.waitFor("label:MacBook");
  expect(callsOf(app)).not.toContain("layerfs.");
  expect(callsOf(app)).not.toContain("rustAcceleration.");

  // Open local machine detail: no LayerFS or Cargo controls.
  await app.press("label:MacBook");
  await app.waitFor("text:Running on this machine");
  expect(app.shows("id:layerfs-m-local")).toBe(false);
  expect(app.shows("id:rust-accel-panel-m-local")).toBe(false);
  expect(callsOf(app)).not.toContain("layerfs.");
  expect(callsOf(app)).not.toContain("rustAcceleration.");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Running on this machine"));

  // Open SSH host detail: shows host info only, no LayerFS or Cargo controls.
  await app.press("label:dev");
  await app.waitFor("text:abcdef1");
  expect(app.shows("id:layerfs-m-dev")).toBe(false);
  expect(app.shows("id:rust-accel-panel-m-dev")).toBe(false);
  expect(callsOf(app)).not.toContain("layerfs.");
  expect(callsOf(app)).not.toContain("rustAcceleration.");
  app.dispose();
});

test("multi-host Settings → Beta switches hosts via HostPicker and toggles LayerFS and Cargo independently", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 920,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi",
  });

  // On All hosts, Beta lists hosts to choose without probing or connecting any host.
  await app.waitFor("id:beta-host-chooser");
  expect(app.shows("text:Choose a host")).toBe(true);
  expect(callsOf(app)).not.toContain("layerfs.");
  expect(callsOf(app)).not.toContain("rustAcceleration.");
  expect(callsOf(app)).not.toContain("sshHosts.connect");

  // Pick local MacBook: LayerFS installable, Cargo installed & off.
  await app.press("id:beta-host-chooser >> label:MacBook");
  await app.waitFor("id:layerfs-m-local >> label:Install and enable");
  await app.waitFor("id:rust-accel-panel-m-local >> text:Installed · Off");

  // Toggle LayerFS and Cargo on MacBook.
  await app.press("id:layerfs-m-local >> label:Install and enable");
  await app.waitFor("id:layerfs-m-local >> label:Disable LayerFS");
  expect(callsOf(app)).toContain('layerfs.install {"machineId":"m-local"}');

  await app.press("id:rust-accel-panel-m-local >> label:Enable on this host");
  await app.waitFor("id:rust-accel-panel-m-local >> text:Active");
  expect(callsOf(app)).toContain(
    'rustAcceleration.setEnabled {"machineId":"m-local","enabled":true}',
  );

  // Switch to online SSH host `dev` via HostPicker: independent state, no MacBook bleed.
  await app.press("label:Host");
  await app.press("label:dev");
  await app.waitFor("id:layerfs-m-dev >> label:Enable LayerFS");
  await app.waitFor("id:rust-accel-panel-m-dev >> text:Not installed");
  expect(app.shows("id:layerfs-m-local")).toBe(false);
  expect(app.shows("id:rust-accel-panel-m-local")).toBe(false);

  // Install Cargo on `dev` and enable LayerFS on `dev`.
  await app.press("id:layerfs-m-dev >> label:Enable LayerFS");
  await app.waitFor("id:layerfs-m-dev >> label:Disable LayerFS");
  expect(callsOf(app)).toContain('layerfs.install {"machineId":"m-dev"}');

  await app.press("id:rust-accel-panel-m-dev >> label:Install");
  await app.waitFor("id:rust-accel-panel-m-dev >> text:Active");
  expect(callsOf(app)).toContain(
    'rustAcceleration.install {"machineId":"m-dev"}',
  );

  // Switch to offline SSH host `box`: honest offline state, never connects SSH.
  await app.press("label:Host");
  await app.press("label:box");
  await app.waitFor(
    "id:layerfs-m-box >> text:Connect this machine to manage LayerFS",
  );
  await app.waitFor("id:rust-accel-panel-m-box >> text:Host offline");
  expect(callsOf(app)).not.toContain("sshHosts.connect");
  app.dispose();
});

test("single-host Settings → Beta opens directly without a host chooser", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/single",
  });
  await app.waitFor("id:layerfs-m-local >> label:Install and enable");
  await app.waitFor("id:rust-accel-panel-m-local >> text:Installed · Off");
  expect(app.shows("id:beta-host-chooser")).toBe(false);
  expect(app.shows("label:Host")).toBe(false);
  await app.press("id:rust-accel-panel-m-local >> label:Enable on this host");
  await app.waitFor("id:rust-accel-panel-m-local >> text:Active");
  app.dispose();
});

test("capability gating hides Beta when unsupported and renders only advertised panels", async () => {
  const none = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/single-no-beta-initial-machines",
  });
  await none.waitFor("label:Machines");
  expect(none.shows("label:Beta")).toBe(false);
  none.dispose();

  const layerOnly = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/single-layer-only",
  });
  await layerOnly.waitFor("id:layerfs-m-local >> label:Install and enable");
  expect(layerOnly.shows("id:rust-accel-panel-m-local")).toBe(false);
  layerOnly.dispose();

  const rustOnly = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/single-rust-only",
  });
  await rustOnly.waitFor("id:rust-accel-panel-m-local >> text:Installed · Off");
  expect(rustOnly.shows("id:layerfs-m-local")).toBe(false);
  rustOnly.dispose();
});

test("phone layout renders Chinese Beta labels and switches hosts from the inline header picker", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 860,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/multi",
  });
  await app.waitFor("id:beta-host-chooser");
  expect(app.shows("text:选择主机")).toBe(true);
  await app.press("id:beta-host-chooser >> label:MacBook");
  await app.waitFor("text:LayerFS 工作空间");
  await app.waitFor("text:Rust 构建加速（huacnlee/cargo）");
  await app.waitFor("id:layerfs-m-local >> label:安装并启用");

  // Inline header picker switches directly to dev without leaving Beta.
  await app.press("label:主机");
  await app.press("label:dev");
  await app.waitFor("id:layerfs-m-dev >> label:启用 LayerFS");
  await app.waitFor("id:rust-accel-panel-m-dev >> text:未安装");
  expect(app.layout("id:layerfs-m-dev")?.clipped).toBe(false);
  app.dispose();
});

test("switching hosts discards a late Rust acceleration install response from the previous host", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi-slow-rust",
  });
  await app.waitFor("id:beta-host-chooser");
  await app.press("id:beta-host-chooser >> label:dev");
  await app.waitFor("id:rust-accel-panel-m-dev >> label:Install");
  await app.press("id:rust-accel-panel-m-dev >> label:Install");

  // Switch to MacBook while dev's install is still in flight, then release dev's response.
  await app.press("label:Host");
  await app.press("label:MacBook");
  await app.waitFor("id:rust-accel-panel-m-local >> text:Installed · Off");
  await app.press("id:release-slow");
  await app.waitFor("text:SlowReleased: true");

  // MacBook must remain Installed · Off (not overwritten by dev's Active response).
  await app.waitFor("id:rust-accel-panel-m-local >> text:Installed · Off");
  expect(app.shows("id:rust-accel-panel-m-local >> text:Active")).toBe(false);
  app.dispose();
});
