import { expectPresent } from "../../../test/expect-present";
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

test("multi-host Settings → Beta switches hosts via tabs and toggles LayerFS and Cargo independently", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 920,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi",
  });

  // Beta defaults to the local host immediately without connecting SSH.
  await app.waitFor("id:layerfs-m-local >> label:Install and enable");
  await app.waitFor("id:rust-accel-panel-m-local >> text:Installed · Off");
  expect(app.shows("id:beta-host-chooser")).toBe(false);
  expect(app.shows("text:Choose a host")).toBe(false);
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  expect(callsOf(app)).not.toContain("sshHosts.connect");

  // Toggle LayerFS and Cargo on MacBook.
  await app.press("id:layerfs-m-local >> label:Install and enable");
  await app.waitFor("id:layerfs-m-local >> label:Disable LayerFS");
  expect(callsOf(app)).toContain('layerfs.install {"machineId":"m-local"}');

  await app.press("id:rust-accel-panel-m-local >> label:Enable on this host");
  await app.waitFor("id:rust-accel-panel-m-local >> text:Active");
  expect(callsOf(app)).toContain(
    'rustAcceleration.setEnabled {"machineId":"m-local","enabled":true}',
  );

  // Switch to online SSH host `dev` via tabs: independent state, no MacBook bleed.
  await app.press("role:tab[dev]");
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
  await app.press("role:tab[box]");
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
  expect(app.shows("label:Edit host")).toBe(false);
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

test("phone layout renders Chinese Beta labels and switches hosts from the host tabs", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 860,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/multi",
  });
  await app.waitFor("text:LayerFS 工作空间");
  await app.waitFor("text:Rust 构建加速（huacnlee/cargo）");
  await app.waitFor("id:layerfs-m-local >> label:安装并启用");
  expect(app.shows("text:选择主机")).toBe(false);
  expect(app.shows("role:tablist[编辑目标]")).toBe(true);
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);

  expect(expectPresent(app.layout("role:tab[MacBook]")).y).toBeLessThan(
    expectPresent(app.layout("id:layerfs-m-local")).y,
  );
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  // Host tab switches directly to dev without leaving Beta.
  await app.press("role:tab[dev]");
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
  await app.waitFor("id:rust-accel-panel-m-local >> text:Installed · Off");
  await app.press("role:tab[dev]");
  await app.waitFor("id:rust-accel-panel-m-dev >> label:Install");
  await app.press("id:rust-accel-panel-m-dev >> label:Install");

  // Forced removal falls back to the local host and retires the pending install cleanly.
  expect(app.enabled("role:tab[MacBook]")).toBe(false);
  await app.press("label:Toggle machines");
  await app.waitFor("id:rust-accel-panel-m-local >> text:Installed · Off");
  await app.press("id:release-slow");
  await app.waitFor("text:SlowReleased: true");

  // MacBook must remain Installed · Off (not overwritten by dev's Active response).
  await app.waitFor("id:rust-accel-panel-m-local >> text:Installed · Off");
  expect(app.shows("id:rust-accel-panel-m-local >> text:Active")).toBe(false);
  app.dispose();
});

test("a view filter never chooses a Beta target, and editing never changes the filter", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1280,
    height: 920,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi",
  });
  await app.waitFor("id:layerfs-m-local");
  expect(app.shows("text:All hosts")).toBe(false);
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  await app.press("label:Usage");
  await app.press("role:tab[dev]");
  await app.press("label:Beta");
  await app.waitFor("id:layerfs-m-local");
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  await app.press("role:tab[box]");
  await app.waitFor("id:layerfs-m-box");
  await app.press("label:Usage");
  expect(app.accessibility("role:tab[dev]")?.selected).toBe(true);
  await app.press("label:Beta");
  await app.waitFor("id:layerfs-m-box");
  app.dispose();
});

for (const withSsh of [true, false]) {
  test(`single non-pending machine skips both tab bars with SSH add ${withSsh}`, async () => {
    const app = await open(fixture, {
      width: 1200,
      height: 1040,
      locale: "en-US",
      urlScheme: `yuki://fixture/single-full-dynamic${withSsh ? "-with-ssh" : ""}`,
    });
    await app.waitFor("id:layerfs-m-local");
    expect(app.shows("label:Edit host")).toBe(false);
    await app.press("label:Workspaces");
    await app.waitFor("label:Scan connected hosts");
    expect(app.shows("label:View hosts")).toBe(false);
    await app.press("label:Beta");
    await app.press("label:Toggle machines");
    expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
    expect(app.shows("id:layerfs-m-local")).toBe(true);
    app.dispose();
  });
}

test("removed filter waits for explicit recovery and a service switch clears both selections", async () => {
  const app = await open(fixture, {
    width: 1200,
    height: 1040,
    locale: "en-US",
    urlScheme: "yuki://fixture/full-dynamic",
  });
  await app.waitFor("id:layerfs-m-local");
  await app.press("role:tab[dev]");
  await app.waitFor("id:layerfs-m-dev");
  await app.press("label:Workspaces");
  await app.press("role:tab[dev]");
  await app.press("label:Toggle machines");
  await app.waitFor("label:View all hosts");
  expect(app.shows("label:Scan connected hosts")).toBe(false);
  await app.press("label:View all hosts");
  await app.waitFor("label:Scan connected hosts");
  await app.press("label:Beta");
  // Removing the chosen edit host falls back to the local host automatically.
  await app.waitFor("id:layerfs-m-local");
  await app.press("label:Toggle machines");
  // Re-adding dev keeps the fallback local selection instead of hijacking back.
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  await app.press("role:tab[dev]");
  await app.waitFor("id:layerfs-m-dev");
  await app.press("label:Usage");
  await app.press("role:tab[box]");
  await app.press("label:Change service");
  await app.waitFor("id:layerfs-m-local");
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  await app.press("label:Usage");
  expect(app.accessibility("role:tab[All hosts]")?.selected).toBe(true);
  app.dispose();
});

function libraryCalls(app: Awaited<ReturnType<typeof open>>) {
  const prefix = "agents.library ";
  return callsOf(app)
    .slice("Calls: ".length)
    .split(" | ")
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)));
}

test("Skills, MCP and Beta share one explicit target across global pages", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 1040,
    locale: "en-US",
    urlScheme: "yuki://fixture/full",
  });
  await app.press("label:Skills");
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  await app.press("role:tab[dev]");
  expect(app.accessibility("role:tab[dev]")?.selected).toBe(true);
  expect(
    libraryCalls(app).some(
      (call) =>
        call.machineId === "m-dev" && call.target === "skills" && !call.action,
    ),
  ).toBe(true);
  expect(app.shows("label:All hosts")).toBe(false);
  await app.press("label:Appearance");
  expect(app.shows("label:Edit host")).toBe(false);
  expect(app.shows("label:View hosts")).toBe(false);
  await app.press("label:MCP servers");
  expect(app.accessibility("role:tab[dev]")?.selected).toBe(true);
  expect(
    libraryCalls(app).some(
      (call) =>
        call.machineId === "m-dev" && call.target === "mcp" && !call.action,
    ),
  ).toBe(true);
  await app.press("label:Beta");
  await app.waitFor("id:layerfs-m-dev");
  await app.press("role:tab[MacBook]");
  await app.press("label:Skills");
  expect(app.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  expect(libraryCalls(app).some((call) => call.machineId === "m-local")).toBe(
    false,
  );
  app.dispose();
});

test("old hosts without machine libraries keep the host library even after choosing a Beta target", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 920,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi",
  });
  await app.waitFor("id:layerfs-m-local");
  await app.press("role:tab[dev]");
  for (const section of ["Skills", "MCP servers"]) {
    await app.press(`label:${section}`);
    expect(app.shows("label:Edit host")).toBe(false);
    expect(app.shows("text:Choose a host")).toBe(false);
  }
  expect(callsOf(app)).not.toContain("agents.library");
  app.dispose();
});

test("default host selection prefers local host even when not first, falls back to first host without local, and handles empty lists", async () => {
  // 1. Primary host is second in the list: still preferred over dev.
  const primarySecond = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 920,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi-primary-second",
  });
  await primarySecond.waitFor("id:layerfs-m-local");
  expect(primarySecond.accessibility("role:tab[MacBook]")?.selected).toBe(true);
  expect(primarySecond.accessibility("role:tab[dev]")?.selected).toBe(false);
  primarySecond.dispose();

  // 2. No local host: defaults to the first host in sorted order (`box`),
  //    falls back to the remaining host (`dev`) when `box` is removed, and
  //    preserves `dev` when `box` returns.
  const noPrimary = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 920,
    locale: "en-US",
    urlScheme: "yuki://fixture/no-primary-dynamic",
  });
  await noPrimary.waitFor("id:layerfs-m-box");
  expect(noPrimary.accessibility("role:tab[box]")?.selected).toBe(true);
  expect(noPrimary.accessibility("role:tab[dev]")?.selected).toBe(false);
  // Remove `box` while `box` is active: falls back to `dev` cleanly.
  await noPrimary.press("label:Toggle machines");
  await noPrimary.waitFor("id:layerfs-m-dev");
  // Re-add `box`: current `dev` selection is preserved instead of resetting to `box`.
  await noPrimary.press("label:Toggle machines");
  expect(noPrimary.accessibility("role:tab[dev]")?.selected).toBe(true);
  expect(noPrimary.shows("id:layerfs-m-dev")).toBe(true);
  noPrimary.dispose();

  // 3. No hosts at all: renders the empty state cleanly.
  const empty = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 920,
    locale: "en-US",
    urlScheme: "yuki://fixture/empty-machines",
  });
  await empty.waitFor("id:beta-host-chooser");
  expect(empty.shows("text:No machines yet")).toBe(true);
  empty.dispose();
});
