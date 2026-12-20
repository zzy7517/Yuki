import { expect, open, test } from "nsh/test";
const fixture = "./fixtures/layerfs.tsx";
test("installs only on the selected machine and leaves offline SSH hosts alone", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 850,
    locale: "en-US",
  });
  await app.waitFor("label:Install and enable");
  await app.waitFor("label:Enable LayerFS");
  await app.waitFor("text:Connect this machine to manage LayerFS");
  await app.waitFor(
    "text:Ask an administrator to install FUSE 3 and allow access to /dev/fuse",
  );
  await app.press("label:Install and enable");
  await app.waitFor("label:Disable LayerFS");
  expect(app.texts().join(" ")).toContain("layerfs.install local");
  await app.press("label:Disable LayerFS");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("layerfs.disable local"),
  );
  await app.press("label:Enable LayerFS >> nth=1");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("layerfs.install dev"),
  );
  expect(app.texts().join(" ")).not.toContain("unreachable");
});
test("shows Chinese controls on a phone", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
  });
  await app.waitFor("label:安装并启用");
  await app.press("label:安装并启用");
  await app.waitFor("label:停用 LayerFS");
});

test("guides a phone through a missing helper, device access and package setup before install", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
    urlScheme: "eta://fixture/guide",
  });
  await app.waitFor("label:查看命令");
  expect(app.shows("text:Ubuntu 24.04")).toBe(false);
  await app.press("label:查看命令");
  await app.waitFor("text:Ubuntu 24.04");
  await app.waitFor("text:sudo apt install fuse3");
  await app.press("label:复制命令");
  await app.waitFor("label:已复制");
  await app.press("label:重新检查");
  await app.waitFor("text:请管理员允许当前账号读写 /dev/fuse");
  expect(app.shows("label:复制命令")).toBe(false);
  await app.press("label:重新检查");
  await app.waitFor("text:暂无适用的安装包，请联系 Yuki 管理员提供离线包");
  await app.waitFor("label:查看安装说明");
  expect(app.shows("label:安装并启用")).toBe(false);
  await app.press("label:重新检查");
  await app.waitFor("label:安装并启用");
  expect(app.texts().join(" ")).not.toContain("layerfs.install ");
  await app.press("label:安装并启用");
  await app.waitFor("label:停用 LayerFS");
  expect(app.texts().join(" ")).toContain("layerfs.install dev");
});

test("keeps setup failures visible after inspection and retries on the same machine", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 920,
    locale: "en-US",
    urlScheme: "eta://fixture/retry",
  });
  await app.waitFor("label:Install and enable");
  await app.press("label:Install and enable");
  for (const reason of [
    "Could not get or unpack LayerFS. Check the connection and disk space",
    "Package verification failed. Ask the Yuki administrator to check the package",
    "Mount check failed. Settings are unchanged. Ask an administrator to check mount permissions",
  ]) {
    await app.waitFor("text:" + reason);
    expect(app.shows("label:Disable LayerFS")).toBe(false);
    await app.press("label:Retry setup");
  }
  await app.waitFor("label:Disable LayerFS");
  expect(app.texts().join(" ")).not.toContain("layerfs.install dev");
});

test("asks the home page agent to install from source on this computer only", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 850,
    locale: "en-US",
    urlScheme: "eta://fixture/ask",
  });
  await app.waitFor("label:Ask the agent to install");
  expect(app.shows("label:Ask the agent to install >> nth=1")).toBe(false);
  await app.waitFor(
    "text:No package for this machine. The agent can build and install LayerFS from source, asking you as it goes.",
  );
  await app.press("label:Ask the agent to install");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("conversations.send chat-1"),
  );
  const texts = app.texts().join(" ");
  expect(texts).toContain("conversations.ensureGlobalLeader");
  expect(texts).toContain("opened:chat-1");
  expect(texts).toContain(
    "https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.0/docs/install/README.md",
  );
});

test("explains in Chinese when no home page agent is chosen", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
    urlScheme: "eta://fixture/ask-noleader",
  });
  await app.waitFor("label:让智能体来安装");
  await app.press("label:让智能体来安装");
  await app.waitFor(
    "text:请先在「设置 → Leader」里为首页选一个智能体，再点这里。",
  );
  expect(app.texts().join(" ")).not.toContain("conversations.send");
});
